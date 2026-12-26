/**
 * What a call may cost at most, before it starts (decisions §71): read from
 * OpenRouter's public price lists, for the request as we will send it. Only
 * fields whose cost we can bound are passed on; a model without a known price
 * is refused.
 *
 * OpenRouter facts used here (checked 3 Dec 2026): `GET /api/v1/models` gives
 * prices in dollars per token as strings, with `overrides` for long prompts
 * and times of day, `pricing.image` in dollars per input image and
 * `architecture.input_modalities` (checked 15 Dec 2026); `provider.max_price` takes dollars per million tokens and
 * keeps the call off dearer providers; `GET /api/v1/images/models/{id}/endpoints`
 * and `GET /api/v1/videos/models` (`pricing_skus`) list image and video prices.
 */
import { OPENROUTER } from "./openrouter";

export interface Quote {
  fixedUsd: number;
  outputUsd: number;
  maxOutput: number;
  minOutput: number;
  sureUsd: number;
}

/** A request we won't send, with the reason for the user. */
export class QuoteError extends Error {}

type Body = Record<string, unknown>;

interface Override {
  min_prompt_tokens?: number;
  prompt?: string;
  completion?: string;
  input_cache_write?: string;
}
export interface ChatModel {
  id: string;
  pricing: {
    prompt?: string;
    completion?: string;
    request?: string;
    web_search?: string;
    input_cache_write?: string;
    image?: string;
    overrides?: Override[];
  };
  architecture?: { input_modalities?: string[] };
  top_provider?: { max_completion_tokens?: number | null };
}

const MAX_OUTPUT = 32_000;
/** The smallest answer worth starting when the credits don't pay for the one asked for. */
const MIN_OUTPUT = 1_000;
/** A call answered in one piece must end inside our server's time limit. */
const MAX_OUTPUT_UNSTREAMED = 8_000;
const SEARCHES = 2;
const SEARCH_USD = 0.015;
/** Search results come back into the model's input: an allowance for each search. */
const SEARCH_TOKENS = 25_000;

const CHAT_FIELDS = [
  "model",
  "messages",
  "stream",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "temperature",
  "top_p",
  "top_k",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "stop",
  "response_format",
] as const;

const price = (value: string | undefined) => {
  const n = Number(value ?? "0");
  return Number.isFinite(n) ? n : -1;
};

function pick(body: Body, fields: readonly string[]): Body {
  return Object.fromEntries(fields.filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));
}

function count(value: unknown, fallback: number, max: number) {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(max, n));
}

/**
 * Pictures in a call (decisions §80): crops of the user's screen, sent by the
 * desktop at 2000 pixels at most on the longest side, and computer use's
 * screenshots (decisions §89.8) at about 1,370. Each is counted at this
 * many input tokens, more than any provider charges for that size (Anthropic
 * 4,784 at most, OpenAI's and Google's tiles fewer), plus the model's own
 * price per picture.
 */
export const IMAGE_TOKENS = 6_000;
export const MAX_IMAGES = 4;
const PICTURE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

function isPicture(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const { type, image_url } = part as { type?: unknown; image_url?: { url?: unknown } };
  return type === "image_url" && typeof image_url?.url === "string" && PICTURE.test(image_url.url);
}

/**
 * How many pictures the messages hold, or null when they hold anything else
 * than text and the user's pictures: a file's or a linked image's tokens
 * can't be counted from what we see.
 */
function pictures(messages: unknown): number | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let count = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") return null;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if (content === undefined || content === null || typeof content === "string") continue;
    if (!Array.isArray(content)) return null;
    for (const p of content) {
      if (p && typeof p === "object" && (p as { type?: unknown }).type === "text") continue;
      if (role !== "user" || !isPicture(p)) return null;
      count++;
    }
  }
  return count;
}

/** The messages with each picture's bytes left out, for counting the text's tokens. */
function withoutPictures(messages: unknown[]): unknown[] {
  return messages.map((m) => {
    const { content } = m as { content?: unknown };
    if (!Array.isArray(content)) return m;
    return { ...(m as object), content: content.map((p) => (isPicture(p) ? { type: "image_url" } : p)) };
  });
}

