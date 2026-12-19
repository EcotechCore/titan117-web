"use client";

/**
 * Joining a team from an invite link (decisions §68.5). The code is after
 * `#`, so it never reaches a server or its logs; this page reads it, shows
 * the team and role, and joins under the name the person chooses.
 */
import { api } from "@titan117/backend/api";
import { INVITE_CODE_PATTERN, TEAM_ROLE_LABELS } from "@titan117/shared";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { ArrowRight, CircleAlert, Link2Off, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";

import { CenterCard, IconTile } from "@/components/app/v3";

function onHashChange(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

export default function JoinPage() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const ensureUser = useMutation(api.users.ensureUser);
  const [ready, setReady] = useState(false);
  // null on the server, where there is no hash; "" for a missing or malformed code.
  const hash = useSyncExternalStore(onHashChange, () => window.location.hash.slice(1), () => null);
  const code = hash === null ? null : INVITE_CODE_PATTERN.test(hash) ? hash : "";
  useEffect(() => {
    if (isAuthenticated) ensureUser().then(() => setReady(true));
  }, [isAuthenticated, ensureUser]);
  const info = useQuery(api.teams.inviteInfo, ready && code ? { code } : "skip");
  const join = useAction(api.teams.join);
  const router = useRouter();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  let body;
  if (isLoading || code === null || (code && info === undefined)) body = <p className="v3-muted">Loading…</p>;
  else if (!code || !info)
    body = (
      <>
        <IconTile icon={Link2Off} />
        <h1 className="v3-title">This invite doesn&apos;t work</h1>
        <p className="v3-muted">It was used already, cancelled, or more than a week old. Ask for a new one.</p>
      </>
    );
  else if (info.already)
    body = (
      <>
        <IconTile icon={Users} />
        <h1 className="v3-title">You&apos;re already in {info.team}</h1>
        <Link href="/team" className="v3-btn v3-btn-secondary mt-2">
          Open your teams
          <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
        </Link>
      </>
    );
  else
    body = (
      <form
        className="flex w-full flex-col items-center gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            await join({ code, name });
            router.push("/team");
          } catch (err) {
            const c = err instanceof ConvexError ? String(err.data) : "";
            setError(c === "PAYMENT_REQUIRED" ? "The team's plan isn't active right now." : "That didn't work. Ask for a new invite.");
          }
        }}
      >
        <IconTile icon={Users} />
        <h1 className="v3-title">Join {info.team}</h1>
        <p className="v3-muted">
          As {TEAM_ROLE_LABELS[info.role].name.toLowerCase()}: {TEAM_ROLE_LABELS[info.role].what.toLowerCase()}. The team&apos;s plan
          covers your seat.
        </p>
        <label className="mt-2 flex w-full flex-col gap-1.5 text-left text-[13px] font-medium">
          Your name in this team
          <input
            className="v3-input w-full font-normal"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            required
          />
        </label>
        <button className="v3-btn v3-btn-primary v3-btn-lg w-full">Join the team</button>
        {error && (
          <p role="alert" className="v3-alert w-full">
            <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
            {error}
          </p>
        )}
      </form>
    );

  return <CenterCard>{isAuthenticated || isLoading ? body : <p className="v3-muted">Sign in to join.</p>}</CenterCard>;
}
