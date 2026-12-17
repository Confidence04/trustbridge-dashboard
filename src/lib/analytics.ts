/**
 * Analytics adapter for TrustBridge Dashboard.
 *
 * Provides a simple interface for tracking product events.
 * Defaults to a no-op when no analytics key is configured.
 *
 * Supported adapters:
 * - PostHog (if POSTHOG_API_KEY is set)
 * - Console logging (fallback for development)
 * - No-op (default when no key is configured)
 *
 * Environment variables:
 * - NEXT_PUBLIC_POSTHOG_API_KEY — enables PostHog in the browser
 * - NEXT_PUBLIC_POSTHOG_HOST   — optional PostHog ingestion host (browser)
 * - POSTHOG_API_KEY            — enables PostHog on the server (Node.js API routes)
 * - POSTHOG_HOST               — optional PostHog ingestion host (server)
 *
 * When neither key is set the adapter is a no-op; no events are sent and no
 * errors are raised. Set DEBUG=true to see console-logged events in development.
 */

export type EventType =
  | "registration_created"
  | "registration_updated"
  | "recheck_completed"
  | "batch_recheck_started"
  | "csv_exported"
  | "soroban_mirror_completed"
  | "dispute_opened"
  | "dispute_closed";

export interface AnalyticsEvent {
  type: EventType;
  timestamp: number;
  properties?: Record<string, unknown>;
}

interface AnalyticsAdapter {
  track(event: EventType, properties?: Record<string, unknown>): void;
  identify(userId: string, properties?: Record<string, unknown>): void;
  reset(): void;
}

/**
 * No-op adapter — used when no analytics key is configured.
 */
class NoOpAdapter implements AnalyticsAdapter {
  track(): void {
    // No-op
  }
  identify(): void {
    // No-op
  }
  reset(): void {
    // No-op
  }
}

/**
 * Console adapter — logs events to the console for development.
 */
class ConsoleAdapter implements AnalyticsAdapter {
  track(event: EventType, properties?: Record<string, unknown>): void {
    console.log(`[Analytics] ${event}`, properties);
  }
  identify(userId: string, properties?: Record<string, unknown>): void {
    console.log(`[Analytics] identify: ${userId}`, properties);
  }
  reset(): void {
    console.log("[Analytics] reset");
  }
}

/**
 * PostHog adapter — sends events to PostHog.
 * Requires POSTHOG_API_KEY and optionally POSTHOG_HOST.
 */
class PostHogAdapter implements AnalyticsAdapter {
  private apiKey: string;
  private host: string;
  private initialized = false;

  constructor(apiKey: string, host?: string) {
    this.apiKey = apiKey;
    this.host = host || "https://app.posthog.com";
  }

  private async init(): Promise<void> {
    if (this.initialized) return;

    try {
      const posthog = await import("posthog-js").then((m) => m.default);
      posthog.init(this.apiKey, {
        api_host: this.host,
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
      });
      this.initialized = true;
    } catch {
      console.warn("[Analytics] Failed to initialize PostHog");
    }
  }

  async track(event: EventType, properties?: Record<string, unknown>): Promise<void> {
    await this.init();
    try {
      const posthog = await import("posthog-js").then((m) => m.default);
      posthog.capture(event, properties);
    } catch {
      // Silently ignore — analytics should never block the user
    }
  }

  async identify(userId: string, properties?: Record<string, unknown>): Promise<void> {
    await this.init();
    try {
      const posthog = await import("posthog-js").then((m) => m.default);
      posthog.identify(userId, properties);
    } catch {
      // Silently ignore
    }
  }

  async reset(): Promise<void> {
    try {
      const posthog = await import("posthog-js").then((m) => m.default);
      posthog.reset();
    } catch {
      // Silently ignore
    }
  }
}

/**
 * Get the analytics adapter instance.
 * Returns a no-op adapter when no key is configured.
 */