/** The tools as we send them, with web search held to a bounded number of searches. */
function boundTools(tools: unknown): { tools: Body[]; searches: number } {
  if (tools === undefined) return { tools: [], searches: 0 };
  if (!Array.isArray(tools)) throw new QuoteError("The tools aren't a list.");
  let searches = 0;
  const out = tools.map((t: unknown) => {
    const tool = t as { type?: unknown; parameters?: Body };
    if (tool?.type === "function") return tool as Body;
    if (tool?.type !== "openrouter:web_search" || searches > 0) throw new QuoteError("That kind of tool isn't available through credits.");
    searches = SEARCHES;
    const p = tool.parameters ?? {};
    const engine = p.engine === "exa" || p.engine === "native" ? p.engine : "auto";
    return {
      type: "openrouter:web_search",
      parameters: {
        ...pick(p, ["allowed_domains", "excluded_domains", "user_location"]),
        engine,
        max_results: count(p.max_results, 5, 10),
        max_uses: SEARCHES,
      },
    };
  });
  return { tools: out, searches };
}

/**
 * The quote for a chat call, and the body to send once Convex has said how
 * long the answer may be.
 */
export function quoteChat(body: Body, model: ChatModel | undefined): { quote: Quote; send(maxOutput: number): Body } {
  if (!model) throw new QuoteError("That model isn't available through credits.");
  const images = pictures(body.messages);
  if (images === null) throw new QuoteError("Only text and pictures of your screen can be sent to cloud models through credits.");
  if (images > MAX_IMAGES) throw new QuoteError(`At most ${MAX_IMAGES} pictures can be sent in one step.`);
  if (images > 0 && !model.architecture?.input_modalities?.includes("image"))
    throw new QuoteError("That model can't see pictures. Choose one that can, or remove the picture.");
  const { tools, searches } = boundTools(body.tools);

  // A token is about four bytes of text; two allows for code and other languages.
  const text = withoutPictures(body.messages as unknown[]);
  const sent = Buffer.byteLength(JSON.stringify([text, tools, body.response_format ?? null]), "utf8");
  const textTokens = Math.ceil(sent / 2) + 50;
  const promptTokens = textTokens + images * IMAGE_TOKENS;
  const selfSearch = model.id.startsWith("perplexity/");
  // With searches the prompt goes in again after each one, with its results.
  const inputTokens = promptTokens * (searches + 1) + SEARCH_TOKENS * (searches + (searches * (searches - 1)) / 2) + (selfSearch ? SEARCH_TOKENS : 0);

  const p = model.pricing;
  let input = Math.max(price(p.prompt), price(p.input_cache_write));
  let output = price(p.completion);
  for (const o of p.overrides ?? []) {
    if (o.min_prompt_tokens !== undefined && inputTokens <= o.min_prompt_tokens) continue;
    input = Math.max(input, price(o.prompt), price(o.input_cache_write));
    output = Math.max(output, price(o.completion));
  }
  // Routers list a negative price: what they pick, and so what it costs, isn't known.
  if (price(p.prompt) < 0 || price(p.completion) < 0 || price(p.request) < 0 || p.prompt === undefined || p.completion === undefined)
    throw new QuoteError("That model has no fixed price, so it isn't available through credits.");

  const asked = body.max_completion_tokens ?? body.max_tokens;
  const limit = Math.min(
    model.top_provider?.max_completion_tokens || MAX_OUTPUT,
    MAX_OUTPUT,
    body.stream === true ? MAX_OUTPUT : MAX_OUTPUT_UNSTREAMED,
  );
  const maxOutput = count(asked, limit, limit);
  const searchUsd = Math.max(SEARCH_USD, price(p.web_search)) * (searches + (selfSearch ? 1 : 0));
  // The pictures go in again after each search, like the rest of the prompt.
  const imageUsd = images * Math.max(0, price(p.image)) * (searches + 1);
  const fixedUsd = inputTokens * input + price(p.request) * (searches + 1) + searchUsd + imageUsd;

  return {
    quote: {
      fixedUsd,
      outputUsd: output,
      maxOutput,
      minOutput: Math.min(MIN_OUTPUT, maxOutput),
      // Half the bytes is a cautious count; half of that again is close to what was really sent.
      // Pictures aren't in it: a small crop costs far fewer tokens than its allowance.
      sureUsd: (textTokens / 2) * price(p.prompt),
    },
    send: (tokens) => ({
      ...pick(body, CHAT_FIELDS),
      model: model.id,
      ...(tools.length ? { tools } : {}),
      ...(searches ? { max_tool_calls: searches } : {}),
      ...(body.stream === true ? { stream_options: { include_usage: true } } : { stream: false }),
      max_tokens: tokens,
      // Never a provider dearer than the price we counted with.
      provider: { max_price: { prompt: input * 1e6, completion: output * 1e6 } },
    }),
  };
}

