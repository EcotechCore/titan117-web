/**
 * Images through credits (feature 2.7, decisions §59.10): OpenRouter's
 * Images API (`POST /api/v1/images`, checked 22 Nov 2026), charged at
 * OpenRouter's `usage.cost` with our margin once the image is back; its highest
 * price is set aside before (decisions §71). OpenRouter doesn't
 * bill failed or cancelled generations, and neither do we. The prompt and the
 * image pass through and are never stored or logged (§32).
 */
import { after } from "next/server";

import {
  bearer,
  config,
  error,
  notConfigured,
  OPENROUTER,
  OPENROUTER_HEADERS,
  openCall,
  passOn,
  quoted,
  readBody,
  settle,
} from "../_lib/credits";
import { imageEndpoints, quoteImage } from "../_lib/quote";

export const maxDuration = 300;

export async function POST(request: Request) {
  const answer = make(request);
  // Keep going until the image is charged, even after the client has gone.
  after(() => answer.then(() => undefined));
  return answer;
}

async function make(request: Request): Promise<Response> {
  const cfg = config();
  if (!cfg) return notConfigured();
  const token = bearer(request);
  if (!token) return error(401, "UNAUTHENTICATED", "Sign in to Titan117 to use credits.");
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (typeof body.prompt !== "string" || !body.prompt) return error(400, "BAD_REQUEST", "No prompt given.");

  const quote = await quoted(async () => quoteImage(body, await imageEndpoints(body.model as string)));
  if (quote instanceof Response) return quote;
  const opened = await openCall(cfg, token, body.model as string, quote.quote);
  if (opened instanceof Response) return opened;
  const { callId } = opened;

  // Not the caller's signal: hanging up must not hide what the image cost.
  const stop = AbortSignal.timeout(280_000);
  let upstream: Response;
  try {
    upstream = await fetch(`${OPENROUTER}/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.openrouterKey}`, "Content-Type": "application/json", ...OPENROUTER_HEADERS },
      // One answer with the image inside: no stream, no address that outlives the call.
      body: JSON.stringify({ ...quote.send(), stream: false, response_format: "b64_json" }),
      signal: stop,
    });
  } catch {
    await settle(cfg, callId, stop.aborted ? "held" : 0);
    return error(502, "UPSTREAM", "Couldn't reach the image provider. Please try again.");
  }
  if (!upstream.ok) {
    await settle(cfg, callId, 0);
    return await passOn(upstream);
  }
  let json: { usage?: { cost?: number } };
  try {
    json = (await upstream.json()) as typeof json;
  } catch {
    await settle(cfg, callId, "held");
    return error(502, "UPSTREAM", "The image provider's answer broke off. Please try again.");
  }
  await settle(cfg, callId, typeof json.usage?.cost === "number" ? json.usage.cost : "held");
  return Response.json(json);
}
