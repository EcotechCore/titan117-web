// Every call is charged: finished, hung up on, cut off (decisions §72).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: { name: string; args: Record<string, unknown> }[] = [];
let beginError: unknown = null;
let lost: unknown[] = [];

vi.mock("next/server", () => ({ after: (f: () => unknown) => void f() }));
vi.mock("@titan117/backend/api", () => ({
  api: { proxy: new Proxy({}, { get: (_t, name) => String(name) }) },
}));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    setAuth() {}
    async mutation(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name.startsWith("begin")) {
        if (beginError) {
          const e = beginError;
          if (lost.length) beginError = null;
          throw e;
        }
        return { callId: "c1", credits: 500, held: 100, maxOutput: 2_000 };
      }
      if (name.startsWith("reclaim")) return lost;
      return {};
    }
  },
}));

const { POST } = await import("./route");
const { ConvexError } = await import("convex/values");

const MODEL = { id: "a/b", pricing: { prompt: "0.000001", completion: "0.000002" } };
let upstream: (init: RequestInit) => Promise<Response>;
let generationCost: number | null = null;
let sent: RequestInit | null = null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1_000 });
  calls.length = 0;
  beginError = null;
  lost = [];
  generationCost = null;
  sent = null;
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://x.convex.cloud");
  vi.stubEnv("PROXY_SECRET", "s".repeat(48));
  vi.stubEnv("OPENROUTER_API_KEY", "k");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url.endsWith("/models")) return Response.json({ data: [MODEL] });
    if (url.includes("/generation?")) return generationCost === null ? new Response("", { status: 404 }) : Response.json({ data: { total_cost: generationCost } });
    sent = init;
    return upstream(init);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ask = (extra: object = {}, init: RequestInit = {}) =>
  POST(
    new Request("https://t/api", {
      method: "POST",
      headers: { authorization: "Bearer t117d_x" },
      body: JSON.stringify({ model: "a/b", stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
      ...init,
    }),
  );
const stream = (parts: string[], open = false) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(`data: ${p}\n\n`));
        if (!open) c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
const settled = () => calls.filter((c) => c.name === "settle").map((c) => c.args.costUsd);

describe("the credits proxy", () => {
  it("sends the answer length the credits pay for, and charges the real cost", async () => {
    upstream = async () => stream(['{"id":"gen-1"}', '{"usage":{"cost":0.02}}', "[DONE]"]);
    const res = await ask();
    await res.text();
    await vi.waitFor(() => expect(settled()).toEqual([0.02]));
    expect(JSON.parse(String(sent!.body))).toMatchObject({ max_tokens: 2_000 });
    expect(res.headers.get("x-titan117-credits-left")).toBe("400");
    expect(calls.find((c) => c.name === "attachGeneration")?.args).toMatchObject({ generationId: "gen-1" });
  });

  it("doesn't stop before the answer begins when the caller hangs up, so the cost is known", async () => {
    const gone = new AbortController();
    upstream = async (init) => {
      gone.abort();
      expect(init.signal?.aborted).toBe(false);
      return stream(['{"id":"gen-1"}', '{"usage":{"cost":0.3}}']);
    };
    const res = await ask({}, { signal: gone.signal });
    await res.body?.cancel();
    generationCost = 0.3;
    await vi.waitFor(() => expect(settled()).toEqual([0.3]), { timeout: 10_000 });
  });

  it("keeps the credits set aside when a cut-off call's cost isn't there yet", async () => {
    upstream = async () => stream(['{"id":"gen-1","choices":[]}'], true);
    const res = await ask();
    const reader = res.body!.getReader();
    await reader.read();
    const cancelled = reader.cancel();
    await vi.advanceTimersByTimeAsync(60_000);
    await cancelled;
    expect(settled()).toEqual([]);
  });

  it("charges what was set aside when there is nothing to look up", async () => {
    upstream = async () => stream(['{"choices":[]}']);
    await (await ask()).text();
    await vi.waitFor(() => expect(settled()).toEqual(["held"]));
  });

  it("charges nothing for a call OpenRouter refused, and hides our own account's trouble", async () => {
    upstream = async () => new Response("no", { status: 402 });
    const res = await ask();
    expect(res.status).toBe(503);
    expect(settled()).toEqual([0]);
  });

  it("says how many credits a call needs", async () => {
    beginError = new ConvexError({ code: "INSUFFICIENT_CREDITS", needed: 12, available: 5 });
    const res = await ask();
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: { code: "INSUFFICIENT_CREDITS", needed: 12, available: 5 } });
  });

  it("settles lost calls and tries again before refusing", async () => {
    beginError = new ConvexError({ code: "INSUFFICIENT_CREDITS", needed: 12, available: 5 });
    lost = [{ callId: "old", generationId: "gen-9" }];
    generationCost = 0.01;
    upstream = async () => stream(['{"id":"gen-2","usage":{"cost":0.02}}']);
    const res = await ask();
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.name === "settle")?.args).toMatchObject({ callId: "old", costUsd: 0.01 });
  });

  it("never opens a call for a model without a price", async () => {
    const res = await ask({ model: "openrouter/auto" });
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });
});
