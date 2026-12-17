/**
 * Our own shelf for the desktop app's marketplace (decisions §86.9): the
 * agents, skills and other add-ons the Titan117 team wrote and staff verified,
 * from our own GitHub organisations only. Which organisations is set in the
 * server's environment (an organisation's name isn't a secret):
 *
 *   TITAN117_ADDON_ORGS=our-org
 *
 * Unset, the shelf is empty and the app says "coming soon". Public on purpose:
 * the listing is public and the question names no one.
 */
import { api } from "@titan117/backend/api";
import { fetchQuery } from "convex/nextjs";

export async function GET() {
  const owners = (process.env.TITAN117_ADDON_ORGS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (owners.length === 0)
    return Response.json({ items: [] }, { headers: { "Cache-Control": "public, max-age=300" } });
  try {
    const items = await fetchQuery(api.market.ours, { owners });
    return Response.json({ items }, { headers: { "Cache-Control": "public, max-age=300" } });
  } catch {
    return Response.json({ error: "The marketplace isn't reachable." }, { status: 503 });
  }
}
