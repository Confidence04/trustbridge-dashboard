import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_LOOKUP_BUDGET_MS,
  ACTION_LOOKUP_MIN_SLICE_MS,
  createTimeoutBudget,
  lookupActions,
} from "./action-lookup";

/**
 * Timeout-budget tests for `lookupActions` / `createTimeoutBudget`.
 *
 * Fake timers drive the shared deadline so we can assert that a slow repo
 * cannot consume the whole `ACTION_LOOKUP_BUDGET_MS`, that every lookup gets
 * at least `ACTION_LOOKUP_MIN_SLICE_MS`, and that exhaustion surfaces as the
 * documented `budget_exhausted` outcome (partial results are preserved by the
 * caller, which keeps the readiness view populated).
 */

describe("createTimeoutBudget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults to ACTION_LOOKUP_BUDGET_MS and reports remaining time", () => {
    const budget = createTimeoutBudget();
    expect(budget.deadline).toBe(Date.now() + ACTION_LOOKUP_BUDGET_MS);
    expect(budget.remainingMs()).toBe(ACTION_LOOKUP_BUDGET_MS);
    expect(budget.isExhausted()).toBe(false);
    expect(budget.sliceMs()).toBe(ACTION_LOOKUP_BUDGET_MS);
  });

  it("caps the slice at the remaining budget and returns null once exhausted", () => {
    const budget = createTimeoutBudget(ACTION_LOOKUP_BUDGET_MS);
    vi.advanceTimersByTime(ACTION_LOOKUP_BUDGET_MS - ACTION_LOOKUP_MIN_SLICE_MS);
    expect(budget.remainingMs()).toBe(ACTION_LOOKUP_MIN_SLICE_MS);
    expect(budget.isExhausted()).toBe(false);
    expect(budget.sliceMs()).toBe(ACTION_LOOKUP_MIN_SLICE_MS);

    vi.advanceTimersByTime(1);
    expect(budget.remainingMs()).toBe(ACTION_LOOKUP_MIN_SLICE_MS - 1);
    expect(budget.isExhausted()).toBe(true);
    expect(budget.sliceMs()).toBeNull();
  });
});

describe("lookupActions timeout budget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns ok with actions on the happy path", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ actions: [{ id: "a1" }] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const budget = createTimeoutBudget();
    const outcome = await lookupActions("GABC", { budget });

    expect(outcome).toEqual({ kind: "ok", actions: [{ id: "a1" }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails fast with budget_exhausted when less than the min slice remains", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const budget = createTimeoutBudget(ACTION_LOOKUP_BUDGET_MS);
    vi.advanceTimersByTime(ACTION_LOOKUP_BUDGET_MS - ACTION_LOOKUP_MIN_SLICE_MS + 1);

    const outcome = await lookupActions("GABC", { budget });

    expect(outcome).toEqual({ kind: "budget_exhausted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts a slow lookup at the remaining slice so the budget is not consumed", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const budget = createTimeoutBudget(ACTION_LOOKUP_BUDGET_MS);
    // Simulate a slow repo: consume most of the budget before the lookup.
    vi.advanceTimersByTime(ACTION_LOOKUP_BUDGET_MS - ACTION_LOOKUP_MIN_SLICE_MS * 2);

    const pending = lookupActions("GABC", { budget });
    // The per-request timeout is capped at the remaining budget.
    vi.advanceTimersByTime(ACTION_LOOKUP_MIN_SLICE_MS * 2);

    const outcome = await pending;
    expect(outcome).toEqual({ kind: "timeout" });
    expect(budget.remainingMs()).toBe(0);
    expect(budget.isExhausted()).toBe(true);
  });

  it("returns aborted when the caller signal is already aborted", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    controller.abort();

    const outcome = await lookupActions("GABC", {
      budget: createTimeoutBudget(),
      signal: controller.signal,
    });

    expect(outcome).toEqual({ kind: "aborted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
