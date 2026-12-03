import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREDIT_MARKUP, creditsForCost } from "@titan117/shared";

import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addMonths } from "./lib/credits";
import { identity, setup } from "./test.setup";

type T = ReturnType<typeof setup>;
const SECRET = "s".repeat(48);
/** A call that may cost up to 10 credits at 0.01 a token: small enough to open four. */
const QUOTE = { fixedUsd: 0.01, outputUsd: 0.0001, maxOutput: 500, minOutput: 100, sureUsd: 0.01 };
const T0 = Date.UTC(2026, 10, 15, 12);

async function userWithPlan(t: T, clerkId = "user_1") {
  const userId = await t.run((ctx) => ctx.db.insert("users", { clerkId }));
  await t.mutation(internal.billing.applyEvent, {
    eventId: `evt_${clerkId}`,
    type: "customer.subscription.created",
    subscription: {
      subscriptionId: `sub_${clerkId}`,
      customerId: `cus_${clerkId}`,
      userId,
      status: "active",
      plan: "starter",
      interval: "month",
      periodStart: T0,
      periodEnd: addMonths(T0, 1),
      cancelAtPeriodEnd: false,
    },
    topup: null,
  });
  return userId;
}

const asAda = (t: T) => t.withIdentity(identity("user_1"));
const totalCredits = async (t: T) => (await asAda(t).query(api.billing.summary)).credits.total;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("PROXY_SECRET", SECRET);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("proxy.begin refusals (guardrails §2)", () => {
  it("needs our server's secret", async () => {
    const t = setup();
    await userWithPlan(t);
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: "", model: "m", quote: QUOTE })).rejects.toThrowError("FORBIDDEN");
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: "x".repeat(48), model: "m", quote: QUOTE })).rejects.toThrowError(
      "FORBIDDEN",
    );
  });

  it("refuses everything when the secret isn't set or is too short", async () => {
    const t = setup();
    await userWithPlan(t);
    vi.stubEnv("PROXY_SECRET", "");
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: "", model: "m", quote: QUOTE })).rejects.toThrowError("FORBIDDEN");
    vi.stubEnv("PROXY_SECRET", "short");
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: "short", model: "m", quote: QUOTE })).rejects.toThrowError("FORBIDDEN");
  });

  it("needs a signed-in user even with the secret", async () => {
    const t = setup();
    await expect(t.mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).rejects.toThrowError("UNAUTHENTICATED");
  });

  it("needs an active plan and credits", async () => {
    const t = setup();
    await t.run((ctx) => ctx.db.insert("users", { clerkId: "user_1" }));
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).rejects.toThrowError(
      "PAYMENT_REQUIRED",
    );

    const t2 = setup();
    const userId = await userWithPlan(t2);
    await t2.mutation(internal.credits.charge, { userId, credits: 700, ref: "all" });
    await expect(asAda(t2).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).rejects.toThrowError(
      "INSUFFICIENT_CREDITS",
    );
  });

  it("allows four calls at once, then waits; a lost call stops counting after 15 minutes", async () => {
    const t = setup();
    await userWithPlan(t);
    for (let i = 0; i < 4; i++) await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE });
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).rejects.toThrowError(
      "RATE_LIMITED",
    );
    vi.setSystemTime(T0 + 16 * 60 * 1000);
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).resolves.toBeTruthy();
  });

  it("one user's open calls don't block another's", async () => {
    const t = setup();
    await userWithPlan(t, "user_1");
    await userWithPlan(t, "user_2");
    for (let i = 0; i < 4; i++) await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE });
    await expect(
      t.withIdentity(identity("user_2")).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE }),
    ).resolves.toBeTruthy();
  });
});

describe("proxy.settle", () => {
  it("charges cost with our margin once, against the user who opened the call", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId } = await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "anthropic/claude", quote: QUOTE });
    expect(await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId, costUsd: 0.08 })).toMatchObject({
      credits: 12,
      duplicate: false,
    });
    expect(await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId, costUsd: 5 })).toMatchObject({
      credits: 12,
      duplicate: true,
    });
    expect(await totalCredits(t)).toBe(688);
    const call = await t.run((ctx) => ctx.db.get(callId));
    expect(call).toMatchObject({ model: "anthropic/claude", credits: 12 });
    expect(Object.keys(call!).sort()).toEqual([
      "_creationTime", "_id", "credits", "held", "heldFrom", "model", "settledAt", "startedAt", "sure", "userId",
    ]);
  });

  it("refuses without our server's secret, even for the user who opened it", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId } = await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE });
    await expect(asAda(t).mutation(api.proxy.settle, { proxySecret: "wrong", callId, costUsd: 0 })).rejects.toThrowError(
      "FORBIDDEN",
    );
    expect(await totalCredits(t)).toBe(700);
  });

  it("a settled call frees its slot", async () => {
    const t = setup();
    await userWithPlan(t);
    const ids: Id<"proxyCalls">[] = [];
    for (let i = 0; i < 4; i++) ids.push((await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).callId);
    await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId: ids[0]!, costUsd: 0 });
    await expect(asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote: QUOTE })).resolves.toBeTruthy();
  });
});