export interface ImageEndpoint {
  pricing?: { billable: string; unit: string; cost_usd: number; variant?: string }[];
}

/** Megapixels an image may have, for models billed by size. */
const MEGAPIXELS: Record<string, number> = { "512": 0.3, "768": 0.6, "1K": 1.6, "1.5K": 2.4, "2K": 4.2, "2.5K": 6.6, "3.5K": 12.9, "4K": 16.8 };
const DEFAULT_MEGAPIXELS = 4.2;
/** Tokens one image may come to, for models billed by tokens. */
const imageTokens = (model: string) => (model.startsWith("google/") ? 2_500 : 8_000);

export function quoteImage(body: Body, endpoints: ImageEndpoint[] | undefined): { quote: Quote; send(): Body } {
  const send = { ...pick(body, ["model", "prompt", "aspect_ratio", "output_format", "resolution", "quality", "background", "seed"]), n: count(body.n, 1, 10) };
  const resolution = typeof body.resolution === "string" ? body.resolution : null;
  const prompt = Buffer.byteLength(String(body.prompt), "utf8") / 2;
  const each = (endpoints ?? []).map((e) => {
    const rates = (e.pricing ?? []).filter((r) => r.billable === "output_image" && Number.isFinite(r.cost_usd) && r.cost_usd > 0);
    if (rates.length === 0) return NaN;
    const mine = resolution ? rates.filter((r) => r.variant?.toLowerCase().split("_").includes(resolution.toLowerCase())) : [];
    const output = Math.max(
      ...(mine.length ? mine : rates).map((r) =>
        r.unit === "image" ? r.cost_usd
        : r.unit === "megapixel" ? r.cost_usd * ((resolution && MEGAPIXELS[resolution]) || DEFAULT_MEGAPIXELS)
        : r.unit === "token" ? r.cost_usd * imageTokens(String(body.model))
        : NaN,
      ),
    );
    const text = Math.max(0, ...(e.pricing ?? []).filter((r) => r.billable === "input_text" && r.unit === "token").map((r) => r.cost_usd));
    return output * send.n + prompt * text;
  });
  // Any provider may answer: one without a known price makes the call's price unknown.
  if (each.length === 0 || each.some((c) => !Number.isFinite(c)))
    throw new QuoteError("That image model has no known price, so it isn't available through credits.");
  return { quote: oneOff(Math.max(...each) * 1.25), send: () => send };
}

/**
 * Speech through credits (decisions §112.3). OpenRouter's pages give no price list for speech
 * models, so only the voices we tried with real calls on 26 Dec 2026 are sold, at the price
 * each call came to (dollars a character read); anything else has no known price.
 */
export const SPEECH_USD_PER_CHARACTER: Record<string, number> = {
  "elevenlabs/eleven-v4": 0.00008,
  "elevenlabs/eleven-flash-v2.5": 0.00004,
  "minimax/speech-2.8-hd": 0.0001,
  "x-ai/grok-voice-tts-1.0": 0.000015,
};
export const MAX_SPEECH_CHARACTERS = 2_000;

export function quoteSpeech(body: Body): { quote: Quote; send(): Body } {
  const price = SPEECH_USD_PER_CHARACTER[String(body.model)];
  if (!price) throw new QuoteError("That voice has no known price, so it isn't available through credits.");
  const input = typeof body.input === "string" ? body.input : "";
  if (!input.trim()) throw new QuoteError("Nothing to read aloud.");
  if (input.length > MAX_SPEECH_CHARACTERS)
    throw new QuoteError(`A voice reads at most ${MAX_SPEECH_CHARACTERS} characters at a time.`);
  if (typeof body.voice !== "string" || !/^[\w .:-]{1,80}$/.test(body.voice)) throw new QuoteError("Name the voice.");
  if (body.response_format !== undefined && body.response_format !== "pcm" && body.response_format !== "mp3")
    throw new QuoteError("Sound comes as pcm or mp3.");
  // No voice cloning, no stored address, no stream of events: one answer with the sound inside.
  const send = pick(body, ["model", "input", "voice", "response_format", "timestamp_granularities", "speed"]);
  // A quarter more than the price we saw, in case it has gone up; what it really cost is charged.
  return { quote: oneOff(input.length * price * 1.25), send: () => send };
}