function getAnalyticsAdapter(): AnalyticsAdapter {
  if (typeof window === "undefined") {
    // Server-side: no-op
    return new NoOpAdapter();
  }

  const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_API_KEY?.trim();
  if (posthogKey) {
    return new PostHogAdapter(posthogKey, process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim());
  }

  // Development fallback: console logging
  if (process.env.NODE_ENV === "development") {
    return new ConsoleAdapter();
  }

  return new NoOpAdapter();
}

const adapter = getAnalyticsAdapter();

/**
 * Track a registration event.
 */
export function trackRegistrationCreated(properties?: {
  userId?: string;
  stellarAddress?: string;
}): void {
  adapter.track("registration_created", properties);
}

/**
 * Track a registration update event.
 */
export function trackRegistrationUpdated(properties?: {
  userId?: string;
  stellarAddress?: string;
  fieldsChanged?: string[];
}): void {
  adapter.track("registration_updated", properties);
}

/**
 * Track a recheck completion event.
 */
export function trackRecheckCompleted(properties?: {
  totalChecked?: number;
  changed?: number;
  durationMs?: number;
}): void {
  adapter.track("recheck_completed", properties);
}

/**
 * Track a batch recheck start event.
 */
export function trackBatchRecheckStarted(properties?: {
  totalRegistrations?: number;
}): void {
  adapter.track("batch_recheck_started", properties);
}

/**
 * Track a CSV export event.
 */
export function trackCsvExported(properties?: {
  rowCount?: number;
}): void {
  adapter.track("csv_exported", properties);
}

/**
 * Track a Soroban mirror completion event.
 */
export function trackSorobanMirrorCompleted(properties?: {
  success?: boolean;
  txHash?: string;
  durationMs?: number;
}): void {
  adapter.track("soroban_mirror_completed", properties);
}

/**
 * Identify a user for analytics.
 */
export function identifyUser(userId: string, properties?: Record<string, unknown>): void {
  adapter.identify(userId, properties);
}

/**
 * Reset analytics state (e.g., on logout).
 */
export function resetAnalytics(): void {
  adapter.reset();
}

// ---------------------------------------------------------------------------
// Server-side analytics
// ---------------------------------------------------------------------------

/**
 * Lightweight server-side adapter.
 *
 * Uses the PostHog Events API (server-to-server) when POSTHOG_API_KEY is set,
 * falls back to console logging in development, and is a no-op otherwise.
 * Never throws — analytics must not affect request latency or correctness.
 *
 * Issue #516 — identify() attaches maintainerOrgId as a PostHog group property
 * when present, enabling org-scoped analytics for multi-tenant deployments.
 * Stellar addresses and access tokens are never sent.
 */
class ServerPostHogAdapter implements AnalyticsAdapter {
  private readonly apiKey: string;
  private readonly host: string;

  constructor(apiKey: string, host?: string) {
    this.apiKey = apiKey;
    this.host = (host ?? "https://app.posthog.com").replace(/\/$/, "");
  }

  track(event: EventType, properties?: Record<string, unknown>): void {
    const body = JSON.stringify({
      api_key: this.apiKey,
      event,
      distinct_id: (properties?.userId as string | undefined) ?? "server",
      properties: { ...properties, $lib: "trustbridge-server" },
      timestamp: new Date().toISOString(),
    });

    // Fire-and-forget — do not await, do not throw
    fetch(`${this.host}/capture/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }).catch(() => {
      // Silently ignore network errors — analytics must never affect the app
    });
  }

  /**
   * Issue #516 — server-side identify with org scope.
   *
   * Sends a PostHog `$identify` event attaching the user to their maintainer
   * org via a `$groups` property so PostHog dashboards can filter by
   * organisation without exposing PII.
   *
   * Rules:
   *   - Anonymous / empty userId → no-op (no pollution of the identify stream)
   *   - Never sends stellarAddress, publicKey, or any access token
   *   - maintainerOrgId attached to both `$set` and `$groups` when present
   */
  identify(userId: string, properties?: Record<string, unknown>): void {
    if (!userId || !userId.trim()) return;

    const safe: Record<string, unknown> = {};
    if (properties) {
      for (const [key, value] of Object.entries(properties)) {
        if (key === "stellarAddress" || key === "publicKey" || key === "accessToken") {
          continue;
        }
        safe[key] = value;
      }
    }

    const orgId = safe.maintainerOrgId;
    const payload: Record<string, unknown> = {
      ...safe,
      $lib: "trustbridge-server",
    };
    if (typeof orgId === "string" && orgId.trim()) {
      payload.$groups = { maintainer_org: orgId };
    }

    const body = JSON.stringify({
      api_key: this.apiKey,
      event: "$identify",
      distinct_id: userId,
      properties: payload,
      timestamp: new Date().toISOString(),
    });

    fetch(`${this.host}/capture/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }).catch(() => {
      // Silently ignore network errors
    });
  }

  reset(): void {
    // Server-side reset is a no-op
  }
}

