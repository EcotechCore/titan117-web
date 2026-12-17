// The portal's audit (guardrails §12b): every change is logged by the admin
// wrapper, every view by logView; append-only; kept 2 years (decisions §11).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "./_generated/api";
import { auditTarget } from "./lib/functions";
import { identity, setup } from "./test.setup";

type T = ReturnType<typeof setup>;
const T0 = Date.UTC(2026, 11, 17, 12);
const DAY = 24 * 60 * 60 * 1000;

async function staffMember(t: T, clerkId = "staff_1") {
  return t.run((ctx) => ctx.db.insert("users", { clerkId, role: "admin", staffSecondFactorAt: Date.now() }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("audit refusals (guardrails §2)", () => {
  it("only staff with a second factor log views and read the audit", async () => {
    const t = setup();
    await t.run((ctx) => ctx.db.insert("users", { clerkId: "user_1" }));
    await t.run((ctx) => ctx.db.insert("users", { clerkId: "staff_late", role: "admin" }));
    await expect(t.mutation(api.adminAudit.logView, { screen: "errors" })).rejects.toThrowError("UNAUTHENTICATED");
    await expect(
      t.withIdentity(identity("user_1")).mutation(api.adminAudit.logView, { screen: "errors" }),
    ).rejects.toThrowError("FORBIDDEN");
    await expect(t.withIdentity(identity("user_1")).query(api.adminAudit.recent, {})).rejects.toThrowError("FORBIDDEN");
    await expect(t.withIdentity(identity("staff_late")).query(api.adminAudit.recent, {})).rejects.toThrowError(
      "FORBIDDEN",
    );
    // A refused call leaves no row.
    expect(await t.run((ctx) => ctx.db.query("adminAudit").collect())).toEqual([]);
  });

  it("once the staff Clerk application is set up, admin functions accept only its sign-ins", async () => {
    const t = setup();
    await staffMember(t);
    vi.stubEnv("CLERK_STAFF_FRONTEND_API_URL", "https://staff.clerk.test");
    await expect(
      t.withIdentity(identity("staff_1", { issuer: "https://customers.clerk.test" })).query(api.adminAudit.recent, {}),
    ).rejects.toThrowError("FORBIDDEN");
    expect(
      await t.withIdentity(identity("staff_1", { issuer: "https://staff.clerk.test/" })).query(api.adminAudit.recent, {}),
    ).toEqual([]);
  });
});

describe("the audit", () => {
  it("logs views and changes with who, what and when", async () => {
    const t = setup();
    await staffMember(t);
    const staff = t.withIdentity(identity("staff_1"));
    await staff.mutation(api.adminAudit.logView, { screen: "error group", target: "groupId=abc" });
    vi.setSystemTime(T0 + 1000);
    const groupId = await t.run((ctx) =>
      ctx.db.insert("errorGroups", {
        signature: "s",
        feature: "f",
        title: "t",
        count: 1,
        firstSeen: T0,
        lastSeen: T0,
        versions: [],
        os: [],
        alert: "new",
        alertAt: T0,
      }),
    );
    await staff.mutation(api.errorReports.acknowledge, { groupId });
    const rows = await staff.query(api.adminAudit.recent, {});
    expect(rows.map((r) => [r.staff, r.action, r.target, r.at])).toEqual([
      ["staff_1", "errors.acknowledge", `groupId=${groupId}`, T0 + 1000],
      ["staff_1", "view", "screen=error group target=groupId=abc", T0],
    ]);
  });

  it("a change that fails leaves no row", async () => {
    const t = setup();
    await staffMember(t);
    const groupId = await t.run((ctx) =>
      ctx.db.insert("errorGroups", { signature: "s", feature: "f", title: "t", count: 1, firstSeen: T0, lastSeen: T0, versions: [], os: [] }),
    );
    await expect(
      t.withIdentity(identity("staff_1")).mutation(api.errorReports.markFixed, { groupId, fixedIn: "soon" }),
    ).rejects.toThrowError("FORBIDDEN");
    expect(await t.run((ctx) => ctx.db.query("adminAudit").collect())).toEqual([]);
  });

  it("keeps rows 2 years", async () => {
    const t = setup();
    await staffMember(t);
    await t.withIdentity(identity("staff_1")).mutation(api.adminAudit.logView, { screen: "audit" });
    vi.setSystemTime(T0 + 729 * DAY);
    await t.mutation(internal.adminAudit.prune, {});
    expect(await t.run((ctx) => ctx.db.query("adminAudit").collect())).toHaveLength(1);
    vi.setSystemTime(T0 + 731 * DAY);
    await t.mutation(internal.adminAudit.prune, {});
    expect(await t.run((ctx) => ctx.db.query("adminAudit").collect())).toHaveLength(0);
  });

  it("the target names ids and choices, cut short, never objects", () => {
    expect(auditTarget({ groupId: "g1", fixedIn: "1.4", note: { secret: "x" }, list: ["a"] })).toBe("groupId=g1 fixedIn=1.4");
    expect(auditTarget({ reason: "x".repeat(500) }).length).toBeLessThanOrEqual(300);
  });

  it("is append-only: no function changes a row, and only prune deletes", () => {
    const dir = join(__dirname);
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("_generated"),
    );
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      if (!src.includes('"adminAudit"')) continue;
      // Rows are only ever inserted (the wrapper) or deleted by age (adminAudit.prune).
      expect(src, f).not.toMatch(/db\.(patch|replace)\(/);
      if (f !== "adminAudit.ts") expect(src, f).not.toMatch(/db\.delete\(/);
    }
  });
});