describe("video jobs (decisions §59.10)", () => {
  it("only the owner can follow a job, and it is attached and charged once", async () => {
    const t = setup();
    await userWithPlan(t);
    await userWithPlan(t, "user_2");
    const { callId } = await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "google/veo-3.1", quote: QUOTE });

    await expect(t.mutation(api.proxy.attachJob, { proxySecret: "wrong", callId, jobId: "job1" })).rejects.toThrowError(
      "FORBIDDEN",
    );
    await expect(
      t.mutation(api.proxy.attachJob, { proxySecret: SECRET, callId, jobId: "../other" }),
    ).rejects.toThrowError("NOT_FOUND");
    await t.mutation(api.proxy.attachJob, { proxySecret: SECRET, callId, jobId: "job1" });
    // A call carries one job only.
    await expect(t.mutation(api.proxy.attachJob, { proxySecret: SECRET, callId, jobId: "job2" })).rejects.toThrowError(
      "NOT_FOUND",
    );

    expect(await asAda(t).mutation(api.proxy.jobForUser, { proxySecret: SECRET, jobId: "job1" })).toEqual({
      callId,
      settled: false,
    });
    // Someone else's job doesn't exist for them.
    await expect(
      t.withIdentity(identity("user_2")).mutation(api.proxy.jobForUser, { proxySecret: SECRET, jobId: "job1" }),
    ).rejects.toThrowError("NOT_FOUND");
    await expect(asAda(t).mutation(api.proxy.jobForUser, { proxySecret: SECRET, jobId: "nope" })).rejects.toThrowError(
      "NOT_FOUND",
    );
    await expect(t.mutation(api.proxy.jobForUser, { proxySecret: SECRET, jobId: "job1" })).rejects.toThrowError(
      "UNAUTHENTICATED",
    );

    const before = await totalCredits(t);
    await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId, costUsd: 0.4 });
    expect(await asAda(t).mutation(api.proxy.jobForUser, { proxySecret: SECRET, jobId: "job1" })).toMatchObject({
      settled: true,
    });
    expect(before - (await totalCredits(t))).toBe(60);
  });
});

describe("video jobs charged by the webhook (decisions §59.13)", () => {
  it("charges the job's call once and ignores jobs that aren't ours", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId } = await asAda(t).mutation(api.proxy.begin, { proxySecret: SECRET, model: "google/veo-3.1", quote: QUOTE });
    await t.mutation(api.proxy.attachJob, { proxySecret: SECRET, callId, jobId: "job9" });
    await expect(t.mutation(api.proxy.settleJob, { proxySecret: "wrong", jobId: "job9", costUsd: 1 })).rejects.toThrowError(
      "FORBIDDEN",
    );
    expect(await t.mutation(api.proxy.settleJob, { proxySecret: SECRET, jobId: "other", costUsd: 1 })).toEqual({
      found: false,
    });
    const before = await totalCredits(t);
    expect(await t.mutation(api.proxy.settleJob, { proxySecret: SECRET, jobId: "job9", costUsd: 0.4 })).toMatchObject({
      found: true,
      credits: 60,
      duplicate: false,
    });
    // A retried delivery, or the desktop's poll afterwards, charges nothing more.
    expect(await t.mutation(api.proxy.settleJob, { proxySecret: SECRET, jobId: "job9", costUsd: 0.4 })).toMatchObject({
      duplicate: true,
    });
    await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId, costUsd: 0.4 });
    expect(before - (await totalCredits(t))).toBe(60);
  });
});

