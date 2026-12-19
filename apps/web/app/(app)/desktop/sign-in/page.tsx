"use client";

/**
 * Desktop sign-in, step 2 (convex/devices.ts): the Titan117 app on this
 * laptop opened this page with its PKCE challenge and the port it listens on.
 * After the user confirms, the one-time code goes back to the app at
 * 127.0.0.1 only (RFC 8252's loopback redirect), never to another host.
 */
import { api } from "@titan117/backend/api";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { CircleAlert, CircleCheck, Laptop, Link2Off, LogOut, MonitorSmartphone } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { CenterCard, IconTile } from "@/components/app/v3";

function validParams(params: URLSearchParams) {
  const challenge = params.get("challenge") ?? "";
  const state = params.get("state") ?? "";
  const port = Number(params.get("port"));
  const name = (params.get("name") ?? "").slice(0, 60);
  // The app install's fingerprint (its ID never leaves the laptop): the same install signing in again replaces itself.
  const install = params.get("install") ?? "";
  const ok =
    /^[A-Za-z0-9_-]{43}$/.test(challenge) &&
    /^[A-Za-z0-9_-]{16,128}$/.test(state) &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535;
  return ok
    ? {
        challenge,
        state,
        port,
        name: name || "Desktop",
        install: /^[A-Za-z0-9_-]{43}$/.test(install) ? install : undefined,
      }
    : null;
}

function SignIn() {
  const params = useSearchParams();
  const request = validParams(params);
  const { isAuthenticated } = useConvexAuth();
  const ensureUser = useMutation(api.users.ensureUser);
  const startSignIn = useAction(api.devices.startSignIn);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<"ask" | "working" | "done" | "error" | "limit">("ask");
  // At the plan's device limit: the devices, to sign one out here and try again.
  const devices = useQuery(api.devices.list, ready && status === "limit" ? {} : "skip");
  const revoke = useMutation(api.devices.revoke);

  useEffect(() => {
    if (isAuthenticated) ensureUser().then(() => setReady(true));
  }, [isAuthenticated, ensureUser]);

  async function approve() {
    if (!request) return;
    setStatus("working");
    try {
      const { code } = await startSignIn({
        challenge: request.challenge,
        name: request.name,
        ...(request.install ? { install: request.install } : {}),
      });
      const back = new URL(`http://127.0.0.1:${request.port}/callback`);
      back.searchParams.set("code", code);
      back.searchParams.set("state", request.state);
      setStatus("done");
      window.location.assign(back.toString());
    } catch (error) {
      setStatus(error instanceof ConvexError && error.data === "DEVICE_LIMIT" ? "limit" : "error");
    }
  }

  return (
    <CenterCard>
      {!request ? (
        <>
          <IconTile icon={Link2Off} />
          <h1 className="v3-title">This sign-in link isn&apos;t valid</h1>
          <p className="v3-muted">Start again from Sign in in the Titan117 app.</p>
        </>
      ) : status === "done" ? (
        <>
          <IconTile icon={CircleCheck} />
          <h1 className="v3-title">You&apos;re signed in</h1>
          <p className="v3-muted">Go back to the Titan117 app. You can close this tab.</p>
        </>
      ) : status === "limit" ? (
        <>
          <IconTile icon={MonitorSmartphone} />
          <h1 className="v3-title">Your plan&apos;s devices are all signed in</h1>
          <p className="v3-muted">
            Sign one of them out to sign in on <strong className="font-semibold text-[var(--v3-ink)]">{request.name}</strong>. A
            device you sign out stops working until it signs in again.
          </p>
          <ul className="flex w-full flex-col gap-2 text-left">
            {(devices ?? []).map((d) => (
              <li key={d.id} className="v3-card flex items-center gap-3 px-3 py-2.5">
                <IconTile icon={Laptop} size={32} />
                <span className="min-w-0 flex-1">
                  <strong className="block truncate font-medium">{d.name}</strong>
                  <span className="v3-faint block text-[12px]">
                    {d.lastSeenAt ? `Last seen ${new Date(d.lastSeenAt).toLocaleString()}` : "Not seen yet"}
                  </span>
                </span>
                <button className="v3-btn v3-btn-secondary h-8 px-3 text-[13px]" onClick={() => void revoke({ deviceId: d.id })}>
                  <LogOut size={16} strokeWidth={1.75} aria-hidden="true" />
                  Sign out
                </button>
              </li>
            ))}
          </ul>
          <button className="v3-btn v3-btn-primary v3-btn-lg w-full" onClick={approve}>
            Try again
          </button>
        </>
      ) : (
        <>
          <IconTile icon={Laptop} />
          <h1 className="v3-title">Sign in to the Titan117 app?</h1>
          <p className="v3-muted">
            The app on <strong className="font-semibold text-[var(--v3-ink)]">{request.name}</strong> asked to sign in to your
            account. Only continue if you just clicked Sign in in the app on this computer.
          </p>
          {status === "error" && (
            <p role="alert" className="v3-alert w-full">
              <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
              Something went wrong. Start again from the app.
            </p>
          )}
          <button
            className="v3-btn v3-btn-primary v3-btn-lg mt-2 w-full"
            disabled={!ready || status === "working"}
            onClick={approve}
          >
            {status === "working" ? "Signing in…" : "Sign in to the app"}
          </button>
        </>
      )}
    </CenterCard>
  );
}

export default function DesktopSignInPage() {
  return (
    <Suspense>
      <SignIn />
    </Suspense>
  );
}
