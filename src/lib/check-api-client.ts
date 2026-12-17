import type { HorizonCheckResult } from "@/types";
import {
  ACTION_LOOKUP_BUDGET_MS,
  createTimeoutBudget,
  type TimeoutBudget,
} from "@/lib/action-lookup";
import { computeJitteredDelay } from "@/lib/retry";

/**
 * Client-side wrapper around `POST /api/check`.
 *
 * The route itself already encodes several distinct outcomes (see
 * `src/app/api/check/route.ts`), but they arrive over the wire in
 * inconsistent shapes:
 *  - Rate limiting is a genuine HTTP 429 with a `Retry-After` header.
 *  - A circuit-breaker-open / transient Horizon failure is still HTTP 200,
 *    with a normal `HorizonCheckResult` body whose `errors` array contains a
 *    recognizable string (`"...temporarily unavailable..."` or a
 *    `"Horizon error: ..."` prefix). There is no dedicated status code or
 *    field for this today, and changing that is out of scope for this
 *    change — we only need to recognize the existing convention.
 *  - Anything else non-2xx is a generic error.
 *  - The request itself can hang (Horizon retries/circuit breaker can sit
 *    for a while), so this wrapper applies its own timeout via an
 *    `AbortController` and also relays a caller-provided AbortSignal.
 *
 * This helper normalizes all of that into a single discriminated union so
 * UI code can `switch` on `outcome.kind` instead of re-deriving these rules.
 *
 * Retries: transient failures (timeout, network error, circuit-open, and
 * 429/5xx responses) are retried a bounded number of times. Every attempt
 * carries the same `Idempotency-Key` for correlation, but `/api/check` is a
 * read-only Horizon check and does not dedupe requests on that header.
 *
 * Timeout budget: the per-attempt timeout is derived from a shared
 * `TimeoutBudget` (see `src/lib/action-lookup.ts`) so the action lookup and
 * the check call together cannot exceed the UX SLA. When no budget is
 * supplied, a fresh one is created from `ACTION_LOOKUP_BUDGET_MS`.
 *
 * Circuit-breaker isolation: the dashboard talks to two independent
 * dependencies — Horizon (contributor checks, via `/api/check`) and Soroban
 * (contract sync, via `src/lib/contract-sync.ts`). Each dependency owns its
 * own breaker key (`horizon` vs `soroban`), so a Soroban outage must never
 * open the Horizon circuit and vice versa. This module only ever observes
 * the Horizon breaker; it must not treat a Soroban-side failure as a
 * Horizon circuit-open signal. See `docs/ARCHITECTURE.md` for the topology.
 *
 * Schema version negotiation: successful `/api/check` payloads carry a
 * `schema_version` string (e.g. `"1.0"`). This client accepts any payload
 * whose major version is in `SUPPORTED_CHECK_SCHEMA_MAJORS` and fails closed
 * on anything else (missing, malformed, or unsupported major) with the stable
 * reason code `unsupported_schema_version`. See `docs/ARCHITECTURE.md` and
 * `docs/BREAKING_CHANGES.md`.
 */

/**
 * Default per-attempt timeout for `/api/check` when no shared budget is
 * supplied. Kept as a named export for backwards compatibility; the actual
 * timeout is capped by the remaining shared budget at call time.
 */
export const CHECK_TIMEOUT_MS = 10_000;

/** Maximum number of attempts (initial + retries) for a single check. */
export const CHECK_MAX_ATTEMPTS = 3;

export const CHECK_MAX_DELAY_MS = CHECK_TIMEOUT_MS;

/** Base backoff between retries, in milliseconds (exponential). */
export const CHECK_RETRY_BASE_MS = 250;

/**
 * Circuit-breaker key for the Horizon dependency. Kept distinct from the
 * Soroban key (`SOROBAN_CIRCUIT_KEY` in `src/lib/contract-sync.ts`) so the
 * two breakers are isolated and one outage cannot open the other's circuit.
 */
export const HORIZON_CIRCUIT_KEY = "horizon";

/**
 * Check response schema major versions this client understands. A payload
 * whose major is not listed here is rejected (fail closed) rather than being
 * interpreted with a possibly-incompatible shape.
 */
export const SUPPORTED_CHECK_SCHEMA_MAJORS: readonly number[] = [1];

/** Stable reason code emitted when a payload's schema version is unusable. */
export const CHECK_REASON_UNSUPPORTED_SCHEMA_VERSION =
  "unsupported_schema_version";