describe("nobody spends more than they bought (decisions §72)", () => {
  const begin = (t: T, quote: typeof QUOTE, clerkId = "user_1") =>
    t.withIdentity(identity(clerkId)).mutation(api.proxy.begin, { proxySecret: SECRET, model: "m", quote });
  const dear = { fixedUsd: 1, outputUsd: 0.001, maxOutput: 10_000, minOutput: 500, sureUsd: 1 };
  const leave = async (t: T, userId: Id<"users">, credits: number) =>
    await t.mutation(internal.credits.charge, { userId, credits: 700 - credits, ref: "rest" });

  it("one credit can't start a call that may cost more, and says what it needs", async () => {
    const t = setup();
    await leave(t, await userWithPlan(t), 1);
    await expect(begin(t, dear)).rejects.toMatchObject({
      data: { code: "INSUFFICIENT_CREDITS", needed: creditsForCost(1.5), available: 1 },
    });
  });

  it("shortens the answer to what the credits pay for", async () => {
    const t = setup();
    await leave(t, await userWithPlan(t), 300);
    const { maxOutput, held } = await begin(t, dear);
    expect(held).toBeLessThanOrEqual(300);
    expect(maxOutput).toBe(Math.floor((300 / 100 / CREDIT_MARKUP - 1) / 0.001));
  });

  it("calls running together can't use the same credits", async () => {
    const t = setup();
    await leave(t, await userWithPlan(t), 300);
    await begin(t, dear);
    await expect(begin(t, dear)).rejects.toThrowError("INSUFFICIENT_CREDITS");
    await t.mutation(api.proxy.settle, {
      proxySecret: SECRET,
      callId: (await t.run((ctx) => ctx.db.query("proxyCalls").first()))!._id,
      costUsd: 0.1,
    });
    await expect(begin(t, dear)).resolves.toBeTruthy();
  });

  it("a lost call keeps its credits set aside, however old", async () => {
    const t = setup();
    await leave(t, await userWithPlan(t), 300);
    await begin(t, dear);
    vi.setSystemTime(T0 + 60 * 60 * 1000);
    await expect(begin(t, dear)).rejects.toThrowError("INSUFFICIENT_CREDITS");
    // Nothing to look up: the part we know was sent is charged, the rest is free again.
    expect(await asAda(t).mutation(api.proxy.reclaim, { proxySecret: SECRET })).toEqual([]);
    expect(await totalCredits(t)).toBe(300 - creditsForCost(1));
  });

  it("a lost call with an id is handed back to be looked up, and given up after a day", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId } = await begin(t, dear);
    await t.mutation(api.proxy.attachGeneration, { proxySecret: SECRET, callId, generationId: "gen-1-a" });
    expect(await asAda(t).mutation(api.proxy.reclaim, { proxySecret: SECRET })).toEqual([]);
    vi.setSystemTime(T0 + 20 * 60 * 1000);
    expect(await asAda(t).mutation(api.proxy.reclaim, { proxySecret: SECRET })).toEqual([{ callId, generationId: "gen-1-a" }]);
    expect(await totalCredits(t)).toBe(700);
    vi.setSystemTime(T0 + 25 * 60 * 60 * 1000);
    expect(await asAda(t).mutation(api.proxy.reclaim, { proxySecret: SECRET })).toEqual([]);
    expect(await totalCredits(t)).toBe(700 - creditsForCost(1));
  });

  it("one user's calls aren't handed to another", async () => {
    const t = setup();
    await userWithPlan(t, "user_1");
    await userWithPlan(t, "user_2");
    const { callId } = await begin(t, dear);
    await t.mutation(api.proxy.attachGeneration, { proxySecret: SECRET, callId, generationId: "gen-1-a" });
    vi.setSystemTime(T0 + 20 * 60 * 1000);
    expect(await t.withIdentity(identity("user_2")).mutation(api.proxy.reclaim, { proxySecret: SECRET })).toEqual([]);
  });

  it("reclaim and attachGeneration need our server's secret", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId } = await begin(t, dear);
    await expect(asAda(t).mutation(api.proxy.reclaim, { proxySecret: "wrong" })).rejects.toThrowError("FORBIDDEN");
    await expect(
      t.mutation(api.proxy.reclaimForDevice, { proxySecret: "wrong", tokenHash: "0".repeat(64) }),
    ).rejects.toThrowError("FORBIDDEN");
    await expect(
      t.mutation(api.proxy.reclaimForDevice, { proxySecret: SECRET, tokenHash: "0".repeat(64) }),
    ).rejects.toThrowError("UNAUTHENTICATED");
    await expect(
      t.mutation(api.proxy.attachGeneration, { proxySecret: "wrong", callId, generationId: "gen-1" }),
    ).rejects.toThrowError("FORBIDDEN");
  });

  it("an unknown cost is charged what was set aside", async () => {
    const t = setup();
    await userWithPlan(t);
    const { callId, held } = await begin(t, QUOTE);
    await t.mutation(api.proxy.settle, { proxySecret: SECRET, callId, costUsd: "held" });
    expect(await totalCredits(t)).toBe(700 - held);
  });

  it("a nonsense quote is refused", async () => {
    const t = setup();
    await userWithPlan(t);
    for (const bad of [{ fixedUsd: -1 }, { outputUsd: Number.NaN }, { maxOutput: 1 }, { maxOutput: Infinity }])
      await expect(begin(t, { ...QUOTE, ...bad })).rejects.toThrowError("FORBIDDEN");
  });

  it("what a call costs beyond the balance is taken from the next credits", async () => {
    const t = setup();
    const userId = await userWithPlan(t);
    await t.mutation(internal.credits.charge, { userId, credits: 750, ref: "over" });
    expect(await totalCredits(t)).toBe(-50);
    await expect(begin(t, QUOTE)).rejects.toThrowError("INSUFFICIENT_CREDITS");
    await t.mutation(internal.billing.applyEvent, {
      eventId: "evt_top",
      type: "checkout.session.completed",
      subscription: null,
      topup: { sessionId: "cs_1", userId, customerId: null, credits: 1000 },
    });
    expect(await totalCredits(t)).toBe(950);
    const history = (await asAda(t).query(api.billing.summary)).history;
    expect(history).toContainEqual(expect.objectContaining({ amount: -50, reason: "overrun" }));
  });
});
