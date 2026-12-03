/**
 * The credits proxy's two calls into Convex (decisions §12, architecture §5):
 * `begin` before a cloud call, `settle` after it with OpenRouter's cost.
 * The proxy itself is the routes in apps/web/app/api/v1 (chat completions,
 * images, and video jobs, decisions §59.10).
 * `begin` sets the call's worst case aside from the payer's credits, so calls
 * running together can't spend the same credits (decisions §72).
 * Nothing here sees the prompt or the answer (decisions §32).
 */
import { CREDIT_MARKUP, creditsForCost } from "@titan117/shared";
import { ConvexError, v, type Infer } from "convex/values";

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { deviceByTokenHash } from "./devices";
import { balance, heldCredits, spend } from "./lib/credits";
import { planOf } from "./lib/teams";
import { fail, proxyMutation, proxyServerMutation } from "./lib/functions";

/** Calls one user may run at once; more wait (RATE_LIMITED). */
export const MAX_OPEN_CALLS = 4;
/** An open call older than this was lost (the proxy died); it no longer counts as open. */
const STALE_MS = 15 * 60 * 1000;
/** A lost call whose cost still can't be found after this is charged its sure part. */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const MAX_LOST = 3;

/**
 * What a call may cost at most, in OpenRouter's dollars, worked out by the
 * proxy from OpenRouter's price list: `fixedUsd` plus `outputUsd` for each
 * output token. `minOutput`: fewer tokens than this aren't worth starting.
 */
export const quoteValidator = v.object({
  fixedUsd: v.number(),
  outputUsd: v.number(),
  maxOutput: v.number(),
  minOutput: v.number(),
  // Charged if the real cost can never be found.
  sureUsd: v.number(),
});
type Quote = Infer<typeof quoteValidator>;

const sane = (n: number) => Number.isFinite(n) && n >= 0;

/** The most output tokens these credits pay for, or null when even the smallest useful answer doesn't fit. */
export function fitOutput(quote: Quote, credits: number) {
  const costAt = (tokens: number) => creditsForCost(quote.fixedUsd + tokens * quote.outputUsd);
  if (costAt(quote.minOutput) > credits) return null;
  if (costAt(quote.maxOutput) <= credits) return { maxOutput: quote.maxOutput, held: costAt(quote.maxOutput) };
  let tokens = Math.floor((credits / (100 * CREDIT_MARKUP) - quote.fixedUsd) / quote.outputUsd);
  tokens = Math.max(quote.minOutput, Math.min(quote.maxOutput, tokens));
  while (tokens > quote.minOutput && costAt(tokens) > credits) tokens--;
  return { maxOutput: tokens, held: costAt(tokens) };
}

async function openCall(ctx: MutationCtx, userId: Id<"users">, model: string, quote: Quote) {
  if (!Object.values(quote).every(sane) || quote.minOutput > quote.maxOutput) fail("FORBIDDEN");
  const now = Date.now();
  // A team member covered by the team's plan spends the team's pool (decisions §68.6).
  const payerId = (await planOf(ctx, userId, now))?.payerId ?? userId;
  const credits = await balance(ctx, payerId, now);
  if (!credits.active) fail("PAYMENT_REQUIRED");
  const open = await ctx.db
    .query("proxyCalls")
    .withIndex("by_user_open", (q) => q.eq("userId", userId).eq("settledAt", undefined))
    .collect();
  if (open.filter((c) => now - c.startedAt < STALE_MS).length >= MAX_OPEN_CALLS) fail("RATE_LIMITED");

  const available = (await balance(ctx, payerId, now)).total - (await heldCredits(ctx, payerId));
  const fit = available > 0 ? fitOutput(quote, available) : null;
  if (!fit) {
    const needed = creditsForCost(quote.fixedUsd + quote.minOutput * quote.outputUsd);
    // The numbers are for the caller's own message: how much it needs and what is free to spend.
    throw new ConvexError({ code: "INSUFFICIENT_CREDITS", needed: Math.max(1, needed), available: Math.max(0, available) });
  }

  const callId = await ctx.db.insert("proxyCalls", {
    userId,
    ...(payerId !== userId ? { payerId } : {}),
    model: model.slice(0, 120),
    startedAt: now,
    heldFrom: payerId,
    held: fit.held,
    sure: Math.min(fit.held, creditsForCost(quote.sureUsd)),
  });
  return { callId, credits: available, held: fit.held, maxOutput: fit.maxOutput };
}

/** Before a cloud call from the web (a Clerk token): an active plan, credits left, not too many at once. */
export const begin = proxyMutation({
  args: { model: v.string(), quote: quoteValidator },
  handler: async (ctx, { model, quote }) => await openCall(ctx, ctx.user._id, model, quote),
});

/**
 * Before a cloud call from the desktop app, which signs its calls with its
 * device token. The proxy sends the token's SHA-256, never the token.
 */
export const beginForDevice = proxyServerMutation({
  args: { tokenHash: v.string(), model: v.string(), quote: quoteValidator },
  handler: async (ctx, { tokenHash, model, quote }) => {
    const device = await deviceByTokenHash(ctx, tokenHash);
    if (!device) fail("UNAUTHENTICATED");
    return await openCall(ctx, device.userId, model, quote);
  },
});

/**
 * Calls the proxy lost track of, whose credits are still set aside. Those with
 * an id at OpenRouter are returned, for the proxy to look their cost up; the
 * others (and any too old) are charged their sure part.
 */
