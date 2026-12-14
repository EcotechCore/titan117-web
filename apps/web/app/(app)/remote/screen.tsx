"use client";

/**
 * Pictures from a paired laptop (decisions §78): its screen, after a second
 * factor, and the apps Titan built at the sizes picked here. A picture comes
 * sealed to this browser in parts and is shown only here; nothing is kept
 * when the page closes. The laptop keeps each picture; this page offers no
 * Save.
 */
import {
  joinFileParts,
  PICTURE_MAX_SIDE,
  PICTURE_MIN_SIDE,
  PREVIEW_SIZES,
  type RemoteApp,
  type RemoteCommand,
  type RemoteEvent,
  type RemoteScreen,
} from "@titan117/shared";
import { useEffect, useRef, useState } from "react";

type Part = Extract<RemoteEvent, { type: "filePart" }>;
type PictureEvent = Extract<RemoteEvent, { type: "picture" }>;
type ScreenCommand = Extract<RemoteCommand, { type: "screen.list" | "screen.capture" | "app.picture" }>;

/** The laptop looks every 3 to 15 seconds; an app may first need its packages and preview started. */
const SCREEN_WAIT_MS = 45_000;
const APP_WAIT_MS = 180_000;
const KEPT_HERE = 12;

interface Shown {
  id: string;
  label: string;
  takenAt: number;
  url: string;
}

const stillGood = (proof: { expiresAt: number }) => proof.expiresAt > Date.now() + 15_000;

