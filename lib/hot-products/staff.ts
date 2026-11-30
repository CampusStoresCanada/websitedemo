import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { parseSupabaseTimestamp } from "@/lib/time/supabase-timestamp";
import { hotProductsDb, type Showcase } from "./data";

/** What staff need beyond the products themselves. Callers check requireAdmin. */

export type EventOption = { id: string; title: string; startsAt: string };

/** Upcoming events the showcase could be linked to. */
export async function loadEventOptions(): Promise<EventOption[]> {
  const { data } = await createAdminClient()
    .from("events")
    .select("id, title, starts_at, status")
    .in("status", ["published", "draft", "pending_review"])
    .gte("starts_at", new Date().toISOString())
    .order("starts_at");
  // events.starts_at comes back with no zone; read raw it would parse as local.
  return (data ?? []).flatMap((e) =>
    e.starts_at ? [{ id: e.id, title: e.title, startsAt: parseSupabaseTimestamp(e.starts_at).toISOString() }] : []
  );
}

export type InviteRow = { userId: string; name: string; email: string; sentAt: string | null; error: string | null };

export type ShowcaseRsvps = {
  /** Members who RSVPd and were sent the page. */
  invites: InviteRow[];
  /** RSVPd in Circle, but their account matches no login here, so nothing was sent. */
  unmatched: string[];
};

export async function loadShowcaseRsvps(showcase: Showcase): Promise<ShowcaseRsvps> {
  const db = createAdminClient();
  const { data: inviteRows } = await hotProductsDb()
    .from("hot_product_invites")
    .select("user_id, email, sent_at, error, profile:profiles(display_name)")
    .eq("showcase_id", showcase.id)
    .order("claimed_at");

  let unmatched: string[] = [];
  if (showcase.eventId) {
    const { data } = await db
      .from("circle_event_rsvp_cache")
      .select("member_name, circle_member_id")
      .eq("event_id", showcase.eventId)
      .eq("rsvp_status", "yes")
      .is("supabase_user_id", null);
    unmatched = (data ?? []).map((r) => r.member_name ?? `Circle member ${r.circle_member_id}`);
  }

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invites: ((inviteRows ?? []) as any[]).map((r) => ({
      userId: r.user_id,
      name: r.profile?.display_name ?? r.email,
      email: r.email,
      sentAt: r.sent_at,
      error: r.error,
    })),
    unmatched,
  };
}
