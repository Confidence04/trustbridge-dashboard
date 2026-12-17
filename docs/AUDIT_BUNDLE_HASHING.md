# Audit Bundle Hashing

This document describes how audit log bundles are hashed and exported.

## Audit log read/write contracts

`src/lib/audit.ts` exposes two helpers used by the audit API route:

- `recordAuditLogStrict(input)` — persists an audit entry. In strict mode a
  Prisma write failure is **not** swallowed: it throws `AuditExportError` with
  code `AUDIT_WRITE_FAILED` (status 500) so the caller aborts the privileged
  mutation instead of failing open with no trail.
- `getAuditLogPage({ organizationId, cursor, limit })` — returns an
  org-scoped page of audit logs. It rejects malformed cursors with
  `AUDIT_INVALID_CURSOR` (400), oversized pages with `AUDIT_PAGE_TOO_LARGE`
  (400, max limit 200), invalid limits with `AUDIT_INVALID_LIMIT` (400), and
  missing organization scope with `AUDIT_ORG_REQUIRED` (400).

All errors are instances of `AuditExportError` with a stable `code` and
`status` so API consumers and tests can assert on them.

## `record*Audit` helper field contracts

The following helpers in `src/lib/audit.ts` are covered by field-contract tests
(`src/lib/__tests__/audit.record-helpers.test.ts`). Each test asserts the
written `action`, `actor`, `organizationId`, and `metadata` fields, and that no
secrets, tokens, or unmasked full addresses are persisted:

| Helper | Action | Required fields |
| --- | --- | --- |
| `recordNetworkSwitchAudit` | `NETWORK_SWITCH` | `actor`, `organizationId`, `metadata.network` |
| `recordRetentionDryRunAudit` | `RETENTION_DRY_RUN` | `actor`, `organizationId`, `metadata.retentionDays` |
| `recordRegistrationDeleteAudit` | `REGISTRATION_DELETE` | `actor`, `organizationId`, `metadata.registrationId` |
| `recordDlqReplayAudit` | `DLQ_REPLAY` | `actor`, `organizationId`, `metadata.dlqId` |
| `recordCircuitBreakerForceOpenAudit` | `CIRCUIT_BREAKER_FORCE_OPEN` | `actor`, `organizationId`, `metadata.reason` |

Contract guarantees enforced by the tests:

- Missing `actor` or `organizationId` fails with a stable error rather than
  writing an unattributable record.
- Malformed or oversized metadata is rejected before persistence.
- Sensitive values (secrets, tokens, full wallet/contract addresses) are
  redacted or omitted per the existing redaction policy.

## Bundle hashing

(Existing bundle hashing behavior is unchanged by this change.)
