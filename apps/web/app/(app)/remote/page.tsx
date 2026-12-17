"use client";

/**
 * Remote control from the web and the phone (decisions §64.7, §64.9, §64.10):
 * start a task on a paired laptop, watch it, answer its approvals, cancel it,
 * read the result and send a file. Everything is sealed in this browser to
 * the laptop's key and opened here with this browser's own key; Convex only
 * passes along what it can't read. Laptop-only approvals are shown but can't
 * be answered here (guardrails §9), unless the user switched their category on
 * for a second factor on the laptop (decisions §65.7): then this page asks
 * Clerk for one and sends Convex's signed proof inside the sealed answer.
 */
import { useAuth, useReverification } from "@clerk/nextjs";
import { api } from "@titan117/backend/api";
import type { Id } from "@titan117/backend/dataModel";
import {
  FILE_MESSAGE_TTL_MS,
  REMOTE_MAX_FILE_BYTES,
  REMOTE_MESSAGE_TTL_MS,
  REMOTE_PROTOCOL_VERSION,
  fromBase64Url,
  open,
  randomId,
  seal,
  type RemoteApproval,
  type RemoteChoices,
  type RemoteCommand,
  type RemoteEvent,
  type RemoteLine,
  type RemoteStep,
  type RemoteTask,
  type SealHeader,
} from "@titan117/shared";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  deviceKey,
  forgetAll,
  needsSecondFactor,
  replaceLaptopKey,
  trustedLaptops,
  type DeviceKey,
  type TrustedLaptop,
} from "@/lib/remote-keys";

import { GetFiles } from "./files";
import { SeePictures } from "./screen";

interface LaptopState {
  tasks: RemoteTask[];
  approvals: RemoteApproval[];
  details: Record<string, { task: RemoteTask; steps: RemoteStep[]; result: string | null; talk?: RemoteLine[] }>;
  alerts: string[];
  problems: string[];
  /** Ready posts whose time has come, for the share sheet (decisions §64.13). */
  shares: Extract<RemoteEvent, { type: "share" }>[];
  /** The laptop's agents and models; null until it answers (older laptops don't). */
  choices: RemoteChoices | null;
  /** Whether files can be fetched (decisions §75): undefined until it says, null from a laptop that can't. */
  files: { on: boolean; secrets: boolean } | null | undefined;
  /** Whether the screen can be pictured (decisions §78): undefined until it says, null from a laptop that can't picture anything. */
  screen: { on: boolean } | null | undefined;
}

const empty = (): LaptopState => ({ tasks: [], approvals: [], details: {}, alerts: [], problems: [], shares: [], choices: null, files: undefined, screen: undefined });

