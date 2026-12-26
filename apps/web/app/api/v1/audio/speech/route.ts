/**
 * A natural voice through credits (decisions §112.3): OpenRouter's speech
 * endpoint (`POST /api/v1/audio/speech`, checked 26 Dec 2026). The answer
 * carries no cost; OpenRouter records it under `X-Generation-Id` some seconds
 * later (about 30 when tried), so the sound goes back at once and the call is
 * charged afterwards at that cost with our margin. A cost that never appears
 * is charged at the price set aside. A refused request isn't billed by
 * OpenRouter, and neither by us. The words and the sound pass through and are
 * never stored or logged (§32).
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
  settle,
} from "../../_lib/credits";
import { quoteSpeech } from "../../_lib/quote";

export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const cfg = config();
  if (!cfg) return notConfigured();
  const token = bearer(request);
  if (!token) return error(401, "UNAUTHENTICATED", "Sign in to Titan117 to use credits.");
  const body = await readBody(request);
  if (body instanceof Response) return body;

  const quote = await quoted(async () => quoteSpeech(body));
  if (quote instanceof Response) return quote;
  const opened = await openCall(cfg, token, body.model as string, quote.quote);
  if (opened instanceof Response) return opened;
  const { callId } = opened;

  // Not the caller's signal: hanging up must not hide what the voice cost.
  const stop = AbortSignal.timeout(120_000);
  let upstream: Response;
  try {
    upstream = await fetch(`${OPENROUTER}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.openrouterKey}`, "Content-Type": "application/json", ...OPENROUTER_HEADERS },
      body: JSON.stringify(quote.send()),
      signal: stop,
    });
  } catch {
    await settle(cfg, callId, stop.aborted ? "held" : 0);
    return error(502, "UPSTREAM", "Couldn't reach the voice provider. Please try again.");
  }
  if (!upstream.ok) {
    await settle(cfg, callId, 0);
    return await passOn(upstream);
  }
  const generationId = upstream.headers.get("x-generation-id");
  let sound: ArrayBuffer;
  try {
    sound = await upstream.arrayBuffer();
  } catch {
    // It ran, so it is charged: at its cost if OpenRouter recorded one.
    after(async () => settle(cfg, callId, (await lookupCost(generationId, cfg.openrouterKey)) ?? "held"));
    return error(502, "UPSTREAM", "The voice provider's answer broke off. Please try again.");
  }
  // Charged after the sound is on its way: the cost is looked up for about a minute.
  after(async () => {
    await attachGeneration(cfg, callId, generationId);
    const cost =
      (await lookupCost(generationId, cfg.openrouterKey)) ?? (await lookupCost(generationId, cfg.openrouterKey));
    await settle(cfg, callId, cost ?? "held");
  });
  return new Response(sound, {
    headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream", "Cache-Control": "no-store" },
  });
}