/**
 * Server-side analytics adapter singleton.
 */
function getServerAnalyticsAdapter(): AnalyticsAdapter {
  const posthogKey = process.env.POSTHOG_API_KEY?.trim();
  if (posthogKey) {
    return new ServerPostHogAdapter(posthogKey, process.env.POSTHOG_HOST?.trim());
  }

  if (process.env.NODE_ENV === "development") {
    return new ConsoleAdapter();
  }

  return new NoOpAdapter();
}

const serverAdapter = getServerAnalyticsAdapter();

/**
 * Track a server-side analytics event.
 */
export function trackServerEvent(
  event: EventType,
  properties?: Record<string, unknown>
): void {
  serverAdapter.track(event, properties);
}

/**
 * Identify a user on the server side.
 */
export function identifyServerUser(
  userId: string,
  properties?: Record<string, unknown>
): void {
  serverAdapter.identify(userId, properties);
}

// ---------------------------------------------------------------------------
// Registration metrics (Prometheus)
// ---------------------------------------------------------------------------

/**
 * Bounded set of verify failure reason labels.
 *
 * Unknown, empty, oversized, or malformed reasons collapse into the
 * `unknown` bucket so Prometheus label cardinality stays bounded during
 * registration spikes.
 */
export const VERIFY_FAIL_REASONS = [
  "invalid_address",
  "invalid_signature",
  "network_error",
  "timeout",
  "rate_limited",
  "duplicate",
  "unknown",
] as const;

export type VerifyFailReason = (typeof VERIFY_FAIL_REASONS)[number];

const MAX_REASON_LENGTH = 64;
const REASON_PATTERN = /^[a-z0-9_]+$/;

/**
 * Normalize a raw verify failure reason into a bounded bucket from
 * VERIFY_FAIL_REASONS. Unknown, empty, oversized, or malformed values
 * collapse into `unknown`.
 */
export function normalizeVerifyFailReason(reason: unknown): VerifyFailReason {
  if (typeof reason !== "string") return "unknown";
  const trimmed = reason.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_REASON_LENGTH) return "unknown";
  if (!REASON_PATTERN.test(trimmed)) return "unknown";
  return (VERIFY_FAIL_REASONS as readonly string[]).includes(trimmed)
    ? (trimmed as VerifyFailReason)
    : "unknown";
}

const registrationMetrics = new Map<string, number>();

function metricKey(name: string, labels: Record<string, string>): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  const labelStr = entries.map(([k, v]) => `${k}="${v}"`).join(",");
  return labelStr ? `${name}{${labelStr}}` : name;
}

/**
 * Increment a registration metric counter.
 */
export function incrementRegistrationMetric(
  name: string,
  labels: Record<string, string> = {},
  value = 1
): void {
  if (!Number.isFinite(value) || value <= 0) return;
  const key = metricKey(name, labels);
  registrationMetrics.set(key, (registrationMetrics.get(key) ?? 0) + value);
}

/**
 * Reset all registration metrics (primarily for tests).
 */
export function resetRegistrationMetrics(): void {
  registrationMetrics.clear();
}

/**
 * Render registration metrics in Prometheus text exposition format.
 */
export function renderRegistrationMetrics(): string {
  const lines: string[] = [];
  for (const [key, value] of registrationMetrics.entries()) {
    lines.push(`${key} ${value}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
