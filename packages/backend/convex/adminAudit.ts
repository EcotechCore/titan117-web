/**
 * The product owner portal's audit (guardrails §12b; decisions §11): who
 * viewed or changed what, and when. Changes are written by the admin wrapper
 * (lib/functions.ts); views by the portal calling `logView` as each screen
 * opens, since a Convex query can't write. Append-only: nothing here or
 * anywhere else changes a row; rows go only after 2 years.
 */
import { v } from "convex/values";

import { internalMutation } from "./_generated/server";
import { adminMutation, adminQuery } from "./lib/functions";

export const KEEP_DAYS = 730;
const DAY = 24 * 60 * 60 * 1000;

/** The portal's screens, as `logView` accepts them. */
export const SCREENS = ["errors", "error group", "alerts", "audit"] as const;

/** A staff member opened a screen (the wrapper writes the row: "view", with the screen and what it shows). */
export const logView = adminMutation({
  audit: "view",
  args: {
    screen: v.union(...SCREENS.map((s) => v.literal(s))),
    target: v.optional(v.string()),
  },
  handler: async () => ({ ok: true }),
});

/** Staff: the latest audit rows, newest first, with who (their Clerk id, never a customer's data). */
export const recent = adminQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("adminAudit").withIndex("by_at").order("desc").take(200);
    const who = new Map<string, string>();
    for (const r of rows)
      if (!who.has(r.staffId)) who.set(r.staffId, (await ctx.db.get(r.staffId))?.clerkId ?? "removed");
    return rows.map((r) => ({ _id: r._id, staff: who.get(r.staffId)!, action: r.action, target: r.target, at: r.at }));
  },
});

/** Daily (crons.ts): rows older than 2 years go (decisions §11). The only delete. */
export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    const old = await ctx.db
      .query("adminAudit")
      .withIndex("by_at", (q) => q.lt("at", Date.now() - KEEP_DAYS * DAY))
      .take(500);
    for (const row of old) await ctx.db.delete(row._id);
    return { deleted: old.length };
  },
});
