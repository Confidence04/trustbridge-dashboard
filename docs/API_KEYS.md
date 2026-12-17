# API Keys

Maintainers can create short-lived API keys that gate treasury export automation
and other privileged operations without sharing GitHub credentials.

← Back to [ARCHITECTURE.md](./ARCHITECTURE.md) | [README](../README.md)

---

## Overview

| Route | Method | Guard | Purpose |
|-------|--------|-------|---------|
| `/api/settings/api-keys` | `GET` | Maintainer session | List all keys (no raw value) |
| `/api/settings/api-keys` | `POST` | Maintainer session + CSRF | Create key — raw value returned once |
| `/api/settings/api-keys/[id]` | `DELETE` | Maintainer session + CSRF | Revoke key (soft delete) |

---

## Key lifecycle

```
Create → raw key shown once → stored as SHA-256 hash only
         ↓
      Active (revokedAt = null)
         ↓
      Revoke → revokedAt = now()   ← soft delete, row retained for audit
```

The raw key is **never stored**. Only its SHA-256 hex digest (`keyHash`) is
persisted in the `ApiKey` table. If a key is lost after creation it cannot be
recovered — create a new one and revoke the old one.

---

## Scopes

| Scope | Description |
|-------|-------------|
| `treasury:read` | Read treasury balances and contributor readiness |
| `treasury:export` | Download the Wave payout CSV |
| `contributors:read` | Read contributor registrations |
| `contributors:write` | Trigger re-checks and batch operations |

Scopes are stored as a `String[]` column on the `ApiKey` row and validated
server-side against `VALID_SCOPES` in `src/app/api/settings/api-keys/route.ts`.
An invalid scope in the `POST` body returns `400`.

---

## Scope enforcement matrix

`src/lib/api-key-auth.ts` enforces scopes on every API-key-authenticated
request. `enforceApiKeyScope` checks the key's granted scopes against the
required scope, and `apiKeyScopeRejectionStatus` maps the outcome to an HTTP
status. The full `API_KEY_SCOPES × required scope` matrix is covered by
`tests/unit/api-key-auth.test.ts`.

### Status decisions

| Condition | Status | Helper |
|-----------|--------|--------|
| Missing, malformed, unknown, expired, or revoked key | `401` | `apiKeyScopeRejectionStatus` |
| Valid key, but required scope not granted | `403` | `apiKeyScopeRejectionStatus` |
| Valid key with required scope, rate limit exceeded | `429` | `apiKeyRateLimitedResponse` |
| Valid key with required scope, within rate limit | `200` (allowed) | `enforceApiKeyScope` |

A key holding the wildcard `*` scope satisfies every required scope. Unknown
required scopes are never satisfied by a non-wildcard key.

### Error response shapes

All rejections return JSON with a stable `error` code and a human-readable
`message`:

```jsonc
// 401 — missing or invalid key
{ "error": "unauthorized", "message": "Missing or invalid API key" }

// 403 — insufficient scope
{ "error": "forbidden", "message": "API key lacks required scope: <scope>" }

// 429 — rate limited
{ "error": "rate_limited", "message": "Too many requests" }
```

The `429` response also carries `Retry-After` and `RateLimit-*` headers. The
`403` response includes the missing scope name so operators can diagnose
under-scoped keys without exposing key material.

---

## UI — ApiKeyPanel

`src/components/ApiKeyPanel.tsx` renders on the maintainer settings page.

### Test IDs (data-testid)

| testid | Element |
|--------|---------|
| `api-key-panel` | Root card |
| `maintainer-only-message` | Message shown to non-maintainers |
| `raw-key-banner` | One-time secret reveal banner |
| `raw-key-value` | `<code>` containing the raw key |
| `copy-raw-key-button` | Clipboard copy button |
| `dismiss-raw-key-button` | Banner dismiss button |
| `create-api-key-form` | Create form wrapper |
| `api-key-name-input` | Name text input |
| `scope-checkboxes` | Scope checkbox group wrapper |
| `scope-checkbox-{scope}` | Individual scope checkbox (e.g. `scope-checkbox-treasury:read`) |
| `create-api-key-button` | Submit button |
| `create-error` | Inline create error message |
| `api-key-list` | Existing keys list wrapper |
| `api-key-row-{id}` | Individual key row |
| `revoke-button-{id}` | Revoke button on an active key |
| `revoked-badge-{id}` | "Revoked" badge on a revoked key |
| `revoke-error` | Inline revoke error message |

---

## Security notes

- **One-time disclosure** — the raw key is returned in `POST` response body
  exactly once and never stored; it cannot be retrieved from the API afterwards.
- **Hash storage** — `ApiKey.keyHash` is a SHA-256 hex digest. It cannot be
  reversed to obtain the raw key.
- **Soft delete** — `DELETE` sets `revokedAt`; the row is retained for audit.
  Hard deletes are not supported through the API.
- **Maintainer-only** — all three endpoints verify `session.user.isMaintainer`.
  A non-maintainer (including an unauthenticated request) receives `403`.
- **CSRF** — `POST` and `DELETE` routes call `assertSameOrigin()` before
  touching the session.

---

## Database model

