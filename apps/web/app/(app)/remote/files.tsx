"use client";

/**
 * Getting the user's own files from a paired laptop (decisions §75): search,
 * open, save. Files come sealed to this browser in parts and are put together
 * and shown only here; nothing is kept when the page closes. A secret file
 * asks for a second factor each time, is shown for a minute, and saving it is
 * a second question.
 */
import {
  FETCH_MAX_FILE_BYTES,
  FILE_PARTS_AT_ONCE,
  joinFileParts,
  type RemoteCommand,
  type RemoteEvent,
  type RemoteFile,
} from "@titan117/shared";
import { useEffect, useRef, useState } from "react";

type Part = Extract<RemoteEvent, { type: "filePart" }>;
type FileCommand = Extract<RemoteCommand, { type: "file.find" | "file.get" }>;

/** Longest wait for the laptop's next answer. It looks every 3 to 15 seconds. */
const WAIT_MS = 45_000;
const SECRET_SHOWN_S = 60;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const PICTURES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

interface Opened {
  name: string;
  secret: boolean;
  bytes: Uint8Array;
  text: string | null;
  /** A picture or a PDF, as a local address. Never HTML or SVG: they could run scripts as this site. */
  picture: string | null;
  pdf: string | null;
}

function show(name: string, secret: boolean, bytes: Uint8Array): Opened {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const url = (type: string) => URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const base = { name, secret, bytes, text: null, picture: null, pdf: null };
  if (!secret && PICTURES[ext]) return { ...base, picture: url(PICTURES[ext]) };
  if (!secret && ext === "pdf") return { ...base, pdf: url("application/pdf") };
  if (bytes.length > MAX_TEXT_BYTES || bytes.includes(0)) return base;
  try {
    return { ...base, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return base;
  }
}

function close(opened: Opened | null) {
  if (opened?.picture) URL.revokeObjectURL(opened.picture);
  if (opened?.pdf) URL.revokeObjectURL(opened.pdf);
  opened?.bytes.fill(0);
}

const stillGood = (proof: { expiresAt: number }) => proof.expiresAt > Date.now() + 15_000;

function save({ name, bytes }: Opened) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function fileSize(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function GetFiles({
  laptop,
  offer,
  ask,
  prove,
  listen,
}: {
  laptop: { name: string; online: boolean };
  /** Undefined until the laptop said; null from a laptop that can't do this yet. */
  offer: { on: boolean; secrets: boolean } | null | undefined;
  /** Sends a command; its id, or null when it couldn't be sent. */
  ask: (command: FileCommand) => Promise<string | null>;
  /** A proof to look through files, or for one secret file. A text is what went wrong. */
  prove: (secretFile?: string) => Promise<{ proof: string; expiresAt: number } | string>;
  /** Hears events; returns true for one that was for this panel. */
  listen: (listener: ((event: RemoteEvent) => boolean) | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [secret, setSecret] = useState(false);
  const [found, setFound] = useState<{ files: RemoteFile[]; more: boolean; secret: boolean } | null>(null);
  const [doing, setDoing] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [warn, setWarn] = useState<RemoteFile | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [left, setLeft] = useState(SECRET_SHOWN_S);

  const reading = useRef<{ proof: string; expiresAt: number } | null>(null);
  const waiting = useRef<string | null>(null);
  const getting = useRef<{ file: RemoteFile; proof: string; parts: Map<number, Part> } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedNow = useRef<Opened | null>(null);

  function stop(text: string | null = null) {
    if (timer.current) clearTimeout(timer.current);
    waiting.current = null;
    getting.current = null;
    setDoing(null);
    if (text) setProblem(text);
  }
  function wait() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(
      () => stop(`${laptop.name} didn't answer. It may be asleep or offline: files can be fetched only while it's on.`),
      WAIT_MS,
    );
  }
  function setShown(next: Opened | null) {
    close(openedNow.current);
    openedNow.current = next;
    setLeft(SECRET_SHOWN_S);
    setOpened(next);
  }

  async function readProof(): Promise<string | null> {
    const known = reading.current;
    if (known && stillGood(known)) return known.proof;
    const got = await prove();
    if (typeof got === "string") {
      stop(got);
      return null;
    }
    reading.current = got;
    return got.proof;
  }
  async function sendAsk(command: FileCommand) {
    wait();
    const id = await ask(command);
    if (!id) return stop();
    waiting.current = id;
  }

  async function search() {
    setProblem(null);
    setWarn(null);
    setFound(null);
    setShown(null);
    setDoing("Searching…");
    const proof = await readProof();
    if (proof) await sendAsk({ type: "file.find", query: query.trim(), proof, ...(secret ? { secret: true as const } : {}) });
  }
  async function openFile(file: RemoteFile, isSecret: boolean) {
    setProblem(null);
    setWarn(null);
    if (!isSecret && file.size > FETCH_MAX_FILE_BYTES) return setProblem("Files up to 20 MB can be opened here.");
    setShown(null);
    setDoing(`Getting ${file.name}…`);
    let proof: string | null;
    if (isSecret) {
      const got = await prove(file.id);
      if (typeof got === "string") return stop(got);
      proof = got.proof;
      // Its id works once, and it stays in no list.
      setFound(null);
    } else proof = await readProof();
    if (!proof) return;
    getting.current = { file, proof, parts: new Map() };
    await sendAsk({ type: "file.get", fileId: file.id, from: 0, proof });
  }

  async function part(p: Part) {
    const g = getting.current;
    if (!g || g.file.id !== p.fileId) return;
    g.parts.set(p.part, p);
    wait();
    setDoing(`Getting ${p.name}… ${Math.round((100 * g.parts.size) / p.parts)}%`);
    if (g.parts.size === p.parts) {
      const bytes = await joinFileParts(g.parts);
      // Stopped, or another file asked for, meanwhile.
      if (getting.current !== g) return;
      stop(bytes ? null : "The file didn't arrive whole. Try again.");
      if (bytes) setShown(show(p.name, p.secret, bytes));
    } else if (g.parts.size % FILE_PARTS_AT_ONCE === 0)
      await sendAsk({ type: "file.get", fileId: p.fileId, from: g.parts.size, proof: g.proof });
  }

  function hear(event: RemoteEvent): boolean {
    if (event.type === "filePart") {
      void part(event);
      return true;
    }
    if (event.type === "files") {
      if (event.commandId === waiting.current) {
        stop();
        setFound({ files: event.files, more: event.more, secret: event.secret });
      }
      return true;
    }
    if (event.type === "done" && !event.ok && event.commandId === waiting.current) {
      reading.current = null;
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
      close(openedNow.current);
    };
  }, [listen]);

  // A secret file is shown for a minute, and goes when the page is left.
  const secretOpen = opened?.secret === true;
  useEffect(() => {
    if (!secretOpen) return;
    const hide = () => {
      close(openedNow.current);
      openedNow.current = null;
      setOpened(null);
    };
    const until = Date.now() + SECRET_SHOWN_S * 1000;
    const tick = setInterval(() => {
      const s = Math.ceil((until - Date.now()) / 1000);
      setLeft(s);
      if (s <= 0) hide();
    }, 500);
    const away = () => {
      if (document.hidden) hide();
    };
    document.addEventListener("visibilitychange", away);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", away);
    };
  }, [secretOpen]);

  if (offer === undefined) return null;
  return (
    <section className="flex flex-col gap-3 border-t border-[#e6e6e6] pt-6">
      <h2 className="text-lg font-medium">My files</h2>
      {offer === null ? (
        <p className="text-sm text-[#6b6b6b]">Update Titan117 on {laptop.name} to get files from it here.</p>
      ) : !offer.on ? (
        <p className="text-sm text-[#6b6b6b]">
          Off. To get a file from {laptop.name} here, open Remote control in Titan117 on it and switch on &quot;Let my paired
          devices get files&quot;.
        </p>
      ) : !laptop.online ? (
        <p className="text-sm text-[#6b6b6b]">
          {laptop.name} is off, asleep or not connected. Files can be fetched only while it&apos;s on.
        </p>
      ) : (
        <>
          <form
            className="flex flex-wrap items-center gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (query.trim().length >= 2 && !doing) void search();
            }}
          >
            <input
              aria-label={secret ? "Exact name of the secret file" : "Words in the file's name"}
              maxLength={200}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={secret ? "Exact name, such as .env" : "Words in its name, such as invoice march"}
              className="h-11 min-w-0 flex-1 rounded-[10px] border border-[#e6e6e6] px-3 focus:border-accent focus:outline-none"
            />
            <button
              type="submit"
              className="h-11 rounded-[10px] bg-grad px-5 font-medium text-white hover:brightness-[1.06] disabled:opacity-60"
              disabled={!!doing || query.trim().length < 2}
            >
              Search
            </button>
          </form>
          {offer.secrets && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={secret}
                onChange={(e) => {
                  setSecret(e.target.checked);
                  setFound(null);
                  setWarn(null);
                }}
              />
              A secret file (a password, a key or a .env file)
            </label>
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
          {found && found.files.length === 0 && (
            <p className="text-sm text-[#6b6b6b]">
              {found.secret ? "No secret file with exactly that name in the places you chose." : "Nothing found in the places you chose."}
            </p>
          )}
          {found?.files.map((f) => (
            <button
              key={f.id}
              disabled={!!doing}
              className="flex items-center justify-between gap-3 rounded-lg border border-[#e6e6e6] px-4 py-3 text-left hover:border-accent disabled:opacity-60"
              onClick={() => {
                if (found.secret) setWarn(f);
                else void openFile(f, false);
              }}
            >
              <span className="min-w-0">
                <span className="block break-words">{f.name}</span>
                <span className="block break-words text-xs text-[#6b6b6b]">{f.folder}</span>
              </span>
              <span className="shrink-0 text-right text-xs text-[#6b6b6b]">
                {fileSize(f.size)}
                <br />
                {new Date(f.modifiedAt).toLocaleDateString()}
              </span>
            </button>
          ))}
          {found?.more && <p className="text-sm text-[#6b6b6b]">There may be more. Add a word to narrow it down.</p>}
          {warn && (
            <div className="flex flex-col gap-3 rounded-xl border border-accent p-4" role="alertdialog" aria-label={`Open ${warn.name}?`}>
              <p className="font-medium">Open {warn.name}?</p>
              <p className="text-sm">
                Anyone with this file may get into your accounts. It will be on this device after you open it. Change the key
                if you think someone saw it.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  className="h-9 rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06]"
                  onClick={() => void openFile(warn, true)}
                >
                  Open with your second factor
                </button>
                <button className="h-9 rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent" onClick={() => setWarn(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {opened && (
            <div className="flex flex-col gap-3 rounded-xl border border-[#e6e6e6] p-4">
              <p className="break-words font-medium">{opened.name}</p>
              {opened.secret && <p className="text-sm text-[#6b6b6b]">Closes in {Math.max(0, left)} seconds.</p>}
              {opened.picture && (
                // eslint-disable-next-line @next/next/no-img-element -- a local address, opened in this browser only
                <img src={opened.picture} alt={opened.name} className="max-h-[70vh] self-start rounded-lg object-contain" />
              )}
              {opened.text !== null && (
                <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[#f5f5f5] p-3 text-sm">
                  {opened.text}
                </pre>
              )}
              {opened.text === null && !opened.picture && !opened.pdf && (
                <p className="text-sm text-[#6b6b6b]">This kind of file can&apos;t be shown here. Save it to open it.</p>
              )}
              <div className="flex flex-wrap gap-2">
                {opened.pdf && (
                  <a
                    href={opened.pdf}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-9 items-center rounded-[8px] bg-grad px-4 text-sm font-medium text-white hover:brightness-[1.06]"
                  >
                    Open
                  </a>
                )}
                <button
                  className="h-9 rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent"
                  onClick={() => {
                    if (
                      opened.secret &&
                      !window.confirm(`Save ${opened.name} on this device? It stays there until you delete it, and anyone who can open this device can read it.`)
                    )
                      return;
                    save(opened);
                  }}
                >
                  Save
                </button>
                <button className="h-9 rounded-[8px] border border-[#e6e6e6] px-4 text-sm hover:border-accent" onClick={() => setShown(null)}>
                  Close
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
