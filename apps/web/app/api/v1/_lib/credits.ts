/**
 * What every credits-proxy route shares (decisions §12, §59.10): our
 * settings, OpenAI-shaped errors, opening a call in Convex for the desktop's
 * device token or a web sign-in, charging it once, and finding OpenRouter's
 * cost when a response didn't carry it.
 *
 * Prompts, images and videos pass through and are never stored or logged (§32).
 */
import { api } from "@titan117/backend/api";
import type { Id } from "@titan117/backend/dataModel";
import { isErrorCode } from "@titan117/shared";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { createHash } from "node:crypto";

import { OPENROUTER } from "./openrouter";
import { QuoteError, type Quote } from "./quote";

export { OPENROUTER };
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export const OPENROUTER_HEADERS = {
  "HTTP-Referer": "https://titan117.com",
  "X-Title": "Titan117",
};

const STATUS: Record<string, number> = {
  UNAUTHENTICATED: 401,
  PAYMENT_REQUIRED: 402,
  INSUFFICIENT_CREDITS: 402,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
};

export interface ProxyConfig {
  convexUrl: string;
  proxySecret: string;
  openrouterKey: string;
}

export function error(status: number, code: string, message: string) {
  // OpenAI's error shape, so existing clients show it.
  return Response.json({ error: { code, message } }, { status });
}

export function config(): ProxyConfig | null {
  const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
  const proxySecret = process.env.PROXY_SECRET;
  const openrouterKey = process.env.OPENROUTER_API_KEY;
  return convexUrl && proxySecret && openrouterKey ? { convexUrl, proxySecret, openrouterKey } : null;
}

export function notConfigured() {
  console.error("credits proxy: NEXT_PUBLIC_CONVEX_URL, PROXY_SECRET or OPENROUTER_API_KEY is not set");
  return error(503, "NOT_CONFIGURED", "Cloud models through credits aren't available right now.");
}

export function bearer(request: Request): string | null {
  return request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? null;
}

/** A Convex refusal as an HTTP answer; null when it wasn't one we know. */
function refusal(e: unknown): Response | null {
  const data: unknown = e instanceof ConvexError ? e.data : null;
  // Not enough credits carries the numbers for the user's message (decisions §72).
  if (data && typeof data === "object" && (data as { code?: unknown }).code === "INSUFFICIENT_CREDITS") {
    const { needed, available } = data as { needed: number; available: number };
    return Response.json(
      {
        error: {
          code: "INSUFFICIENT_CREDITS",
          message: `This step needs up to ${needed} credits and you have ${available} free.`,
          needed,
          available,
        },
      },
      { status: 402 },
    );
  }
  const code = isErrorCode(data) ? data : null;
  if (code && STATUS[code]) return error(STATUS[code], code, code);
  // A token Convex can't verify arrives as a plain error.
  if (/auth|token|jwt/i.test(String(e))) return error(401, "UNAUTHENTICATED", "Sign in to Titan117 to use credits.");
  return null;
}

/**
 * Run a Convex mutation as the caller: the desktop app signs with its device
 * token (we send only its SHA-256); the web signs with the user's Clerk token.
 * Our server's secret goes either way.
 */
async function asCaller<T>(
  cfg: ProxyConfig,
  token: string,
  device: (client: ConvexHttpClient, tokenHash: string) => Promise<T>,
  user: (client: ConvexHttpClient) => Promise<T>,
): Promise<T> {
  const client = new ConvexHttpClient(cfg.convexUrl);
  if (token.startsWith("t117d_")) return device(client, createHash("sha256").update(token).digest("hex"));
  client.setAuth(token);
  return user(client);
}

/** The quote for a request, or a refusal: a model without a known price never starts. */
export async function quoted<T>(make: () => Promise<T>): Promise<T | Response> {
  try {
    return await make();
  } catch (e) {
    if (e instanceof QuoteError) return error(400, "NO_PRICE", e.message);
    console.error("credits proxy: the price list couldn't be read");
    return error(503, "UPSTREAM", "Couldn't read the model's price. Please try again.");
  }
}

export interface OpenedCall {
  callId: Id<"proxyCalls">;
  /** The most output tokens the caller's credits pay for. */
  maxOutput: number;
  /** Credits still free to spend after this call's worst case. */
  left: number;
}

/** Open a call before it goes to OpenRouter: an active plan, its worst case set aside, not too many at once. */
export async function openCall(cfg: ProxyConfig, token: string, model: string, quote: Quote): Promise<OpenedCall | Response> {
  const begin = async () => {
    const r = await asCaller(
      cfg,
      token,
      (c, tokenHash) => c.mutation(api.proxy.beginForDevice, { proxySecret: cfg.proxySecret, tokenHash, model, quote }),
      (c) => c.mutation(api.proxy.begin, { proxySecret: cfg.proxySecret, model, quote }),
    );
    return { callId: r.callId, maxOutput: r.maxOutput, left: Math.max(0, r.credits - r.held) };
  };
  try {
    try {
      return await begin();
    } catch (e) {
      // Credits may be set aside for calls we lost track of: settle those, then try once more.
      if (refusal(e)?.status !== 402 || (await reclaim(cfg, token)) === 0) throw e;
      return await begin();
    }
  } catch (e) {
    const answer = refusal(e);
    if (answer) return answer;
    console.error("credits proxy: begin failed");
    return error(502, "UPSTREAM", "Couldn't start the call. Please try again.");
  }
}

