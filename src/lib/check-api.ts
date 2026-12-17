import { NextResponse } from "next/server";

import type { HorizonCheckResult, ReadinessStatus } from "@/types";
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
} from "@/lib/circuit-breaker";

export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

export const HORIZON_BREAKER_NAME = "horizon";
export const SOROBAN_BREAKER_NAME = "soroban";

/**
 * Response schema version negotiation shared by the check API server and the
 * check-api client. The server stamps every check payload with
 * {@link CHECK_SCHEMA_VERSION}; the client accepts any payload whose major
 * matches {@link SUPPORTED_CHECK_SCHEMA_MAJOR} and fails closed otherwise.
 *
 * Bump the major only for breaking payload changes; bump the minor for
 * additive, backward-compatible fields.
 */
export const CHECK_SCHEMA_VERSION = "1.0";
export const SUPPORTED_CHECK_SCHEMA_MAJOR = 1;

/** Stable reason codes surfaced when schema negotiation fails. */
export const CHECK_SCHEMA_REASON_CODES = {
  missing: "check_schema_missing",
  malformed: "check_schema_malformed",
  unsupported: "check_schema_unsupported",
  oversized: "check_schema_oversized",
} as const;

export type CheckSchemaReasonCode =
  (typeof CHECK_SCHEMA_REASON_CODES)[keyof typeof CHECK_SCHEMA_REASON_CODES];

/** Upper bound on a check payload before it is rejected as oversized. */
export const MAX_CHECK_PAYLOAD_BYTES = 64 * 1024;

/**
 * Parse the major component of a schema version string (e.g. "1.0" -> 1).
 * Returns null when the version is missing or not a well-formed
 * `<major>.<minor>` string so callers can fail closed with a stable reason
 * code instead of silently accepting an unknown payload.
 */
export function parseSchemaMajor(version: unknown): number | null {
  if (typeof version !== "string") return null;
  const match = /^(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}

/**
 * Whether a schema version string is compatible with this client. Only the
 * supported major is accepted; minor bumps remain backward-compatible.
 */
export function isSupportedSchemaVersion(version: unknown): boolean {
  const major = parseSchemaMajor(version);
  return major !== null && major === SUPPORTED_CHECK_SCHEMA_MAJOR;
}

/**
 * Shared circuit breakers guarding outbound Stellar calls. A single breaker
 * per upstream keeps state consistent across requests so a Horizon or Soroban
 * outage trips once and short-circuits subsequent calls instead of cascading.
 */
export const horizonBreaker = new CircuitBreaker();
export const sorobanBreaker = new CircuitBreaker();

export function emptyCheckResult(
  readiness: ReadinessStatus = "not_ready",
  errors: string[] = [],
): HorizonCheckResult {
  return {
    funded: false,
    trustline: false,
    trustline_authorized: false,
    verified: false,
    xlm_balance: "0",
    spendable_xlm_balance: "0",
    usdc_balance: "0",
    errors,
    readiness,
  };
}

/**
 * Run an outbound Horizon call through the shared breaker. When the breaker is
 * open (or the upstream fails) a stable, actionable error is surfaced instead
 * of letting the failure cascade through the dashboard.
 */
export async function withHorizonBreaker<T>(
  fn: () => Promise<T>,
): Promise<T> {
  return horizonBreaker.call(fn);
}

/**
 * Run an outbound Soroban call through the shared breaker. Mirrors
 * {@link withHorizonBreaker} so both upstreams degrade identically.
 */
export async function withSorobanBreaker<T>(
  fn: () => Promise<T>,
): Promise<T> {
  return sorobanBreaker.call(fn);
}

/**
 * Map a breaker/upstream failure to a stable, user-facing message. Open
 * breakers report a degraded state so the UI can show a retry hint rather than
 * a generic 500.
 */
export function describeBreakerError(error: unknown): {
  message: string;
  degraded: boolean;
} {
  if (error instanceof CircuitBreakerOpenError) {
    return {
      message:
        "Stellar network is temporarily unavailable. Please retry shortly.",
      degraded: true,
    };
  }
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "Stellar network request failed.";
  return { message, degraded: false };
}

/**
 * Read the idempotency key supplied by the check-api client on mutation
 * requests (e.g. recheck). Returns a trimmed key or null when absent/blank so
 * callers can reject malformed input with a stable error.
 */
export function readIdempotencyKey(request: Request): string | null {
  const raw = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (raw === null) return null;
  const key = raw.trim();
  return key.length > 0 ? key : null;
}

export function jsonCheckError(
  errors: string[],
  status: number,
  readiness: ReadinessStatus = "not_ready",
  headers?: HeadersInit
) {
  return NextResponse.json(emptyCheckResult(readiness, errors), {
    status,
    ...(headers ? { headers } : {}),
  });
}

export function jsonCheckResult(
  result: HorizonCheckResult,
  status = 200,
  headers?: HeadersInit
) {
  return NextResponse.json(
    { ...result, schema_version: CHECK_SCHEMA_VERSION },
    {
      status,
      ...(headers ? { headers } : {}),
    }
  );
}