/** Stable reason code emitted when a payload is empty or not valid JSON. */
export const CHECK_REASON_MALFORMED_PAYLOAD = "malformed_payload";

/** Stable reason code emitted when a payload exceeds the size budget. */
export const CHECK_REASON_PAYLOAD_TOO_LARGE = "payload_too_large";

/** Maximum accepted response body size, in bytes, before failing closed. */
export const CHECK_MAX_PAYLOAD_BYTES = 1_000_000;

export type CheckOutcome =
  | { kind: "ok"; result: HorizonCheckResult }
  | { kind: "rate_limited"; retryAfterSeconds: number | null; errors: string[] }
  | { kind: "circuit_open"; errors: string[] }
  | { kind: "timeout" }
  | { kind: "budget_exhausted" }
  | { kind: "aborted" }
  | { kind: "network_error" }
  | {
      kind: "schema_error";
      reason: string;
      errors: string[];
    }
  | { kind: "error"; status: number; errors: string[] };

/**
 * Parse a `schema_version` string into its major number. Returns `null` when
 * the value is missing, not a string, or not of the form `<major>[.<minor>]`
 * with a non-negative integer major.
 */
export function parseSchemaMajor(version: unknown): number | null {
  if (typeof version !== "string") return null;
  const match = /^(\d+)(?:\.\d+)*$/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

/**
 * True when a payload's `schema_version` has a major this client supports.
 */
export function isSupportedSchemaVersion(version: unknown): boolean {
  const major = parseSchemaMajor(version);
  return major !== null && SUPPORTED_CHECK_SCHEMA_MAJORS.includes(major);
}

/**
 * True when a successful (HTTP 200) `HorizonCheckResult`'s `errors` match the
 * known transient-Horizon-failure conventions emitted by `src/lib/horizon.ts`
 * (circuit breaker open, or a generic wrapped Horizon error).
 *
 * Only Horizon-specific markers are recognized here. Soroban failures use a
 * different prefix (`Soroban error:`) and must not be classified as a
 * Horizon circuit-open, preserving breaker isolation.
 */
function isTransientHorizonError(errors: string[] | undefined): boolean {
  if (!errors || errors.length === 0) return false;
  return errors.some(
    (error) =>
      error.includes("temporarily unavailable") ||
      error.startsWith("Horizon error:")
  );
}

function parseRetryAfter(response: Response): number | null {
  const header = response.headers.get("Retry-After");
  if (!header) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Generate a stable correlation key for a single logical check. Uses
 * `crypto.randomUUID` when available and falls back to a random string. The
 * header is informational only — `/api/check` does not dedupe on it.
 */
function createIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `check-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<"slept" | "aborted"> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve("aborted");
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve("slept");
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * True when an outcome represents a transient failure worth retrying. A
 * `rate_limited` outcome is retried only when the server did not ask us to
 * wait longer than our bounded backoff budget. Schema errors are terminal —
 * retrying an incompatible payload cannot succeed.
 */
function isRetryable(outcome: CheckOutcome): boolean {
  switch (outcome.kind) {
    case "timeout":
    case "network_error":
    case "circuit_open":
      return true;
    case "rate_limited":
      return (
        outcome.retryAfterSeconds === null ||
        outcome.retryAfterSeconds * 1000 <= CHECK_MAX_DELAY_MS
      );
    case "error":
      return outcome.status >= 500;
    default:
      return false;
  }
}

/**
 * Read a response body while enforcing `CHECK_MAX_PAYLOAD_BYTES`. Returns a
 * discriminated result so callers can emit the stable `payload_too_large` or
 * `malformed_payload` reason codes without throwing.
 */
async function readBoundedBody(
  response: Response
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: string; errors: string[] }
> {
  const declared = response.headers.get("Content-Length");
  if (declared !== null) {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > CHECK_MAX_PAYLOAD_BYTES) {
      return {
        ok: false,
        reason: CHECK_REASON_PAYLOAD_TOO_LARGE,
        errors: [
          `Check response exceeded ${CHECK_MAX_PAYLOAD_BYTES} bytes (declared ${declaredBytes}).`,
        ],
      };
    }
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    return {
      ok: false,
      reason: CHECK_REASON_MALFORMED_PAYLOAD,
      errors: ["Check response body could not be read."],
    };
  }

  const byteLength =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(text).length
      : text.length;
  if (byteLength > CHECK_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      reason: CHECK_REASON_PAYLOAD_TOO_LARGE,
      errors: [
        `Check response exceeded ${CHECK_MAX_PAYLOAD_BYTES} bytes (received ${byteLength}).`,
      ],
    };
  }

  if (text.trim().length === 0) {
    return {
      ok: false,
      reason: CHECK_REASON_MALFORMED_PAYLOAD,
      errors: ["Check response body was empty."],
    };
  }

  return { ok: true, text };
}

/**
 * Parse a successful `/api/check` body, enforcing the payload size budget,
 * JSON well-formedness, and schema-version negotiation. Returns either the
 * parsed `HorizonCheckResult` or a `schema_error` outcome carrying the stable
 * `CHECK_REASON_*` code.
 */
async function parseCheckPayload(
  response: Response
): Promise<
  | { ok: true; result: HorizonCheckResult }
  | { ok: false; outcome: Extract<CheckOutcome, { kind: "schema_error" }> }
> {
  const body = await readBoundedBody(response);
  if (!body.ok) {
    return {
      ok: false,
      outcome: { kind: "schema_error", reason: body.reason, errors: body.errors },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return {
      ok: false,
      outcome: {
        kind: "schema_error",
        reason: CHECK_REASON_MALFORMED_PAYLOAD,
        errors: ["Check response was not valid JSON."],
      },
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      outcome: {
        kind: "schema_error",
        reason: CHECK_REASON_MALFORMED_PAYLOAD,
        errors: ["Check response was not a JSON object."],
      },
    };
  }

  const record = parsed as Record<string, unknown>;
  if (!isSupportedSchemaVersion(record.schema_version)) {
    return {
      ok: false,
      outcome: {
        kind: "schema_error",
        reason: CHECK_REASON_UNSUPPORTED_SCHEMA_VERSION,
        errors: [
          `Unsupported check schema version: ${String(record.schema_version)}.`,
        ],
      },
    };
  }

  return { ok: true, result: record as unknown as HorizonCheckResult };
}

export interface CheckAddressOptions {
  signal?: AbortSignal;
  budget?: TimeoutBudget;
  fetchImpl?: typeof fetch;
}

/**
 * Call `POST /api/check` for a single address, normalizing the response into a
 * `CheckOutcome`. Retries transient failures up to `CHECK_MAX_ATTEMPTS`.
 */
export async function checkAddress(
  address: string,
  options: CheckAddressOptions = {}
): Promise<CheckOutcome> {
  const { signal, fetchImpl = fetch } = options;
  const budget = options.budget ?? createTimeoutBudget(ACTION_LOOKUP_BUDGET_MS);
  const idempotencyKey = createIdempotencyKey();

  let lastOutcome: CheckOutcome = { kind: "network_error" };

  for (let attempt = 1; attempt <= CHECK_MAX_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) return { kind: "aborted" };

    const remaining = budget.remainingMs();
    if (remaining <= 0) return { kind: "budget_exhausted" };

    const timeoutMs = Math.min(CHECK_TIMEOUT_MS, remaining);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let outcome: CheckOutcome;
    try {
      const response = await fetchImpl("/api/check", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ address }),
        signal: controller.signal,
      });

      if (response.status === 429) {
        outcome = {
          kind: "rate_limited",
          retryAfterSeconds: parseRetryAfter(response),
          errors: ["Rate limited by check API."],
        };
      } else if (!response.ok) {
        outcome = {
          kind: "error",
          status: response.status,
          errors: [`Check API returned HTTP ${response.status}.`],
        };
      } else {
        const parsed = await parseCheckPayload(response);
        if (!parsed.ok) {
          outcome = parsed.outcome;
        } else if (isTransientHorizonError(parsed.result.errors)) {
          outcome = {
            kind: "circuit_open",
            errors: parsed.result.errors ?? [],
          };
        } else {
          outcome = { kind: "ok", result: parsed.result };
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        outcome = { kind: "aborted" };
      } else if (
        error instanceof DOMException &&
        error.name === "AbortError"
      ) {
        outcome = { kind: "timeout" };
      } else {
        outcome = { kind: "network_error" };
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    lastOutcome = outcome;

    if (outcome.kind === "ok" || outcome.kind === "aborted") {
      return outcome;
    }

    if (!isRetryable(outcome) || attempt === CHECK_MAX_ATTEMPTS) {
      return outcome;
    }

    const delay = computeJitteredDelay(CHECK_RETRY_BASE_MS, attempt);
    const slept = await sleep(delay, signal);
    if (slept === "aborted") return { kind: "aborted" };
  }

  return lastOutcome;
}