export interface VideoModel {
  id: string;
  pricing_skus?: Record<string, string> | null;
}

/** A second of 24-frame video in tokens, for models billed by tokens (width × height × 24 / 1024). */
const VIDEO_TOKENS = { "480p": 9_700, "720p": 21_600, "1080p": 48_600, "2k": 86_400, "4k": 194_400 } as const;
/** Seconds counted when the request names no length: the longest usual default. */
const DEFAULT_SECONDS = 10;
const MAX_SECONDS = 60;
/** Their length comes from the input, not from a number of seconds. */
const UNBOUNDED_VIDEO = /^heygen\/|edit|upscale|aleph/;

export function quoteVideo(body: Body, model: VideoModel | undefined): { quote: Quote; send(): Body } {
  const unknown = () => new QuoteError("That video model has no price we can work out first, so it isn't available through credits.");
  if (!model?.pricing_skus || UNBOUNDED_VIDEO.test(model.id)) throw unknown();
  const asked = typeof body.duration === "number" ? body.duration : null;
  if (asked !== null && !(asked > 0 && asked <= MAX_SECONDS)) throw new QuoteError(`A video can be at most ${MAX_SECONDS} seconds.`);
  const seconds = asked ?? DEFAULT_SECONDS;
  const resolution = typeof body.resolution === "string" ? body.resolution.toLowerCase() : null;

  const tier = (key: string) => key.match(/_(360p|480p|720p|768p|1080p|2k|4k)(?:_|$)/)?.[1] ?? null;
  const rates = Object.entries(model.pricing_skus).flatMap(([key, value]) => {
    const n = Number(value);
    if (!(n > 0)) return [];
    const t = tier(key);
    if (key.startsWith("duration_seconds")) return [{ t, usd: n * seconds }];
    if (/^cents_per_(video_output_second|second_output)/.test(key)) return [{ t, usd: (n / 100) * seconds }];
    if (key.startsWith("video_tokens")) {
      const size = VIDEO_TOKENS[(t ?? resolution ?? "1080p") as keyof typeof VIDEO_TOKENS] ?? VIDEO_TOKENS["4k"];
      return [{ t, usd: n * size * seconds }];
    }
    return [];
  });
  // Named: that tier, or the rate without one. Not named: anything short of 2K and 4K, which must be asked for.
  const exact = resolution ? rates.filter((r) => r.t === resolution) : [];
  const plain = resolution ? rates.filter((r) => r.t === null) : rates.filter((r) => r.t !== "2k" && r.t !== "4k");
  const mine = exact.length ? exact : plain.length ? plain : rates;
  if (mine.length === 0) throw unknown();
  return {
    quote: oneOff(Math.max(...mine.map((r) => r.usd)) * 1.1),
    send: () => pick(body, ["model", "prompt", "duration", "resolution", "aspect_ratio", "generate_audio"]),
  };
}

function oneOff(usd: number): Quote {
  return { fixedUsd: usd, outputUsd: 0, maxOutput: 0, minOutput: 0, sureUsd: usd };
}

// --- The price lists, kept for ten minutes; an old list is used while OpenRouter is away ---

const TTL_MS = 10 * 60 * 1000;
const lists = new Map<string, { at: number; data: unknown }>();

async function list<T>(path: string): Promise<T> {
  const hit = lists.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data as T;
  try {
    const res = await fetch(`${OPENROUTER}${path}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(String(res.status));
    const json = (await res.json()) as { data?: T };
    const data = json.data ?? (json as T);
    if (lists.size > 200) lists.clear();
    lists.set(path, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (hit) return hit.data as T;
    throw e;
  }
}

export async function chatModel(id: string) {
  return (await list<ChatModel[]>("/models")).find((m) => m.id === id);
}

export async function imageEndpoints(id: string) {
  if (!/^[\w.-]+\/[\w.:-]+$/.test(id)) return undefined;
  return (await list<{ endpoints?: ImageEndpoint[] }>(`/images/models/${id}/endpoints`)).endpoints;
}

export async function videoModel(id: string) {
  return (await list<VideoModel[]>("/videos/models")).find((m) => m.id === id);
}
