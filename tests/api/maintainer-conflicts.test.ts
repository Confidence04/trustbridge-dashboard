import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    registrationConflict: {
      findMany: vi.fn(),
    },
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import * as route from "@/app/api/maintainer/conflicts/route";

const findMany = vi.mocked(prisma.registrationConflict.findMany);

const conflicts = [
  { id: "c-1", maintainerOrgId: "org-a", address: "GA..." },
  { id: "c-2", maintainerOrgId: "org-b", address: "GB..." },
];

// Mimics the DB: only rows matching the where clause come back.
function scopedFindMany() {
  findMany.mockImplementation((async (args?: { where?: { maintainerOrgId?: string } }) =>
    conflicts.filter(
      (c) => !args?.where?.maintainerOrgId || c.maintainerOrgId === args.where.maintainerOrgId
    )) as never);
}

function session(user: Record<string, unknown> | null) {
  vi.mocked(getServerSession).mockResolvedValue(user ? ({ user } as never) : null);
}

beforeEach(() => {
  vi.clearAllMocks();
  scopedFindMany();
});

describe("GET /api/maintainer/conflicts", () => {
  it("returns 401 without a session and never queries", async () => {
    session(null);
    const res = await route.GET();
    expect(res.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns 401 when the session has no user id", async () => {
    session({ isMaintainer: true, maintainerOrgId: "org-a" });
    expect((await route.GET()).status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns 403 for a contributor who is not a maintainer", async () => {
    session({ id: "u-1", isMaintainer: false, maintainerOrgId: "org-a" });
    const res = await route.GET();
    expect(res.status).toBe(403);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("lists only the caller org's conflicts", async () => {
    session({ id: "u-2", isMaintainer: true, maintainerOrgId: "org-a" });
    const res = await route.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.conflicts.map((c: { id: string }) => c.id)).toEqual(["c-1"]);
    expect(findMany.mock.calls[0][0]?.where).toEqual({ maintainerOrgId: "org-a" });
  });

  it("never shows another org's conflicts to a maintainer of a different org", async () => {
    session({ id: "u-3", isMaintainer: true, maintainerOrgId: "org-c" });
    const body = await (await route.GET()).json();
    expect(body.conflicts).toEqual([]);
  });

  it("scopes a maintainer without an org to the default org, not every org", async () => {
    session({ id: "u-4", isMaintainer: true });
    const body = await (await route.GET()).json();
    expect(findMany.mock.calls[0][0]?.where).toEqual({ maintainerOrgId: "default" });
    expect(body.conflicts).toEqual([]);
  });

  it("exposes no mutating handlers, so there is no CSRF surface", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(route).not.toHaveProperty(method);
    }
  });
});
