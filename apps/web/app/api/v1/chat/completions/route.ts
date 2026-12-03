/**
 * The credits proxy (decisions §12, architecture §5): an OpenAI-compatible
 * chat completions endpoint the desktop engine calls with the user's own
 * device token (or a web sign-in token). It works out what the call may cost
 * at most, sets that aside in Convex, shortens the answer to what the credits
 * pay for, forwards the call to OpenRouter with our one server-side key,
 * streams the answer back, and charges OpenRouter's cost with our margin when
 * the call ends, also when the caller hangs up (decisions §72).
 *
 * Prompts and answers pass through and are never stored or logged (§32).
 * OpenRouter facts used here (checked 15 Nov 2026): every response carries
 * `usage.cost` in USD, the last streamed chunk included; `GET
 * /api/v1/generation?id=` returns `data.total_cost` for a call cut short.
 */
import { after } from "next/server";

import {
  attachGeneration,
  bearer,
  config,
  error,
  lookupCost,
  notConfigured,
  OPENROUTER,
  OPENROUTER_HEADERS,
  openCall,
  passOn,
  quoted,
  readBody,
  settle as charge,
} from "../../_lib/credits";
import { chatModel, quoteChat } from "../../_lib/quote";

export const maxDuration = 300;
/** Stop the model a little before our own time is up, so the call can still be charged. */
const UPSTREAM_MS = 255_000;

export async function POST(request: Request) {
  const cfg = config();
  if (!cfg) return notConfigured();

  const token = bearer(request);
  if (!token) return error(401, "UNAUTHENTICATED", "Sign in to Titan117 to use credits.");

  const body = await readBody(request);
  if (body instanceof Response) return body;

  const quote = await quoted(async () => quoteChat(body, await chatModel(body.model as string)));
  if (quote instanceof Response) return quote;
  const opened = await openCall(cfg, token, body.model as string, quote.quote);
  if (opened instanceof Response) return opened;
  const { callId, maxOutput, left } = opened;

  let settled: Promise<unknown> | null = null;
  const settle = (costUsd: number | "held") => (settled ??= charge(cfg, callId, costUsd));
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  // Keep the function alive until the call is charged, even after the client has gone.
  after(() => done);

  // Not the caller's signal: hanging up before the answer begins must not hide what the call cost.
  const stop = AbortSignal.timeout(UPSTREAM_MS);
  let upstream: Response;
  try {
    upstream = await fetch(`${OPENROUTER}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.openrouterKey}`,
        "Content-Type": "application/json",
        ...OPENROUTER_HEADERS,
      },
      body: JSON.stringify(quote.send(maxOutput)),
      signal: stop,
    });
  } catch {
    // Timed out: it ran, and without an id its cost can't be found. Never reached: nothing to pay.
    await settle(stop.aborted ? "held" : 0);
    finished();
    return error(502, "UPSTREAM", "Couldn't reach the model provider. Please try again.");
  }

  // OpenRouter refused the call (bad model, provider down): nothing was charged by them, nothing by us.
  if (!upstream.ok || !upstream.body) {
    await settle(0);
    finished();
    return await passOn(upstream);
  }

  const headerId = upstream.headers.get("x-generation-id");
  if (!(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    let json: { id?: string; usage?: { cost?: number } };
    try {
      json = (await upstream.json()) as typeof json;
    } catch {
      await settle((await lookupCost(headerId, cfg.openrouterKey)) ?? "held");
      finished();
      return error(502, "UPSTREAM", "The model provider's answer broke off. Please try again.");
    }
    await settle(json.usage?.cost ?? (await lookupCost(json.id ?? headerId, cfg.openrouterKey)) ?? "held");
    finished();
    return Response.json(json, { headers: { "X-Titan117-Credits-Left": String(left) } });
  }

  // Streaming: pass every byte through, reading the generation id and the cost on the way.
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let generationId: string | null = headerId;
  let cost: number | null = null;
  // The provider said it failed, before giving the call an id: nothing ran.
  let failed = false;
  let attached: Promise<void> = attachGeneration(cfg, callId, headerId);

  const scan = (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const event = JSON.parse(data) as { id?: string; usage?: { cost?: number }; error?: unknown };
        if (event.error) failed = true;
        if (event.id && !generationId) {
          generationId = event.id;
          attached = attachGeneration(cfg, callId, event.id);
        }
        if (typeof event.usage?.cost === "number") cost = event.usage.cost;
      } catch {
        // Not JSON (a keep-alive comment); passed through as it is.
      }
    }
  };

  let ended = false;
  const finish = async () => {
    if (ended) return;
    ended = true;
    try {
      await attached;
      const known = cost ?? (await lookupCost(generationId, cfg.openrouterKey));
      // With an id the cost is looked up again later (`reclaim`), the credits staying set aside until then.
      if (known !== null) await settle(known);
      else if (!generationId) await settle(failed ? 0 : "held");
    } finally {
      finished();
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          controller.close();
          await finish();
          return;
        }
        scan(value);
        controller.enqueue(value);
      } catch {
        controller.error(new Error("upstream stream failed"));
        await finish();
      }
    },
    async cancel() {
      // The client went away: stop the model, then charge what it had done.
      await reader.cancel().catch(() => {});
      await finish();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Titan117-Credits-Left": String(left),
    },
  });
}
