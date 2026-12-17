# Action Lookup Cache & Timeout Budget

This document describes the timeout-budget behavior of `lookupActions` in
`src/lib/action-lookup.ts` and how it is exercised by
`src/lib/action-lookup.test.ts`.

## Constants

- `ACTION_LOOKUP_BUDGET_MS` — total wall-clock budget for a single
  `lookupActions` invocation across all repositories in the org.
- `ACTION_LOOKUP_MIN_SLICE_MS` — minimum time slice guaranteed to each
  repository lookup, so a single slow repository cannot starve the rest.

## Budget semantics

`createTimeoutBudget(totalMs, minSliceMs)` returns a budget object that
hands out per-lookup deadlines. The guarantees are:

1. **No single repo can consume the whole budget.** A slow repository is
   capped at its slice, leaving remaining time for other repositories.
2. **Every lookup gets at least `ACTION_LOOKUP_MIN_SLICE_MS`.** Even when
   the remaining budget is small, the budget grants the minimum slice so
   each repository gets a fair chance to respond.
3. **Budget exhaustion returns partial results.** When the total budget is
   exhausted, `lookupActions` stops scheduling further lookups and returns
   the results collected so far together with a documented status
   indicating the budget was exhausted (partial results), rather than
   failing the whole readiness view.

## Status values

- `ok` — all repositories were looked up within budget.
- `partial` — the budget was exhausted; results contain only the
  repositories that completed before exhaustion.

## Tests

`src/lib/action-lookup.test.ts` uses fake timers to verify:

- a slow repository cannot exhaust `ACTION_LOOKUP_BUDGET_MS`;
- each lookup receives at least `ACTION_LOOKUP_MIN_SLICE_MS`;
- budget exhaustion returns partial results with the documented status.

Run the targeted tests with:

```
npm test -- src/lib/action-lookup.test.ts
```
