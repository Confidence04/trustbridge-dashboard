import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  assertSameOrigin,
  assertCsrf,
  assertSignedCsrf,
  issueCsrfToken,
  validateCsrfToken,
  CSRF_INVALID_TOKEN_ERROR,
  CSRF_INVALID_ORIGIN_ERROR,
} from "@/lib/csrf";

function makeRequest(
  method: string,
  headers: Record<string, string> = {},
  cookies: Record<string, string> = {}
): NextRequest {
  const url = "https://app.example.com/api/test";
  const req = new NextRequest(url, { method, headers });
  for (const [name, value] of Object.entries(cookies)) {
    req.cookies.set(name, value);
  }
  return req;
}

describe("assertSameOrigin", () => {
  it("allows safe methods", () => {
    const req = makeRequest("GET", { origin: "https://evil.example.com" });
    expect(assertSameOrigin(req)).toBeNull();
  });

  it("rejects a mismatched origin", async () => {
    const req = makeRequest("POST", { origin: "https://evil.example.com" });
    const res = assertSameOrigin(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    const body = await res!.json();
    expect(body.error).toBe(CSRF_INVALID_ORIGIN_ERROR);
  });
});

describe("assertCsrf (double-submit)", () => {
  it("allows matching header and cookie tokens", () => {
    const req = makeRequest(
      "POST",
      { origin: "https://app.example.com", "x-csrf-token": "abc123" },
      { csrf_token: "abc123" }
    );
    expect(assertCsrf(req)).toBeNull();
  });

  it("rejects a missing cookie", async () => {
    const req = makeRequest("POST", {
      origin: "https://app.example.com",
      "x-csrf-token": "abc123",
    });
    const res = assertCsrf(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });

  it("rejects a missing header", async () => {
    const req = makeRequest(
      "POST",
      { origin: "https://app.example.com" },
      { csrf_token: "abc123" }
    );
    const res = assertCsrf(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });
});

describe("issueCsrfToken / validateCsrfToken", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates a freshly issued token for the same user", () => {
    const token = issueCsrfToken("user-1");
    expect(validateCsrfToken("user-1", token)).toBe(true);
  });

  it("rejects a token with a flipped signature byte", () => {
    const token = issueCsrfToken("user-1");
    const [ts, salt, hmac] = token.split(".");
    const flipped =
      hmac.slice(0, -1) + (hmac.endsWith("0") ? "1" : "0");
    expect(validateCsrfToken("user-1", `${ts}.${salt}.${flipped}`)).toBe(false);
  });

  it("rejects a token issued for another session/user", () => {
    const token = issueCsrfToken("user-1");
    expect(validateCsrfToken("user-2", token)).toBe(false);
  });

  it("rejects an expired token", () => {
    const token = issueCsrfToken("user-1");
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    expect(validateCsrfToken("user-1", token)).toBe(false);
  });

  it("rejects malformed tokens", () => {
    expect(validateCsrfToken("user-1", "not-a-token")).toBe(false);
    expect(validateCsrfToken("user-1", "")).toBe(false);
  });
});

describe("assertSignedCsrf", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows a valid signed token", () => {
    const token = issueCsrfToken("user-1");
    const req = makeRequest("POST", {
      origin: "https://app.example.com",
      "x-csrf-token": token,
    });
    expect(assertSignedCsrf(req, "user-1")).toBeNull();
  });

  it("rejects a missing header", async () => {
    const req = makeRequest("POST", { origin: "https://app.example.com" });
    const res = assertSignedCsrf(req, "user-1");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });

  it("rejects a tampered signature", async () => {
    const token = issueCsrfToken("user-1");
    const [ts, salt, hmac] = token.split(".");
    const flipped =
      hmac.slice(0, -1) + (hmac.endsWith("0") ? "1" : "0");
    const req = makeRequest("POST", {
      origin: "https://app.example.com",
      "x-csrf-token": `${ts}.${salt}.${flipped}`,
    });
    const res = assertSignedCsrf(req, "user-1");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });

  it("rejects a token from another session", async () => {
    const token = issueCsrfToken("user-1");
    const req = makeRequest("POST", {
      origin: "https://app.example.com",
      "x-csrf-token": token,
    });
    const res = assertSignedCsrf(req, "user-2");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });

  it("rejects an expired token", async () => {
    const token = issueCsrfToken("user-1");
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    const req = makeRequest("POST", {
      origin: "https://app.example.com",
      "x-csrf-token": token,
    });
    const res = assertSignedCsrf(req, "user-1");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect((await res!.json()).error).toBe(CSRF_INVALID_TOKEN_ERROR);
  });
});