```prisma
model ApiKey {
  id        String    @id @default(cuid())
  name      String
  keyHash   String    @unique   // SHA-256 hex digest
  scopes    String[]
  createdAt DateTime  @default(now())
  revokedAt DateTime?           // null = active, non-null = revoked
}
```

---

## Testing

Tests live in `src/components/ApiKeyPanel.test.tsx` and cover:

- `GET` — 403 for unauthenticated / non-maintainer, 200 with key list for maintainer
- `POST` — CSRF guard, 403 for non-maintainer, 400 for missing name, 400 for
  invalid scope, 201 with `rawKey` present exactly once, hash stored not plaintext
- `DELETE` — CSRF guard, 403 for non-maintainer, 404 for missing id, 409 for
  already-revoked, 200 soft-delete with `revokedAt` set

Scope enforcement tests live in `tests/unit/api-key-auth.test.ts` and cover the
full `API_KEY_SCOPES × required scope` matrix for `enforceApiKeyScope`,
`apiKeyScopeRejectionStatus`, `apiKeyScopeForbiddenResponse`, and
`apiKeyRateLimitedResponse`, asserting `401` / `403` / `429` decisions and the
JSON error payload shape.

Run with:

```bash
npm test
# or target just these files:
npx vitest run src/components/ApiKeyPanel.test.tsx tests/unit/api-key-auth.test.ts
```
# Maintainer API Keys

← Back to [README](../README.md) · See also [Environment variables](./ENVIRONMENT.md) · [Architecture](./ARCHITECTURE.md)

---

## Why API keys?

Scheduled export jobs (cron, CI pipelines, treasury automation) need to call the contributor export endpoints without a human GitHub OAuth session. Forwarding a session cookie to a cron job is:

- **Fragile** — the cookie expires when the maintainer's session does.
- **Over-privileged** — a session carries the maintainer's full identity and all GitHub permissions.
- **Unauditable** — there is no way to distinguish a human export from an automated one in the audit log.

API keys solve all three problems: they are long-lived, scoped to the minimum required permission (`export:read`), and produce a distinct `actorLogin` (`api-key:<name>`) in every audit log entry.

---

## Security model

| Property | Detail |
|---|---|
| **Raw key** | Shown once at creation. Never stored in the database, never logged. |
| **Storage** | Only the SHA-256 hex digest (`keyHash`) is persisted in the `ApiKey` table. |
| **Key format** | `tb_<43 url-safe base64 chars>` (~258 bits of entropy from `crypto.randomBytes(32)`). |
| **Scope** | `export:read` — read-only access to `/api/contributors/export/*`. |
| **Expiry** | Optional ISO-8601 datetime. Expired keys are rejected at the DB lookup step. |
| **Revocation** | Soft-delete (`revokedAt` timestamp set on DELETE). Effective on the next request — no propagation delay. |
| **Rate limiting** | 60 requests per 60 seconds per source IP (in-process sliding window). Returns `429` with `RateLimit-*` / `Retry-After` headers. |
| **Max keys** | 10 active (non-revoked) keys per maintainer. Keeps credential inventory manageable. |
| **Audit trail** | `api_key.created`, `api_key.revoked`, `api_key.use_rejected` written to `AuditLog` on every relevant event. |
| **Plaintext guard** | `isValidApiKeyFormat()` rejects malformed values before the DB round-trip. |

### Scope bitmask

Scopes are submitted and stored as named strings (for example, `scopes: ["export:read"]`). Authorization maps those names to a bitmask so scope checks are composable; the database and API response remain string arrays.

| Scope | Bit | Mask | Permission |
|---|---:|---:|---|
| `export:read` | 0 | `1` (`0b0001`) | Read `/api/contributors/export/*` and `/api/treasury/export`; no write access |
| `cron:trigger` | 1 | `2` (`0b0010`) | Trigger `POST /api/cron/export` and `POST /api/cron/digest`; no session rights |

Bits are zero-based and masks are powers of two (`1 << bit`). Unknown scope names grant no permissions and are rejected when creating keys. The wildcard `*` is reserved for internal authorization use and cannot be created through the management API. New scopes must be assigned the next unused bit and added to the shared scope definitions before they are exposed.

> The rate limiter is in-process. On multi-instance deployments the effective limit is `N × 60` where N is the number of running instances. This is noted in `ENVIRONMENT.md` and acceptable for abuse prevention.

---

## Creating a key

### Via the settings UI

1. Go to `/dashboard/settings` (requires `operator` or `admin` role).
2. Find the **API keys** card.
3. Enter a descriptive name (e.g. `nightly-export-cron`) and click **Create key**.
  The scope badge tooltip shows its bit and mask; currently all UI-created keys use `export:read` (bit 0, mask 1).
4. Copy the secret from the green banner — it will **not** be shown again.
5. Store it in your CI/CD secret store (e.g. GitHub Actions secrets).

### Via the API (curl)

```bash
curl -X POST https://your-deployment.vercel.app/api/settings/api-keys \
  -H "Content-Type: application/json" \
  -H "Cookie: next-auth.session-token=<your-session-cookie>" \
  -d '{"name": "nightly-export-cro

/* … truncated 8566 chars — edit only what you need near the top … */
