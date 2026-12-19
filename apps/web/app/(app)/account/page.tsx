"use client";

import { UserButton } from "@clerk/nextjs";
import { api } from "@titan117/backend/api";
import { PLAN_IDS, PLANS, TOPUPS, type BillingInterval, type PlanId, type TopupId } from "@titan117/shared";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import {
  BadgeCheck,
  CircleAlert,
  CircleCheck,
  Coins,
  ExternalLink,
  Info,
  Laptop,
  LogOut,
  type LucideIcon,
  MonitorSmartphone,
  Plus,
  ReceiptText,
  Trash2,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { IconTile } from "@/components/app/v3";

// Prices as in pricing.md; Stripe charges what its prices say, these are labels.
const PRICE: Record<PlanId, Record<BillingInterval, number>> = {
  starter: { month: 15, year: 150 },
  pro: { month: 25, year: 250 },
  max: { month: 50, year: 500 },
  // Per seat; to be confirmed by the owner (decisions §68.6).
  team: { month: 20, year: 200 },
  agency: { month: 30, year: 300 },
};
const TOPUP_PRICE: Record<TopupId, number> = { topup_1000: 10, topup_2500: 25, topup_5000: 50 };

const REASONS: Record<string, string> = {
  monthly: "Monthly credits",
  upgrade: "Upgrade",
  topup: "Top-up",
  overrun: "Repaid from an earlier call",
  usage: "Cloud usage",
  expired: "Expired",
};

const date = (ms: number | null) =>
  ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";

function errorText(error: unknown) {
  const code = error instanceof ConvexError ? String(error.data) : "";
  if (code === "ALREADY_SUBSCRIBED") return "You already have a plan. Change it from Manage billing.";
  if (code === "PAYMENT_REQUIRED") return "Top-ups need an active plan.";
  if (code === "FORBIDDEN") return "Choose a number of seats the plan allows.";
  return "Something went wrong talking to our payment provider. Please try again.";
}

function Account() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const ensureUser = useMutation(api.users.ensureUser);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (isAuthenticated) ensureUser().then(() => setReady(true));
  }, [isAuthenticated, ensureUser]);
  const summary = useQuery(api.billing.summary, ready ? {} : "skip");
  const devices = useQuery(api.devices.list, ready ? {} : "skip");
  const revoke = useMutation(api.devices.revoke);
  const deletion = useQuery(api.account.deletionStatus, ready ? {} : "skip");
  const requestDeletion = useAction(api.account.requestDeletion);
  const cancelDeletion = useAction(api.account.cancelDeletion);

  const checkout = useAction(api.billing.checkout);
  const topUp = useAction(api.billing.topUp);
  const portal = useAction(api.billing.portal);
  const [interval, setInterval] = useState<BillingInterval>("month");
  const [seats, setSeats] = useState<Record<string, number>>({ team: PLANS.team.perSeat!.minSeats, agency: PLANS.agency.perSeat!.minSeats });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = useSearchParams();

  async function go(key: string, start: () => Promise<{ url: string }>) {
    setBusy(key);
    setError(null);
    try {
      const { url } = await start();
      if (url) window.location.assign(url);
      else setBusy(null);
    } catch (e) {
      setError(errorText(e));
      setBusy(null);
    }
  }

  if (isLoading || (isAuthenticated && summary === undefined)) {
    return <p className="v3-frame v3-muted p-10 text-center">Loading…</p>;
  }
  if (!isAuthenticated || !summary) {
    return <p className="v3-frame v3-muted p-10 text-center">Sign in to see your account.</p>;
  }

  const notice =
    params.get("checkout") === "success"
      ? "Thanks! Your plan starts as soon as the payment is confirmed, usually within seconds."
      : params.get("topup") === "success"
        ? "Thanks! Your credits arrive as soon as the payment is confirmed."
        : null;

  return (
    <main className="v3-frame px-4 py-6 sm:px-6">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
        <header className="flex flex-wrap items-center justify-between gap-3 px-1">
          <span className="v3-wordmark">TITAN117</span>
          <nav className="flex items-center gap-2 text-[13px]">
            <Link href="/remote" className="v3-btn v3-btn-secondary h-8 px-3 text-[13px]">
              <MonitorSmartphone size={16} strokeWidth={1.75} aria-hidden="true" />
              Remote control
            </Link>
            <Link href="/team" className="v3-btn v3-btn-secondary h-8 px-3 text-[13px]">
              <Users size={16} strokeWidth={1.75} aria-hidden="true" />
              Team
            </Link>
            <span className="ml-1 flex">
              <UserButton />
            </span>
          </nav>
        </header>

        <section className="v3-card px-5 py-6 sm:px-8">
          <h1 className="v3-title">Your account</h1>
          {notice && (
            <p className="v3-note mt-4">
              <CircleCheck size={16} strokeWidth={2} aria-hidden="true" />
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="v3-alert mt-4">
              <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
              {error}
            </p>
          )}

          <div className="mt-6 grid gap-3 sm:grid-cols-3">
            <Stat
              icon={BadgeCheck}
              label="Plan"
              value={
                summary.plan
                  ? (PLANS[summary.plan as PlanId]?.name ?? "Custom") +
                    (summary.seats && PLANS[summary.plan as PlanId]?.perSeat ? ` · ${summary.seats} seats` : "")
                  : summary.team
                    ? "Team seat"
                    : "No plan"
              }
            >
              {summary.plan
                ? summary.cancelAtPeriodEnd
                  ? `Ends ${date(summary.paidUntil)}`
                  : summary.status === "past_due"
                    ? "Payment failed: we're retrying. Check your card in Manage billing."
                    : `Renews ${date(summary.paidUntil)}`
                : summary.team
                  ? `You're on ${summary.team.name}'s plan; its owner pays for your seat.`
                  : "Choose a plan below to use Titan117."}
            </Stat>
            <Stat icon={Coins} label="Credits" value={summary.credits.total.toLocaleString()}>
              {summary.credits.monthly.toLocaleString()} this month · {summary.credits.rollover.toLocaleString()} rolled
              over · {summary.credits.topup.toLocaleString()} top-ups
            </Stat>
            <Stat icon={ReceiptText} label="Billing" value={summary.hasBilling ? "Stripe" : "None yet"}>
              {summary.hasBilling ? (
                <button
                  className="v3-link inline-flex items-center gap-1"
                  disabled={busy !== null}
                  onClick={() => go("portal", () => portal({}))}
                >
                  {busy === "portal" ? "Opening…" : "Manage billing and invoices"}
                  <ExternalLink size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              ) : (
                "Invoices appear here after your first payment."
              )}
            </Stat>
          </div>
        </section>

        {!summary.plan && !summary.team && (
          <section className="v3-card px-5 py-6 sm:px-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="v3-h2">Choose a plan</h2>
              <div className="v3-segment" role="group" aria-label="Billing period">
                {(["month", "year"] as const).map((i) => (
                  <button key={i} aria-pressed={interval === i} onClick={() => setInterval(i)}>
                    {i === "month" ? "Monthly" : "Yearly (2 months free)"}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {PLAN_IDS.map((id) => (
                <div key={id} className="v3-card flex flex-col gap-3 p-5">
                  <h3 className="text-[14px] font-semibold">{PLANS[id].name}</h3>
                  <p className="text-[24px] font-semibold leading-tight tracking-[-0.02em]">
                    €{PRICE[id][interval]}
                    <span className="v3-faint text-[13px] font-normal tracking-normal">
                      {" "}
                      / {PLANS[id].perSeat ? "seat / " : ""}
                      {interval}
                    </span>
                  </p>
                  <p className="v3-muted text-[13px]">
                    {PLANS[id].perSeat
                      ? `${PLANS[id].monthlyCredits.toLocaleString()} credits a month per seat, pooled · ${PLANS[id].devices} devices per person · ${
                          PLANS[id].perSeat!.whiteLabel ? `up to ${PLANS[id].perSeat!.teams} client teams with your brand` : "one team with roles and an audit log"
                        }.`
                      : `${PLANS[id].monthlyCredits.toLocaleString()} credits a month · ${PLANS[id].devices} devices · local models unlimited.`}{" "}
                    Prices before VAT.
                  </p>
                  {PLANS[id].perSeat && (
                    <label className="flex items-center gap-2 text-[13px]">
                      Seats
                      <input
                        type="number"
                        min={PLANS[id].perSeat!.minSeats}
                        max={PLANS[id].perSeat!.maxSeats}
                        value={seats[id]}
                        onChange={(e) => setSeats({ ...seats, [id]: Math.round(Number(e.target.value)) })}
                        className="v3-input h-8 w-20 px-2"
                      />
                    </label>
                  )}
                  <button
                    className="v3-btn v3-btn-primary mt-auto w-full"
                    disabled={busy !== null}
                    onClick={() => go(id, () => checkout({ plan: id, interval, ...(PLANS[id].perSeat ? { seats: seats[id] } : {}) }))}
                  >
                    {busy === id ? "Opening checkout…" : `Choose ${PLANS[id].name}`}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {summary.plan && (
          <section className="v3-card px-5 py-6 sm:px-8">
            <h2 className="v3-h2">Top up credits</h2>
            <p className="v3-muted mt-1 text-[13px]">Top-ups last 12 months and are used after your monthly credits.</p>
            <div className="mt-4 flex flex-wrap gap-2">
              {TOPUPS.map((t) => (
                <button
                  key={t.id}
                  className="v3-btn v3-btn-secondary"
                  disabled={busy !== null}
                  onClick={() => go(t.id, () => topUp({ pack: t.id }))}
                >
                  <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                  {busy === t.id ? "Opening…" : `${t.credits.toLocaleString()} credits · €${TOPUP_PRICE[t.id]}`}
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="v3-card px-5 py-6 sm:px-8">
          <h2 className="v3-h2">Devices</h2>
          <p className="v3-muted mt-1 text-[13px]">
            Computers signed in to the Titan117 app
            {summary.plan && PLANS[summary.plan as PlanId] ? ` (your plan allows ${PLANS[summary.plan as PlanId].devices})` : ""}.
            Signing one out locks the app there the next time it checks in.
          </p>
          {!devices || devices.length === 0 ? (
            <p className="v3-muted mt-4">No devices yet. Download the app and sign in.</p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--v3-line)]">
              {devices.map((d) => (
                <li key={d.id} className="flex items-center gap-3 py-3">
                  <IconTile icon={Laptop} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{d.name}</span>
                    <span className="v3-faint block text-[12px]">
                      signed in {date(d.createdAt)}
                      {d.lastSeenAt ? ` · last seen ${date(d.lastSeenAt)}` : ""}
                    </span>
                  </span>
                  <button
                    className="v3-btn v3-btn-secondary h-8 px-3 text-[13px]"
                    onClick={() => {
                      if (window.confirm(`Sign out ${d.name}? The app there locks until someone signs in again.`))
                        void revoke({ deviceId: d.id });
                    }}
                  >
                    <LogOut size={16} strokeWidth={1.75} aria-hidden="true" />
                    Sign out
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="v3-card px-5 py-6 sm:px-8">
          <h2 className="v3-h2">Credit history</h2>
          {summary.history.length === 0 ? (
            <p className="v3-muted mt-3">Nothing yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--v3-line)]">
              {summary.history.map((h, i) => (
                <li key={i} className="flex justify-between gap-4 py-2.5">
                  <span>
                    {REASONS[h.reason] ?? h.reason}
                    <span className="v3-faint ml-2 text-[12px]">{date(h.at)}</span>
                  </span>
                  <span className={`font-mono text-[13px] ${h.amount > 0 ? "text-[var(--v3-link)]" : ""}`}>
                    {h.amount > 0 ? "+" : ""}
                    {h.amount.toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="v3-card px-5 py-6 sm:px-8">
          <h2 className="v3-h2">Delete account</h2>
          {deletion?.deleteAfter ? (
            <>
              <p className="v3-note mt-3">
                <Info size={16} strokeWidth={2} aria-hidden="true" />
                <span>
                  Your account will be deleted on {date(deletion.deleteAfter)}, with its plan, credits and devices. Your plan
                  won&apos;t renew; it works until the end of the period you paid for. Invoices stay with Stripe, as the law
                  requires. Your files on your computers are never touched.
                </span>
              </p>
              <button
                className="v3-btn v3-btn-primary mt-4"
                disabled={busy !== null}
                onClick={() => go("cancel-deletion", async () => (await cancelDeletion({}), { url: "" }))}
              >
                {busy === "cancel-deletion" ? "Cancelling…" : "Keep my account"}
              </button>
            </>
          ) : (
            <>
              <p className="v3-muted mt-1 max-w-2xl text-[13px]">
                Deletes your account 30 days after you ask, so you can change your mind. Your plan stops renewing at once;
                unused credits are lost and nothing is refunded. Your files on your computers are never touched.
              </p>
              <button
                className="v3-btn v3-btn-secondary mt-4"
                disabled={busy !== null}
                onClick={() => {
                  if (window.confirm("Delete your Titan117 account in 30 days? Your plan stops renewing now."))
                    void go("delete", async () => (await requestDeletion({}), { url: "" }));
                }}
              >
                <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
                {busy === "delete" ? "Scheduling…" : "Delete my account"}
              </button>
            </>
          )}
        </section>
      </div>
    </main>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
  children,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  children: React.ReactNode;
}) {
  return (
    <div className="v3-card p-5">
      <p className="v3-label flex items-center gap-1.5">
        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
        {label}
      </p>
      <p className="mt-2 text-[18px] font-semibold">{value}</p>
      <div className="v3-muted mt-1 text-[13px]">{children}</div>
    </div>
  );
}

export default function AccountPage() {
  return (
    <Suspense>
      <Account />
    </Suspense>
  );
}
