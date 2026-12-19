"use client";

/**
 * Pair this browser or phone with a laptop (decisions §64.6). The laptop's QR
 * leads here with the pairing id and the laptop's public key in the address's
 * fragment, which never reaches a server. This browser makes its own key,
 * sends only the public half (with a fresh second factor), and both screens
 * show the same 6-character code; the laptop trusts this browser only when
 * the user clicks Allow there.
 */
import { useAuth, useReverification } from "@clerk/nextjs";
import { api } from "@titan117/backend/api";
import type { Id } from "@titan117/backend/dataModel";
import { PUBLIC_KEY_PATTERN, pairingCode } from "@titan117/shared";
import { useAction, useConvexAuth, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { CircleAlert, CircleCheck, CircleX, Globe, KeyRound, Link2Off, ShieldAlert, Smartphone } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { CenterCard, IconTile } from "@/components/app/v3";
import { browserCanPair, browserName, ensureDeviceKey, isPhone, needsSecondFactor, trustLaptop } from "@/lib/remote-keys";

const noop = () => () => {};
function subscribeHash(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function readFragment() {
  if (typeof window === "undefined") return null;
  const f = new URLSearchParams(window.location.hash.slice(1));
  const p = f.get("p") ?? "";
  const k = f.get("k") ?? "";
  const n = (f.get("n") ?? "your laptop").slice(0, 60);
  return /^[a-z0-9]{10,64}$/i.test(p) && PUBLIC_KEY_PATTERN.test(k) ? { pairingId: p, laptopKey: k, laptopName: n } : null;
}

export default function Pair() {
  // The fragment and the browser exist only in the browser; the server renders nothing here.
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash, () => null);
  const loaded = hash !== null;
  const link = useMemo(() => (hash === null ? null : readFragment()), [hash]);
  const phone = useSyncExternalStore(noop, isPhone, () => false);
  const { isAuthenticated } = useConvexAuth();
  const { getToken } = useAuth();
  const claim = useAction(api.remote.claimPairing);
  const [step, setStep] = useState<"ask" | "working" | "code" | "done" | "refused" | "error" | "unsupported" | "limit">("ask");
  const [code, setCode] = useState<string | null>(null);
  const status = useQuery(
    api.remote.pairingStatus,
    isAuthenticated && link && step === "code" ? { pairingId: link.pairingId as Id<"pairings"> } : "skip",
  );

  useEffect(() => {
    void browserCanPair().then((ok) => !ok && setStep("unsupported"));
  }, []);

  useEffect(() => {
    if (!link || step !== "code" || !status) return;
    if (status.status === "confirmed") {
      void trustLaptop({ publicKey: link.laptopKey, name: link.laptopName, pairedAt: Date.now() }).then(() => setStep("done"));
    }
  }, [status, step, link]);
  const refused = step === "code" && !!status && ["refused", "expired", "gone"].includes(status.status);

  const send = useReverification(async () => {
    const key = await ensureDeviceKey();
    const sessionToken = await getToken({ skipCache: true });
    if (!sessionToken || !link) throw new Error("Not signed in.");
    try {
      const result = await claim({
        pairingId: link.pairingId as Id<"pairings">,
        publicKey: key.publicKey,
        name: browserName(),
        kind: isPhone() ? "phone" : "browser",
        sessionToken,
      });
      return { ok: true as const, laptopKey: result.laptopKey, publicKey: key.publicKey };
    } catch (error) {
      if (error instanceof ConvexError && error.data === "FORBIDDEN") return needsSecondFactor();
      throw error;
    }
  });

  async function pair() {
    setStep("working");
    try {
      const result = await send();
      if (!result || !("ok" in result)) return setStep("error");
      // The key Convex returned must be the one in the QR: otherwise someone swapped it.
      if (result.laptopKey !== link!.laptopKey) return setStep("error");
      setCode(await pairingCode(link!.laptopKey, result.publicKey));
      setStep("code");
    } catch (error) {
      setStep(error instanceof ConvexError && error.data === "DEVICE_LIMIT" ? "limit" : "error");
    }
  }

  return (
    <CenterCard>
      {!loaded ? null : !link ? (
        <>
          <IconTile icon={Link2Off} />
          <h1 className="v3-title">This pairing link isn&apos;t valid</h1>
          <p className="v3-muted">On the laptop, open Remote control and choose Pair a phone or browser.</p>
        </>
      ) : step === "unsupported" ? (
        <>
          <IconTile icon={ShieldAlert} />
          <h1 className="v3-title">This browser can&apos;t keep a key safely</h1>
          <p className="v3-muted">Use a current Edge, Chrome, Safari or Firefox, not a private window.</p>
        </>
      ) : step === "code" && !refused ? (
        <>
          <IconTile icon={KeyRound} />
          <h1 className="v3-title">Check the code on your laptop</h1>
          <p className="v3-card w-full px-4 py-3 font-mono text-[24px] font-semibold tracking-[.16em] text-[var(--v3-link)]">
            {code}
          </p>
          <p className="v3-muted">
            {link.laptopName} shows a code too. If it&apos;s the same, click Allow there. If it isn&apos;t, click Don&apos;t
            allow.
          </p>
        </>
      ) : step === "done" ? (
        <>
          <IconTile icon={CircleCheck} />
          <h1 className="v3-title">Paired with {link.laptopName}</h1>
          <p className="v3-muted">Only this browser and your laptop can read what you send each other.</p>
          <Link href="/remote" className="v3-btn v3-btn-primary v3-btn-lg mt-2 w-full">
            Open Remote control
          </Link>
        </>
      ) : step === "refused" || refused ? (
        <>
          <IconTile icon={CircleX} />
          <h1 className="v3-title">Not paired</h1>
          <p className="v3-muted">The laptop didn&apos;t allow it, or the link ran out. Start again on the laptop.</p>
        </>
      ) : (
        <>
          <IconTile icon={phone ? Smartphone : Globe} />
          <h1 className="v3-title">
            Pair this {phone ? "phone" : "browser"} with {link.laptopName}?
          </h1>
          <p className="v3-muted">
            You&apos;ll be able to start tasks there and answer its approvals from here. To make sure it&apos;s you,
            confirm with your second factor.
          </p>
          {step === "error" && (
            <p className="v3-alert w-full" role="alert">
              <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
              That didn&apos;t work. Your account needs two-factor sign-in, and the link works once for five minutes.
            </p>
          )}
          {step === "limit" && (
            <p className="v3-alert w-full" role="alert">
              <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
              Your plan&apos;s devices are all paired. Remove one on the laptop first.
            </p>
          )}
          <button
            className="v3-btn v3-btn-primary v3-btn-lg mt-2 w-full"
            disabled={step === "working" || !isAuthenticated}
            onClick={() => void pair()}
          >
            {step === "working" ? "Pairing…" : "Pair"}
          </button>
        </>
      )}
    </CenterCard>
  );
}
