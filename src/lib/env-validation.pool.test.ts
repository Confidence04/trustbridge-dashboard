import { describe, it, expect } from "vitest";

import { DATABASE_POOL_LIMITS, parseDatabasePoolConfig } from "@/lib/env-validation";

const BASE = "postgresql://user:pass@localhost:5432/app";
const url = (query: string) => `${BASE}?${query}`;

describe("parseDatabasePoolConfig (#877)", () => {
  it("returns an empty config when no pool parameters are set", () => {
    expect(parseDatabasePoolConfig(BASE)).toEqual({});
  });

  it("parses every supported parameter", () => {
    expect(
      parseDatabasePoolConfig(
        url("connection_limit=5&pool_timeout=10&idle_in_transaction_session_timeout=30000&pgbouncer=true&schema=tb"),
      ),
    ).toEqual({
      connectionLimit: 5,
      poolTimeout: 10,
      idleInTransactionSessionTimeout: 30000,
      pgbouncer: true,
      schema: "tb",
    });
  });

  it("accepts the documented inclusive bounds", () => {
    const { connection_limit, pool_timeout, idle_in_transaction_session_timeout } = DATABASE_POOL_LIMITS;
    expect(parseDatabasePoolConfig(url(`connection_limit=${connection_limit.min}`)).connectionLimit).toBe(1);
    expect(parseDatabasePoolConfig(url(`connection_limit=${connection_limit.max}`)).connectionLimit).toBe(100);
    expect(parseDatabasePoolConfig(url(`pool_timeout=${pool_timeout.min}`)).poolTimeout).toBe(0);
    expect(parseDatabasePoolConfig(url(`pool_timeout=${pool_timeout.max}`)).poolTimeout).toBe(300);
    expect(
      parseDatabasePoolConfig(url(`idle_in_transaction_session_timeout=${idle_in_transaction_session_timeout.max}`))
        .idleInTransactionSessionTimeout,
    ).toBe(86_400_000);
  });

  describe.each([
    ["connection_limit", ["0", "-1", "101", "5.5", "10abc", "1e3", "", "abc"]],
    ["pool_timeout", ["-1", "301", "2.5", "10s", "", "NaN"]],
    ["idle_in_transaction_session_timeout", ["-1", "86400001", "1.5", "30000ms", ""]],
  ] as const)("%s", (name, badValues) => {
    it.each(badValues)("rejects %j", (value) => {
      expect(() => parseDatabasePoolConfig(url(`${name}=${encodeURIComponent(value)}`))).toThrow(
        new RegExp(`^${name} must be`),
      );
    });
  });

  it("names the allowed range in the error message", () => {
    expect(() => parseDatabasePoolConfig(url("connection_limit=500"))).toThrow(
      "connection_limit must be a positive integer between 1 and 100",
    );
  });

  it("treats only true/1 as enabling pgbouncer", () => {
    expect(parseDatabasePoolConfig(url("pgbouncer=TRUE")).pgbouncer).toBe(true);
    expect(parseDatabasePoolConfig(url("pgbouncer=1")).pgbouncer).toBe(true);
    expect(parseDatabasePoolConfig(url("pgbouncer=yes")).pgbouncer).toBe(false);
  });

  it("rejects a malformed URL without echoing pool errors", () => {
    expect(() => parseDatabasePoolConfig("not a url")).toThrow(/^Invalid DATABASE_URL for pool configuration/);
  });
});