export function SeePictures({
  laptop,
  offer,
  ask,
  prove,
  listen,
}: {
  laptop: { name: string; online: boolean };
  /** Undefined until the laptop said; null from a laptop that can't do this yet. */
  offer: { on: boolean } | null | undefined;
  /** Sends a command; its id, or null when it couldn't be sent. */
  ask: (command: ScreenCommand) => Promise<string | null>;
  /** A proof to see the screen. A text is what went wrong. */
  prove: () => Promise<{ proof: string; expiresAt: number } | string>;
  /** Hears events; returns true for one that was for this panel. */
  listen: (listener: ((event: RemoteEvent) => boolean) | null) => void;
}) {
  const [screens, setScreens] = useState<RemoteScreen[]>([]);
  const [apps, setApps] = useState<RemoteApp[] | null>(null);
  const [screen, setScreen] = useState("");
  const [app, setApp] = useState("");
  const [sizes, setSizes] = useState<string[]>(["phone"]);
  const [custom, setCustom] = useState({ width: "", height: "" });
  const [doing, setDoing] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pictures, setPictures] = useState<Shown[]>([]);
  const [big, setBig] = useState<string | null>(null);

  const proofRef = useRef<{ proof: string; expiresAt: number } | null>(null);
  const waiting = useRef<string | null>(null);
  const coming = useRef<{ event: PictureEvent; parts: Map<number, Part> } | null>(null);
  const queue = useRef<ScreenCommand[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shownNow = useRef<Shown[]>([]);

  function stop(text: string | null = null) {
    if (timer.current) clearTimeout(timer.current);
    waiting.current = null;
    coming.current = null;
    queue.current = [];
    setDoing(null);
    if (text) setProblem(text);
  }
  function wait(ms: number) {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(
      () => stop(`${laptop.name} didn't answer. It may be asleep or offline: pictures can be taken only while it's on.`),
      ms,
    );
  }
  async function send(command: ScreenCommand) {
    wait(command.type === "app.picture" ? APP_WAIT_MS : SCREEN_WAIT_MS);
    const id = await ask(command);
    if (!id) return stop();
    waiting.current = id;
  }
  /** The next app size, or done. */
  async function next() {
    const command = queue.current.shift();
    if (!command) return stop();
    if (command.type === "app.picture") setDoing(`Taking a picture at ${command.width}×${command.height}…`);
    await send(command);
  }

  function keep(shown: Shown) {
    const all = [shown, ...shownNow.current];
    for (const old of all.slice(KEPT_HERE)) URL.revokeObjectURL(old.url);
    shownNow.current = all.slice(0, KEPT_HERE);
    setPictures(shownNow.current);
  }

  async function seeScreen() {
    setProblem(null);
    setDoing("Taking a picture of the screen…");
    let proof = proofRef.current;
    if (!proof || !stillGood(proof)) {
      const got = await prove();
      if (typeof got === "string") return stop(got);
      proof = proofRef.current = got;
    }
    queue.current = [];
    await send({ type: "screen.capture", proof: proof.proof, ...(screen ? { screen } : {}) });
  }

  async function pictureApp() {
    setProblem(null);
    const wanted: { width: number; height: number }[] = PREVIEW_SIZES.filter((s) => sizes.includes(s.id)).map(
      ({ width, height }) => ({ width, height }),
    );
    if (sizes.includes("custom")) {
      const width = Number(custom.width);
      const height = Number(custom.height);
      const fits = (n: number) => Number.isInteger(n) && n >= PICTURE_MIN_SIDE && n <= PICTURE_MAX_SIDE;
      if (!fits(width) || !fits(height))
        return setProblem(`A size is ${PICTURE_MIN_SIDE} to ${PICTURE_MAX_SIDE} pixels each way.`);
      wanted.push({ width, height });
    }
    if (!app || wanted.length === 0) return setProblem("Choose an app and at least one size.");
    queue.current = wanted.map((s) => ({ type: "app.picture", app, ...s }));
    await next();
  }

  async function part(p: Part) {
    const c = coming.current;
    if (!c) return;
    c.parts.set(p.part, p);
    if (c.parts.size < p.parts) return;
    const bytes = await joinFileParts(c.parts);
    if (coming.current !== c) return;
    coming.current = null;
    if (!bytes) return stop("The picture didn't arrive whole. Try again.");
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/jpeg" }));
    keep({ id: c.event.pictureId, label: c.event.label, takenAt: c.event.takenAt, url });
    await next();
  }

  function hear(event: RemoteEvent): boolean {
    if (event.type === "screens") {
      setScreens(event.screens);
      setApps(event.apps);
      setApp((a) => a || event.apps[0]?.id || "");
      return true;
    }
    if (event.type === "picture") {
      if (event.commandId === waiting.current) {
        waiting.current = null;
        coming.current = { event, parts: new Map() };
      }
      return true;
    }
    if (event.type === "filePart" && coming.current?.event.pictureId === event.fileId) {
      void part(event);
      return true;
    }
    if (event.type === "done" && !event.ok && event.commandId === waiting.current) {
      if (/second-factor/.test(event.error)) proofRef.current = null;
      stop(event.error);
      return true;
    }
    return false;
  }
  // The page always calls the latest one.
  const latest = useRef(hear);
  useEffect(() => {
    latest.current = hear;
  });
  useEffect(() => {
    listen((event) => latest.current(event));
    return () => {
      listen(null);
      if (timer.current) clearTimeout(timer.current);
      for (const p of shownNow.current) URL.revokeObjectURL(p.url);
      shownNow.current = [];
    };
  }, [listen]);

  // Which screens and apps there are, once the laptop can say, and again when the switch changes.
  const askNow = useRef(ask);
  useEffect(() => {
    askNow.current = ask;
  });
  const ready = !!offer && laptop.online;
  const switchedOn = offer?.on === true;
  useEffect(() => {
    if (ready) void askNow.current({ type: "screen.list" });
  }, [ready, switchedOn]);

  if (offer === undefined) return null;
  const busy = !!doing;
  const chip = (id: string, label: string) => (
    <label key={id} className="flex items-center gap-2 rounded-[8px] border border-[#e6e6e6] px-3 py-2 text-sm">
      <input
        type="checkbox"
        checked={sizes.includes(id)}
        onChange={(e) => setSizes((all) => (e.target.checked ? [...all, id] : all.filter((x) => x !== id)))}
      />
      {label}
    </label>
  );
  return (
    <section className="flex flex-col gap-3 border-t border-[#e6e6e6] pt-6">
      <h2 className="text-lg font-medium">Pictures</h2>
      {offer === null ? (
        <p className="text-sm text-[#6b6b6b]">Update Titan117 on {laptop.name} to see pictures from it here.</p>
      ) : !laptop.online ? (
        <p className="text-sm text-[#6b6b6b]">
          {laptop.name} is off, asleep or not connected. Pictures can be taken only while it&apos;s on.
        </p>
      ) : (
        <>
          <p className="text-sm text-[#6b6b6b]">
            Free, and kept only on {laptop.name}: this page shows them and forgets them when it closes.
          </p>

          <h3 className="font-medium">The screen</h3>
          {!offer.on ? (
            <p className="text-sm text-[#6b6b6b]">
              Off. To see {laptop.name}&apos;s screen here, open Remote control in Titan117 on it and switch on &quot;Let my
              paired devices see this screen&quot;.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {screens.length > 1 && (
                <select
                  aria-label="Which screen"
                  value={screen}
                  onChange={(e) => setScreen(e.target.value)}
                  className="h-11 rounded-[10px] border border-[#e6e6e6] px-3"
                >
                  <option value="">Main screen</option>
                  {screens.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                className="h-11 rounded-[10px] bg-grad px-5 font-medium text-white hover:brightness-[1.06] disabled:opacity-60"
                disabled={busy}
                onClick={() => void seeScreen()}
              >
                See the screen
              </button>
              <span className="text-xs text-[#6b6b6b]">
                Asks for your second factor, then works for ten minutes. {laptop.name} shows a notification each time.
              </span>
            </div>
          )}

          <h3 className="font-medium">An app at different sizes</h3>
          {apps === null ? (
            <p className="text-sm text-[#6b6b6b]">Asking {laptop.name} for its apps…</p>
          ) : apps.length === 0 ? (
            <p className="text-sm text-[#6b6b6b]">No apps yet. Ask Titan to build one, then picture it here.</p>
          ) : (
            <>
              <select
                aria-label="Which app"
                value={app}
                onChange={(e) => setApp(e.target.value)}
                className="h-11 rounded-[10px] border border-[#e6e6e6] px-3"
              >
                {apps.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
              <div className="flex flex-wrap gap-2">
                {PREVIEW_SIZES.map((s) => chip(s.id, `${s.label} ${s.width}×${s.height}`))}
                {chip("custom", "Another size")}
              </div>
              {sizes.includes("custom") && (
                <div className="flex items-center gap-2 text-sm">
                  <input
                    aria-label="Width in pixels"
                    inputMode="numeric"
                    placeholder="Width"
                    value={custom.width}
                    onChange={(e) => setCustom((c) => ({ ...c, width: e.target.value.replace(/\D/g, "") }))}
                    className="h-10 w-24 rounded-[8px] border border-[#e6e6e6] px-2"
                  />
                  ×
                  <input
                    aria-label="Height in pixels"
                    inputMode="numeric"
                    placeholder="Height"
                    value={custom.height}
                    onChange={(e) => setCustom((c) => ({ ...c, height: e.target.value.replace(/\D/g, "") }))}
                    className="h-10 w-24 rounded-[8px] border border-[#e6e6e6] px-2"
                  />
                </div>
              )}
              <button
                className="h-11 self-start rounded-[10px] bg-grad px-5 font-medium text-white hover:brightness-[1.06] disabled:opacity-60"
                disabled={busy}
                onClick={() => void pictureApp()}
              >
                Take pictures
              </button>
            </>
          )}

          {doing && (
            <p className="flex items-center gap-3 text-sm text-[#6b6b6b]" role="status">
              {doing}
              <button className="underline hover:text-accent-deep" onClick={() => stop()}>
                Stop
              </button>
            </p>
          )}
          {problem && (
            <p className="text-sm text-danger" role="alert">
              {problem}
            </p>
          )}
          {pictures.map((p) => (
            <figure key={p.id} className="flex flex-col gap-2 rounded-xl border border-[#e6e6e6] p-3">
              <button onClick={() => setBig((b) => (b === p.id ? null : p.id))} aria-label={`Show ${p.label} larger`}>
                {/* eslint-disable-next-line @next/next/no-img-element -- a local address, opened in this browser only */}
                <img
                  src={p.url}
                  alt={p.label}
                  className={`${big === p.id ? "max-h-none" : "max-h-[60vh]"} w-full rounded-lg object-contain`}
                />
              </button>
              <figcaption className="text-xs text-[#6b6b6b]">
                {p.label}, {new Date(p.takenAt).toLocaleTimeString()}
              </figcaption>
            </figure>
          ))}
        </>
      )}
    </section>
  );
}