/** A video job of this caller's, or a refusal. Someone else's job is "not found". */
export async function ownJob(
  cfg: ProxyConfig,
  token: string,
  jobId: string,
): Promise<{ callId: Id<"proxyCalls">; settled: boolean } | Response> {
  try {
    return await asCaller(
      cfg,
      token,
      (c, tokenHash) => c.mutation(api.proxy.jobForDevice, { proxySecret: cfg.proxySecret, tokenHash, jobId }),
      (c) => c.mutation(api.proxy.jobForUser, { proxySecret: cfg.proxySecret, jobId }),
    );
  } catch (e) {
    const answer = refusal(e);
    if (answer) return answer;
    console.error("credits proxy: job lookup failed");
    return error(502, "UPSTREAM", "Couldn't check the job. Please try again.");
  }
}

/** Try a few times: a charge that fails once must not be lost. */
async function retrying<T>(what: () => Promise<T>): Promise<T> {
  for (const wait of [300, 1500, 5000]) {
    try {
      return await what();
    } catch (e) {
      if (e instanceof ConvexError) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return await what();
}

/**
 * Charge a call once: OpenRouter's cost with our margin, or "held" when it ran
 * and its cost will never be known. If Convex can't be reached the credits stay
 * set aside and the call is settled later (`reclaim`).
 */
export async function settle(cfg: ProxyConfig, callId: Id<"proxyCalls">, costUsd: number | "held"): Promise<void> {
  const client = new ConvexHttpClient(cfg.convexUrl);
  await retrying(() => client.mutation(api.proxy.settle, { proxySecret: cfg.proxySecret, callId, costUsd })).catch(() => {
    // Logged without details: the call id is enough to find it.
    console.error(`credits proxy: settle failed for ${callId}`);
  });
}

/** Keep OpenRouter's id on the call, so its cost can be found even if we are cut off. */
export async function attachGeneration(cfg: ProxyConfig, callId: Id<"proxyCalls">, generationId: string | null): Promise<void> {
  if (!generationId) return;
  const client = new ConvexHttpClient(cfg.convexUrl);
  await retrying(() =>
    client.mutation(api.proxy.attachGeneration, { proxySecret: cfg.proxySecret, callId, generationId }),
  ).catch(() => console.error(`credits proxy: attaching an id failed for ${callId}`));
}

const VIDEO_ENDED = new Set(["completed", "failed", "cancelled", "expired"]);

/** What an ended video job is charged; null while it runs. */
export function videoCost(status: string, cost: unknown): number | "held" | null {
  if (!VIDEO_ENDED.has(status)) return null;
  if (typeof cost === "number" && Number.isFinite(cost)) return cost;
  return status === "completed" ? "held" : 0;
}

/** Settle this caller's calls that were never charged (decisions §72); how many may have freed credits. */
export async function reclaim(cfg: ProxyConfig, token: string): Promise<number> {
  try {
    const lost = await asCaller(
      cfg,
      token,
      (c, tokenHash) => c.mutation(api.proxy.reclaimForDevice, { proxySecret: cfg.proxySecret, tokenHash }),
      (c) => c.mutation(api.proxy.reclaim, { proxySecret: cfg.proxySecret }),
    );
    const key = { headers: { Authorization: `Bearer ${cfg.openrouterKey}` }, signal: AbortSignal.timeout(10_000) };
    for (const call of lost) {
      if (call.jobId) {
        const res = await fetch(`${OPENROUTER}/videos/${encodeURIComponent(call.jobId)}`, key);
        if (!res.ok) continue;
        const job = (await res.json()) as { status?: string; usage?: { cost?: number } };
        const cost = videoCost(job.status ?? "pending", job.usage?.cost);
        if (cost !== null) await settle(cfg, call.callId, cost);
      } else if (call.generationId) {
        const cost = await costOf(call.generationId, cfg.openrouterKey);
        if (cost !== null) await settle(cfg, call.callId, cost);
      }
    }
    return 1;
  } catch {
    return 0;
  }
}

/** OpenRouter's refusal as the caller may see it. Our own account's trouble is never "no credits". */
export async function passOn(upstream: Response): Promise<Response> {
  if (upstream.status === 401 || upstream.status === 402 || upstream.status === 403) {
    console.error(`credits proxy: OpenRouter answered ${upstream.status} to our own key`);
    return error(503, "UPSTREAM", "Cloud models aren't available right now. Your credits weren't used.");
  }
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

export async function attachJob(cfg: ProxyConfig, callId: Id<"proxyCalls">, jobId: string): Promise<boolean> {
  try {
    await new ConvexHttpClient(cfg.convexUrl).mutation(api.proxy.attachJob, {
      proxySecret: cfg.proxySecret,
      callId,
      jobId,
    });
    return true;
  } catch {
    console.error(`credits proxy: attaching a job failed for ${callId}`);
    return false;
  }
}

/**
 * OpenRouter's recorded cost for a generation. A cancelled call's record
 * appeared after 8–15 seconds when tested (15 Nov 2026), so this tries for
 * about half a minute.
 */
export async function lookupCost(id: string | null, key: string): Promise<number | null> {
  if (!id || !/^gen-[0-9A-Za-z-]{1,124}$/.test(id)) return null;
  for (const wait of [1000, 2000, 3000, 5000, 8000, 12000]) {
    await new Promise((r) => setTimeout(r, wait));
    const cost = await costOf(id, key).catch(() => null);
    if (cost !== null) return cost;
  }
  return null;
}

async function costOf(id: string, key: string): Promise<number | null> {
  const res = await fetch(`${OPENROUTER}/generation?id=${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const cost = ((await res.json()) as { data?: { total_cost?: number } }).data?.total_cost;
  return typeof cost === "number" ? cost : null;
}

/** The request's JSON body, size-checked, with a model; or a refusal. */
export async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return error(413, "TOO_LARGE", "The request is too large.");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return error(400, "BAD_REQUEST", "The request isn't valid JSON.");
  }
  if (typeof body.model !== "string" || !body.model) return error(400, "BAD_REQUEST", "No model given.");
  return body;
}
