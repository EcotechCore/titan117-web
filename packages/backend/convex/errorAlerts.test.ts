// The portal's alerts (decided 17 Dec 2026): a new group, one back after its
// fix, or ten reports within an hour; a badge until staff acknowledge it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "./_generated/api";
import { alertFor, compareVersions, SPIKE_PER_HOUR } from "./errorReports";
import { identity, setup } from "./test.setup";

type T = ReturnType<typeof setup>;
const SECRET = "s".repeat(48);
const T0 = Date.UTC(2026, 11, 17, 12);
const MINUTE = 60 * 1000;

const LAPTOPS = 5;

async function seed(t: T) {
  for (let i = 1; i <= LAPTOPS; i++) {
    const userId = await t.run((ctx) => ctx.db.insert("users", { clerkId: `user_${i}` }));
    await t.run((ctx) => ctx.db.insert("devices", { userId, name: "laptop", tokenHash: `hash_user_${i}` }));
  }
  await t.run((ctx) => ctx.db.insert("users", { clerkId: "staff_1", role: "admin", staffSecondFactorAt: Date.now() }));
}

let sent = 0;

/** A report from the next of the laptops in turn (each user may send 20 a day). */
function send(t: T, extra: Record<string, unknown> = {}) {
  return t.mutation(api.errorReports.submitForDevice, {
    proxySecret: SECRET,
    tokenHash: `hash_user_${(sent++ % LAPTOPS) + 1}`,
    appVersion: "0.4.0",
    os: "win32",
    feature: "runtime",
    message: "The engine stopped",
    stack: "",
    logLines: [],
    note: "",
    ...extra,
  });
}

const staff = (t: T) => t.withIdentity(identity("staff_1"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("PROXY_SECRET", SECRET);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("error alert refusals (guardrails §2)", () => {
  it("only staff with a second factor see and acknowledge alerts", async () => {
    const t = setup();
    await seed(t);
    await send(t);
    const [group] = await t.run((ctx) => ctx.db.query("errorGroups").collect());
    await expect(t.query(api.errorReports.alerts, {})).rejects.toThrowError("UNAUTHENTICATED");
    await expect(t.withIdentity(identity("user_1")).query(api.errorReports.alerts, {})).rejects.toThrowError("FORBIDDEN");
    await expect(
      t.withIdentity(identity("user_1")).mutation(api.errorReports.acknowledge, { groupId: group._id }),
    ).rejects.toThrowError("FORBIDDEN");
    const stale = await t.run((ctx) => ctx.db.insert("users", { clerkId: "staff_2", role: "admin" }));
    expect(stale).toBeTruthy();
    await expect(t.withIdentity(identity("staff_2")).query(api.errorReports.alerts, {})).rejects.toThrowError("FORBIDDEN");
  });
});

describe("error alerts", () => {
  it("a new group is an alert until acknowledged", async () => {
    const t = setup();
    await seed(t);
    await send(t);
    const [alert] = await staff(t).query(api.errorReports.alerts, {});
    expect(alert).toMatchObject({ alert: "new", count: 1, title: "The engine stopped" });
    expect(alert.alertAt).toBeGreaterThanOrEqual(T0);
    // A second report of the same error isn't another alert.
    await send(t);
    await staff(t).mutation(api.errorReports.acknowledge, { groupId: alert._id });
    expect(await staff(t).query(api.errorReports.alerts, {})).toEqual([]);
    await send(t);
    expect(await staff(t).query(api.errorReports.alerts, {})).toEqual([]);
  });

  it("ten reports within an hour make a spike; fewer, or spread out, don't", async () => {
    const t = setup();
    await seed(t);
    await send(t);
    const [{ _id }] = await staff(t).query(api.errorReports.alerts, {});
    await staff(t).mutation(api.errorReports.acknowledge, { groupId: _id });
    // Spread over more than an hour: never ten in one window.
    for (let i = 0; i < 12; i++) {
      vi.setSystemTime(T0 + (i + 1) * 7 * MINUTE);
      await send(t);
    }
    expect(await staff(t).query(api.errorReports.alerts, {})).toEqual([]);
    vi.setSystemTime(T0 + 3 * 60 * MINUTE);
    for (let i = 0; i < SPIKE_PER_HOUR; i++) await send(t);
    expect((await staff(t).query(api.errorReports.alerts, {}))[0]).toMatchObject({ alert: "spike" });
  });

  it("a fixed group coming back from the fixed release is an alert; from an older version it isn't", async () => {
    const t = setup();
    await seed(t);
    await send(t);
    const [{ _id }] = await staff(t).query(api.errorReports.alerts, {});
    // Marking it fixed handles its alert.
    await staff(t).mutation(api.errorReports.markFixed, { groupId: _id, fixedIn: "0.5" });
    expect(await staff(t).query(api.errorReports.alerts, {})).toEqual([]);
    await send(t, { appVersion: "0.4.9" });
    expect(await staff(t).query(api.errorReports.alerts, {})).toEqual([]);
    await send(t, { appVersion: "0.10.0" });
    expect((await staff(t).query(api.errorReports.alerts, {}))[0]).toMatchObject({ alert: "back", fixedIn: "0.5" });
    // The groups list carries the alert too, never the signature.
    const [group] = await staff(t).query(api.errorReports.groups, {});
    expect(group).toMatchObject({ alert: "back" });
    expect(group).not.toHaveProperty("signature");
  });

  it("compares versions as numbers", () => {
    expect(compareVersions("0.10.0", "0.9.2")).toBe(1);
    expect(compareVersions("1.4", "1.4.0")).toBe(0);
    expect(compareVersions("1.3.9", "1.4")).toBe(-1);
    expect(alertFor({ isNew: false, appVersion: "1.0", hourCount: SPIKE_PER_HOUR + 1 })).toBeNull();
  });
});