/** Opens the phone's share sheet with the post's text and pictures; copies the text where sharing isn't offered. */
async function sharePost(post: Extract<RemoteEvent, { type: "share" }>): Promise<string> {
  const files = post.files.map((f) => new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
  try {
    if (files.length && navigator.canShare?.({ files })) await navigator.share({ text: post.text, files });
    else if (navigator.share) await navigator.share({ text: post.text });
    else {
      await navigator.clipboard.writeText(post.text);
      return "Text copied. Paste it in the app.";
    }
    return "Shared. Mark it posted on the laptop.";
  } catch {
    await navigator.clipboard.writeText(post.text).catch(() => undefined);
    return "Not shared. The text is copied.";
  }
}

const SOURCES = [
  ["local", "On the laptop"],
  ["own", "Your own keys"],
  ["cloud", "Cloud"],
] as const;

const STATUS: Record<string, string> = {
  running: "Working",
  waiting: "Needs you",
  done: "Done",
  stopped: "Stopped",
  error: "Failed",
};

/** A command sealed from this browser's key to the laptop's (decisions §64.3), with a fresh id and a 24-hour expiry (minutes for a file or a picture). */
async function sealCommand(me: DeviceKey, to: string, command: RemoteCommand) {
  const file = ["file.find", "file.get", "screen.list", "screen.capture", "app.picture"].includes(command.type);
  const id = randomId();
  const header: SealHeader = { v: REMOTE_PROTOCOL_VERSION, from: me.publicKey, to, kind: "command", id: randomId() };
  const now = Date.now();
  const sealed = await seal(
    header,
    { v: REMOTE_PROTOCOL_VERSION, id, sentAt: now, expiresAt: now + (file ? FILE_MESSAGE_TTL_MS : REMOTE_MESSAGE_TTL_MS), command },
    me.privateKey,
  );
  return { id, message: { from: me.publicKey, to, msgId: header.id, sealed, ...(file ? { ttlMs: FILE_MESSAGE_TTL_MS } : {}) } };
}

function errorText(error: unknown) {
  const code = error instanceof ConvexError ? String(error.data) : "";
  if (code === "PAYMENT_REQUIRED") return "Remote control needs an active plan.";
  if (code === "RATE_LIMITED") return "Too many requests in a minute. Wait a moment.";
  if (code === "FORBIDDEN") return "The laptop's remote control is switched off.";
  return "That didn't go through. Try again.";
}

export default function Remote() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const [me, setMe] = useState<DeviceKey | null | undefined>(undefined);
  const [trusted, setTrusted] = useState<TrustedLaptop[]>([]);
  const laptops = useQuery(api.remote.laptops, isAuthenticated ? {} : "skip");
  const inbox = useQuery(api.remote.inbox, isAuthenticated && me ? { key: me.publicKey } : "skip");
  const send = useMutation(api.remote.send);
  const { getToken } = useAuth();
  const secondFactorProof = useAction(api.remote.secondFactorProof);
  const filesProof = useAction(api.remote.filesProof);
  const screenProof = useAction(api.remote.screenProof);
  const ack = useMutation(api.remote.ack);
  const revokeAll = useMutation(api.remote.revokeAll);
  const pushKey = useQuery(api.remote.pushKey, isAuthenticated ? {} : "skip");
  const subscribePush = useMutation(api.remote.subscribePush);
  const [pushState, setPushState] = useState<string | null>(null);
  const [states, setStates] = useState<Record<string, LaptopState>>({});
  const [chosen, setChosen] = useState<string | null>(null);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [reply, setReply] = useState("");
  const [agent, setAgent] = useState("");
  const [model, setModel] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seen = useRef(new Set<string>());

  const reload = useCallback(async () => {
    const [key, laptops] = await Promise.all([deviceKey(), trustedLaptops()]);
    setMe(key);
    setTrusted(laptops);
  }, []);
  useEffect(() => {
    let live = true;
    void Promise.all([deviceKey(), trustedLaptops()]).then(([key, laptops]) => {
      if (!live) return;
      setMe(key);
      setTrusted(laptops);
    });
    return () => {
      live = false;
    };
  }, []);

  // The files panel hears the shown laptop's answers first.
  const filesListener = useRef<((event: RemoteEvent) => boolean) | null>(null);
  const shownLaptop = useRef<string | null>(null);
  const listenForFiles = useCallback((listener: ((event: RemoteEvent) => boolean) | null) => {
    filesListener.current = listener;
  }, []);
  // The pictures panel hears first: a picture's parts are file parts too (decisions §78).
  const picturesListener = useRef<((event: RemoteEvent) => boolean) | null>(null);
  const listenForPictures = useCallback((listener: ((event: RemoteEvent) => boolean) | null) => {
    picturesListener.current = listener;
  }, []);

  const apply = useCallback((laptop: string, event: RemoteEvent) => {
    if (laptop === shownLaptop.current && (picturesListener.current?.(event) || filesListener.current?.(event))) return;
    if (["files", "filePart", "picture", "screens"].includes(event.type)) return;
    setStates((all) => {
      const s = { ...(all[laptop] ?? empty()) };
      if (event.type === "state") {
        s.tasks = event.tasks;
        s.approvals = event.approvals;
        s.files = event.files ?? null;
        s.screen = event.screen ?? null;
      } else if (event.type === "task") {
        s.details = { ...s.details, [event.task.id]: { task: event.task, steps: event.steps, result: event.result, talk: event.talk } };
        s.approvals = [...s.approvals.filter((a) => a.taskId !== event.task.id), ...event.approvals];
      } else if (event.type === "share") {
        s.shares = [event, ...s.shares.filter((p) => p.postId !== event.postId)].slice(0, 10);
      } else if (event.type === "choices") {
        s.choices = { agents: event.agents, models: event.models, defaultModel: event.defaultModel };
      } else if (event.type === "alert") {
        s.alerts = [event.text, ...s.alerts].slice(0, 5);
      } else if (event.type === "done" && !event.ok) {
        s.problems = [event.error, ...s.problems].slice(0, 3);
      } else if (event.type === "done" && event.ok && event.taskId) {
        setOpenTask(event.taskId);
      }
      return { ...all, [laptop]: s };
    });
  }, []);

  // Open what arrived for this browser, then let Convex drop it.
  useEffect(() => {
    if (!me || !inbox?.messages.length) return;
    const fresh = inbox.messages.filter((m) => !seen.current.has(m.id));
    if (!fresh.length) return;
    void (async () => {
      const done: Id<"remoteMessages">[] = [];
      for (const m of fresh) {
        seen.current.add(m.id);
        done.push(m.id);
        const laptop = (await trustedLaptops()).find((l) => l.publicKey === m.from);
        if (!laptop) continue; // Not a laptop this browser paired with: ignored.
        const header: SealHeader = { v: REMOTE_PROTOCOL_VERSION, from: m.from, to: me.publicKey, kind: m.kind, id: m.msgId };
        const payload = (await open(header, m.sealed, me.privateKey)) as
          | { event?: RemoteEvent; newKey?: string }
          | null;
        if (!payload) continue;
        if (m.kind === "key" && typeof payload.newKey === "string") {
          await replaceLaptopKey(m.from, payload.newKey);
          setStates((s) => ({ ...s, [payload.newKey!]: s[m.from] ?? empty() }));
          setChosen((c) => (c === m.from ? payload.newKey! : c));
          setTrusted(await trustedLaptops());
          continue;
        }
        if (m.kind === "event" && payload.event) apply(m.from, payload.event);
      }
      await ack({ key: me.publicKey, ids: done }).catch(() => undefined);
    })();
  }, [inbox, me, ack, apply]);



  // Only laptops this browser paired with and whose current key it trusts.
  const usable = (laptops ?? [])
    .filter((l) => l.remoteOn && l.publicKey)
    .map((l) => ({ ...l, trusted: trusted.find((t) => t.publicKey === l.publicKey) }));
  const current = usable.find((l) => l.publicKey === chosen) ?? usable.find((l) => l.trusted) ?? null;
  const state = current?.publicKey ? (states[current.publicKey] ?? empty()) : empty();

  const target = current?.trusted && current.publicKey ? current.publicKey : null;
  /** True once it's on its way to the laptop. */
  async function command(cmd: RemoteCommand): Promise<string | null> {
    if (!me || !target) return null;
    setBusy(true);
    setProblem(null);
    try {
      const { id, message } = await sealCommand(me, target, cmd);
      await send(message);
      return id;
    } catch (error) {
      setProblem(errorText(error));
      return null;
    } finally {
      setBusy(false);
    }
  }
  // A laptop-only answer the user allowed with a second factor: Clerk's own prompt when it's older than 10 minutes.
  const proveAnswer = useReverification(async (approvalId: string) => {
    if (!me) throw new Error("This browser isn't paired.");
    const sessionToken = await getToken({ skipCache: true });
    if (!sessionToken) throw new Error("Not signed in.");
    try {
      const { proof } = await secondFactorProof({ approvalId, deviceKey: me.publicKey, sessionToken });
      return { proof };
    } catch (error) {
      if (error instanceof ConvexError && error.data === "FORBIDDEN") return needsSecondFactor();
      throw error;
    }
  });
  async function answerWithSecondFactor(approvalId: string, answer: "approve" | "deny") {
    setProblem(null);
    try {
      const result = await proveAnswer(approvalId);
      if (!result || !("proof" in result)) return setProblem("That needs two-factor sign-in switched on in your profile.");
      await command({ type: "approval.answer", approvalId, answer, proof: result.proof });
    } catch (error) {
      setProblem(errorText(error));
    }
  }

  // Getting files (decisions §75): a proof to look through them, or for one secret file with a factor given for it.
  const proveFiles = useReverification(async (secretFile?: string) => {
    if (!me) throw new Error("This browser isn't paired.");
    const sessionToken = await getToken({ skipCache: true });
    if (!sessionToken) throw new Error("Not signed in.");
    try {
      return await filesProof({ deviceKey: me.publicKey, sessionToken, ...(secretFile ? { secretFile } : {}) });
    } catch (error) {
      if (error instanceof ConvexError && error.data === "FORBIDDEN") return needsSecondFactor(secretFile ? 1 : 10);
      throw error;
    }
  });
  async function filesSecondFactor(secretFile?: string) {
    try {
      const result = await proveFiles(secretFile);
      if (result && "proof" in result) return result;
      return "That needs two-factor sign-in switched on in your profile.";
    } catch (error) {
      if (error instanceof ConvexError && error.data === "RATE_LIMITED")
        return "Wait two minutes before the next secret file, then give your second factor again.";
      return "The second-factor check didn't finish. Try again.";
    }
  }
  // Seeing the screen (decisions §78): one second factor, then ten minutes of pictures.
  const proveScreen = useReverification(async () => {
    if (!me) throw new Error("This browser isn't paired.");
    const sessionToken = await getToken({ skipCache: true });
    if (!sessionToken) throw new Error("Not signed in.");
    try {
      return await screenProof({ deviceKey: me.publicKey, sessionToken });
    } catch (error) {
      if (error instanceof ConvexError && error.data === "FORBIDDEN") return needsSecondFactor(10);
      throw error;
    }
  });
  async function screenSecondFactor() {
    try {
      const result = await proveScreen();
      if (result && "proof" in result) return result;
      return "That needs two-factor sign-in switched on in your profile.";
    } catch {
      return "The second-factor check didn't finish. Try again.";
    }
  }
  useEffect(() => {
    shownLaptop.current = target;
  }, [target]);

  // The effect below always calls the latest one.
  const latestCommand = useRef(command);
  useEffect(() => {
    latestCommand.current = command;
  });

  // Ask for the list, and the agents and models, when a laptop is first shown.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (target && !asked.current.has(target)) {
      asked.current.add(target);
      void latestCommand.current({ type: "task.list" }).then(() => latestCommand.current({ type: "choices.get" }));
    }
  }, [target]);

  async function addFile(file: File) {
    if (file.size > REMOTE_MAX_FILE_BYTES) return setProblem("Files up to 512 KB from here; larger ones through Telegram.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    await command({ type: "file.add", name: file.name, data: btoa(bin) });
  }

  /** Notifications on this device (decisions §64.10): a push says only "Titan117 needs you". */
  async function enablePush() {
    if (!me || !pushKey) return;
    try {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        const iPhone = /iPhone|iPad/.test(navigator.userAgent);
        return setPushState(
          iPhone ? "On iPhone, add this page to your Home Screen (Share, then Add to Home Screen) and turn notifications on from there." : "This browser can't show notifications.",
        );
      }
      const reg = await navigator.serviceWorker.register("/remote-sw.js", { scope: "/remote" });
      if ((await Notification.requestPermission()) !== "granted") return setPushState("Notifications are blocked for this site.");
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(pushKey) as BufferSource });
      await subscribePush({ key: me.publicKey, endpoint: sub.endpoint });
      setPushState("Notifications are on for this device.");
    } catch (error) {
      setPushState(error instanceof ConvexError ? errorText(error) : "Couldn't turn notifications on here.");
    }
  }

  if (isLoading || me === undefined) return <main className="min-h-screen" />;

  const choices = state.choices;
  // A choice made for one laptop doesn't follow to another that doesn't have it.
  const chosenAgent = choices?.agents.find((a) => a.id === agent);
  const chosenModel = chosenAgent?.ownModel ? undefined : choices?.models.find((m) => m.id === model);
  const defaultName = choices?.models.find((m) => m.id === choices.defaultModel)?.name ?? choices?.defaultModel;

  const detail = openTask ? state.details[openTask] : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-4 py-10">
      <header className="flex items-center justify-between">
        <p className="font-semibold tracking-[.04em]">TITAN117</p>
        <Link href="/account" className="text-sm text-[#6b6b6b] hover:text-accent-deep">
          Account
        </Link>
      </header>
      <h1 className="text-3xl font-medium tracking-[-.02em]">Remote control</h1>

      {!me || !usable.some((l) => l.trusted) ? (
        <section className="flex flex-col gap-3 rounded-xl border border-[#e6e6e6] p-5">
          <h2 className="text-lg font-medium">Pair with your laptop first</h2>
          <p className="text-[#6b6b6b]">
            On the laptop, open Remote control in the Titan117 app, switch it on and choose Pair a phone or browser.
            Then scan the code with this phone, or open the link in this browser.
          </p>
        </section>
      ) : (
        <>
          {usable.filter((l) => l.trusted).length > 1 && (
            <div className="flex flex-wrap gap-2">
              {usable
                .filter((l) => l.trusted)
                .map((l) => (
                  <button
                    key={l.id}
                    onClick={() => setChosen(l.publicKey)}
                    className={`h-9 rounded-[8px] border px-3 text-sm ${l.publicKey === current?.publicKey ? "border-accent bg-accent-soft" : "border-[#e6e6e6]"}`}
                  >
                    {l.name}
                  </button>
                ))}
            </div>
          )}
          {current && (
            <p className="text-sm text-[#6b6b6b]">
              <span className={`mr-2 inline-block h-2 w-2 rounded-full ${current.online ? "bg-[#2a9a30]" : "bg-[#c4c4c4]"}`} />
              {current.name}: {current.online ? "online" : "offline; requests wait up to 24 hours"}
            </p>
          )}

          {state.alerts.map((a, i) => (
            <p key={i} className="rounded-lg bg-[#f5f5f5] px-4 py-2 text-sm">
              {a}
            </p>
          ))}

          <section className="flex flex-col gap-2">
            <label htmlFor="task" className="text-sm font-medium">
              New task
            </label>
            <textarea
              id="task"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Summarise this week's invoices and draft a reminder for the late ones"
              className="rounded-[10px] border border-[#e6e6e6] p-3 focus:border-accent focus:outline-none"
            />
            {choices && (
              <div className="flex flex-wrap gap-3">
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
                  Agent
                  <select
                    value={chosenAgent?.id ?? ""}
                    onChange={(e) => setAgent(e.target.value)}
                    className="h-11 w-full rounded-[10px] border border-[#e6e6e6] bg-white px-3 focus:border-accent focus:outline-none"
                  >
                    <option value="">Titan</option>
                    {choices.agents
                      .filter((a) => a.id !== "titan")
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
                  Model
                  <select
                    value={chosenModel?.id ?? ""}
                    disabled={chosenAgent?.ownModel}
                    onChange={(e) => setModel(e.target.value)}
                    className="h-11 w-full rounded-[10px] border border-[#e6e6e6] bg-white px-3 focus:border-accent focus:outline-none disabled:text-[#6b6b6b]"
                  >
                    <option value="">
                      {chosenAgent?.ownModel
                        ? "The agent's own model"
                        : defaultName
                          ? `Laptop's default (${defaultName})`
                          : "Choose a model"}
                    </option>
                    {SOURCES.map(([source, label]) => {
                      const models = choices.models.filter((m) => m.source === source);
                      return (
                        models.length > 0 && (
                          <optgroup key={source} label={label}>
                            {models.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name}
                              </option>
                            ))}
                          </optgroup>
                        )
                      );
                    })}
                  </select>
                </label>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <button
                className="h-11 rounded-[10px] bg-grad px-5 font-medium text-white hover:brightness-[1.06] disabled:opacity-60"
                disabled={busy || !text.trim()}
                onClick={() => {
                  void command({
                    type: "task.start",
                    text: text.trim(),
                    ...(chosenAgent ? { agent: chosenAgent.id } : {}),
                    ...(chosenModel ? { model: chosenModel.id } : {}),
                  }).then((sent) => {
                    if (sent) setText("");
                  });
                }}
              >
                Start on {current?.name ?? "laptop"}
              </button>
              <label className="cursor-pointer text-sm text-[#6b6b6b] hover:text-accent-deep">
                Send a file
                <input
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void addFile(f);
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            {(problem || state.problems[0]) && (
              <p className="text-sm text-danger" role="alert">
                {problem ?? state.problems[0]}
              </p>
            )}
          </section>

          {state.shares.length > 0 && (
            <section className="flex flex-col gap-2">
              <h2 className="text-lg font-medium">Time to post</h2>
              {state.shares.map((p) => (
                <div key={p.postId} className="flex flex-col gap-2 rounded-xl border border-[#e6e6e6] p-4">
                  <p className="text-sm text-[#6b6b6b]">{p.platform}</p>
                  <p className="whitespace-pre-wrap">{p.text}</p>
                  {p.left.length > 0 && (
                    <p className="text-sm text-[#6b6b6b]">Too large to send here, still on the laptop: {p.left.join(", ")}</p>
                  )}
                  <button
                    className="h-9 self-start rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06]"
                    onClick={() => void sharePost(p).then(setProblem)}
                  >
                    Share{p.files.length ? ` with ${p.files.length} picture${p.files.length > 1 ? "s" : ""}` : ""}
                  </button>
                </div>
              ))}
            </section>
          )}

          {state.approvals.length > 0 && (
            <section className="flex flex-col gap-2">
              <h2 className="text-lg font-medium">Needs you</h2>
              {state.approvals.map((a) => (
                <div key={a.id} className="flex flex-col gap-3 rounded-xl border border-accent p-4">
                  {/* A computer-use plan (decisions §89.6) lists what it will do and its apps on lines of their own. */}
                  <p className="whitespace-pre-line break-words">{a.summary}</p>
                  {a.laptopOnly && a.secondFactor ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        className="h-9 rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06]"
                        disabled={busy}
                        onClick={() => void answerWithSecondFactor(a.id, "approve")}
                      >
                        Approve with your second factor
                      </button>
                      <button
                        className="h-9 rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
                        disabled={busy}
                        onClick={() => void answerWithSecondFactor(a.id, "deny")}
                      >
                        Deny
                      </button>
                    </div>
                  ) : a.laptopOnly ? (
                    <p className="text-sm text-[#6b6b6b]">Approve this on your laptop.</p>
                  ) : (
                    <div className="flex gap-2">
                      <button
                        className="h-9 rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06]"
                        disabled={busy}
                        onClick={() => void command({ type: "approval.answer", approvalId: a.id, answer: "approve" })}
                      >
                        Approve
                      </button>
                      <button
                        className="h-9 rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
                        disabled={busy}
                        onClick={() => void command({ type: "approval.answer", approvalId: a.id, answer: "deny" })}
                      >
                        Deny
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {detail && (
            <section className="flex flex-col gap-2 rounded-xl border border-[#e6e6e6] p-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-lg font-medium">{detail.task.title}</h2>
                <button className="text-sm text-[#6b6b6b]" onClick={() => setOpenTask(null)}>
                  Close
                </button>
              </div>
              <p className="text-sm text-[#6b6b6b]">{STATUS[detail.task.status] ?? detail.task.status}</p>
              <ol className="flex flex-col gap-1 text-sm">
                {detail.steps.map((s, i) => (
                  <li key={i} className="text-[#6b6b6b]">
                    {s.text}
                  </li>
                ))}
              </ol>
              {detail.talk
                ? detail.talk.map((line, i) => (
                    <p
                      key={i}
                      className={`whitespace-pre-wrap rounded-lg p-3 ${line.from === "you" ? "ml-8 bg-accent-soft" : "bg-[#f5f5f5]"}`}
                    >
                      <span className="block text-xs text-[#6b6b6b]">{line.from === "you" ? "You" : (detail.task.agent ?? "Titan")}</span>
                      {line.text}
                    </p>
                  ))
                : detail.result && <p className="whitespace-pre-wrap rounded-lg bg-[#f5f5f5] p-3">{detail.result}</p>}
              {/* A laptop that takes replies sends the conversation; an older one would drop the reply unread. */}
              {detail.talk && detail.task.status !== "running" && detail.task.status !== "waiting" && (
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const words = reply.trim();
                    if (words)
                      void command({ type: "task.reply", taskId: detail.task.id, text: words }).then((sent) => {
                        if (sent) setReply("");
                      });
                  }}
                >
                  <label htmlFor="reply" className="text-sm font-medium">
                    Reply
                  </label>
                  <textarea
                    id="reply"
                    rows={2}
                    maxLength={20_000}
                    value={reply}
                    onChange={(e) => setReply(e.target.value)}
                    placeholder="Make it shorter and add the totals"
                    className="rounded-[10px] border border-[#e6e6e6] p-3 focus:border-accent focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="h-9 self-start rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06] disabled:opacity-60"
                    disabled={busy || !reply.trim()}
                  >
                    Send reply
                  </button>
                </form>
              )}
              {(detail.task.status === "running" || detail.task.status === "waiting") && (
                <button
                  className="h-9 self-start rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
                  onClick={() => void command({ type: "task.cancel", taskId: detail.task.id })}
                >
                  Cancel task
                </button>
              )}
            </section>
          )}

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">Tasks</h2>
            {state.tasks.length === 0 && <p className="text-[#6b6b6b]">No tasks yet.</p>}
            {state.tasks.map((t) => (
              <button
                key={t.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-[#e6e6e6] px-4 py-3 text-left hover:border-accent"
                onClick={() => {
                  setOpenTask(t.id);
                  setReply("");
                  void command({ type: "task.get", taskId: t.id });
                }}
              >
                <span>
                  <span className="block">{t.title}</span>
                  {t.startedFrom && <span className="block text-xs text-[#6b6b6b]">From {t.startedFrom}</span>}
                </span>
                <span className={`text-sm ${t.status === "waiting" ? "text-accent-deep" : "text-[#6b6b6b]"}`}>
                  {STATUS[t.status] ?? t.status}
                </span>
              </button>
            ))}
          </section>
        </>
      )}

      {current?.trusted && current.publicKey && (
        <GetFiles
          key={current.publicKey}
          laptop={current}
          offer={state.files}
          ask={command}
          prove={filesSecondFactor}
          listen={listenForFiles}
        />
      )}

      {current?.trusted && current.publicKey && (
        <SeePictures
          key={`pictures-${current.publicKey}`}
          laptop={current}
          offer={state.screen}
          ask={command}
          prove={screenSecondFactor}
          listen={listenForPictures}
        />
      )}

      {me && pushKey && usable.some((l) => l.trusted) && (
        <section className="mt-6 flex flex-col gap-2 border-t border-[#e6e6e6] pt-6">
          <h2 className="text-lg font-medium">Notifications</h2>
          <p className="text-sm text-[#6b6b6b]">
            Get a notification on this device when the laptop needs you or a task finishes. It says only &quot;Titan117
            needs you&quot;; the details stay encrypted until you open this page.
          </p>
          <button
            className="h-9 self-start rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
            onClick={() => void enablePush()}
          >
            Turn on notifications
          </button>
          {pushState && <p className="text-sm text-[#6b6b6b]">{pushState}</p>}
        </section>
      )}

      <section className="mt-6 flex flex-col gap-2 border-t border-[#e6e6e6] pt-6">
        <h2 className="text-lg font-medium">If a device is lost</h2>
        <p className="text-sm text-[#6b6b6b]">
          Revoke all devices unpairs every phone and browser and unlinks your chat bots. Your laptops keep working on their
          own.
        </p>
        <button
          className="h-9 self-start rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
          onClick={() => {
            if (!window.confirm("Unpair every phone and browser, and unlink your chats?")) return;
            void revokeAll({})
              .then(forgetAll)
              .then(reload)
              .catch((e) => setProblem(errorText(e)));
          }}
        >
          Revoke all devices
        </button>
      </section>
    </main>
  );
}