async function reclaimFor(ctx: MutationCtx, userId: Id<"users">) {
  const now = Date.now();
  const payerId = (await planOf(ctx, userId, now))?.payerId ?? userId;
  const open = await ctx.db
    .query("proxyCalls")
    .withIndex("by_held_open", (q) => q.eq("heldFrom", payerId).eq("settledAt", undefined))
    .collect();
  const lost: { callId: Id<"proxyCalls">; generationId?: string; jobId?: string }[] = [];
  for (const c of open) {
    const age = now - c.startedAt;
    if (age < STALE_MS) continue;
    if ((!c.generationId && !c.jobId) || age > GIVE_UP_MS) await chargeCredits(ctx, c, c.sure ?? 0);
    else if (lost.length < MAX_LOST)
      lost.push({ callId: c._id, ...(c.jobId ? { jobId: c.jobId } : { generationId: c.generationId }) });
  }
  return lost;
}

export const reclaim = proxyMutation({
  args: {},
  handler: async (ctx) => await reclaimFor(ctx, ctx.user._id),
});

export const reclaimForDevice = proxyServerMutation({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    const device = await deviceByTokenHash(ctx, tokenHash);
    if (!device) fail("UNAUTHENTICATED");
    return await reclaimFor(ctx, device.userId);
  },
});

async function charge(ctx: MutationCtx, call: Doc<"proxyCalls">, costUsd: number) {
  return await chargeCredits(ctx, call, creditsForCost(costUsd));
}

async function chargeCredits(ctx: MutationCtx, call: Doc<"proxyCalls">, credits: number) {
  if (call.settledAt !== undefined) return { credits: call.credits ?? 0, duplicate: true };
  const now = Date.now();
  const result = await spend(ctx, call.payerId ?? call.userId, credits, `proxy:${call._id}`, now, call.payerId ? call.userId : undefined);
  await ctx.db.patch(call._id, { settledAt: now, credits });
  return { credits, shortfall: result.shortfall, duplicate: false };
}

/**
 * After the call: charge OpenRouter's cost with our margin (CREDIT_MARKUP), once.
 * "held": the call ran and its cost will never be known; charge what was set aside.
 */
export const settle = proxyServerMutation({
  args: { callId: v.id("proxyCalls"), costUsd: v.union(v.number(), v.literal("held")) },
  handler: async (ctx, { callId, costUsd }) => {
    const call = await ctx.db.get(callId);
    if (!call) fail("NOT_FOUND");
    if (costUsd === "held") return await chargeCredits(ctx, call, call.held ?? 0);
    if (!Number.isFinite(costUsd)) fail("FORBIDDEN");
    return await charge(ctx, call, costUsd);
  },
});

const GENERATION_ID = /^gen-[0-9A-Za-z-]{1,124}$/;

/** OpenRouter's id for a running call, kept so its cost can be found even if the proxy is cut off. */
export const attachGeneration = proxyServerMutation({
  args: { callId: v.id("proxyCalls"), generationId: v.string() },
  handler: async (ctx, { callId, generationId }) => {
    const call = await ctx.db.get(callId);
    if (!call || !GENERATION_ID.test(generationId)) fail("NOT_FOUND");
    if (call.settledAt === undefined) await ctx.db.patch(callId, { generationId });
  },
});

const JOB_ID = /^[0-9A-Za-z_-]{1,128}$/;

/** A video job was accepted: remember its id on the call, so only its owner can poll it and it is charged once. */
export const attachJob = proxyServerMutation({
  args: { callId: v.id("proxyCalls"), jobId: v.string() },
  handler: async (ctx, { callId, jobId }) => {
    if (!JOB_ID.test(jobId)) fail("NOT_FOUND");
    const call = await ctx.db.get(callId);
    if (!call || call.settledAt !== undefined || call.jobId !== undefined) fail("NOT_FOUND");
    await ctx.db.patch(callId, { jobId });
  },
});

async function jobOf(ctx: MutationCtx, userId: Id<"users">, jobId: string) {
  if (!JOB_ID.test(jobId)) fail("NOT_FOUND");
  const call = await ctx.db
    .query("proxyCalls")
    .withIndex("by_job", (q) => q.eq("jobId", jobId))
    .unique();
  // Someone else's job doesn't exist, as far as this user can tell.
  if (!call || call.userId !== userId) fail("NOT_FOUND");
  return { callId: call._id, settled: call.settledAt !== undefined };
}

/** Before polling or downloading a video job from the desktop app: it must be this device's user's job. */
export const jobForDevice = proxyServerMutation({
  args: { tokenHash: v.string(), jobId: v.string() },
  handler: async (ctx, { tokenHash, jobId }) => {
    const device = await deviceByTokenHash(ctx, tokenHash);
    if (!device) fail("UNAUTHENTICATED");
    return await jobOf(ctx, device.userId, jobId);
  },
});

/** The same from the web (a Clerk token). */
export const jobForUser = proxyMutation({
  args: { jobId: v.string() },
  handler: async (ctx, { jobId }) => await jobOf(ctx, ctx.user._id, jobId),
});

/**
 * OpenRouter's signed webhook said a video job ended (decisions §59.13): charge
 * its call once, whoever polled it or not. A job that isn't ours is ignored.
 */
export const settleJob = proxyServerMutation({
  args: { jobId: v.string(), costUsd: v.union(v.number(), v.literal("held")) },
  handler: async (ctx, { jobId, costUsd }) => {
    if (!JOB_ID.test(jobId)) return { found: false };
    const call = await ctx.db
      .query("proxyCalls")
      .withIndex("by_job", (q) => q.eq("jobId", jobId))
      .unique();
    if (!call) return { found: false };
    if (costUsd === "held") return { found: true, ...(await chargeCredits(ctx, call, call.held ?? 0)) };
    if (!Number.isFinite(costUsd)) fail("FORBIDDEN");
    return { found: true, ...(await charge(ctx, call, costUsd)) };
  },
});
