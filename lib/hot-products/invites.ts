import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { lookupUserEmailsByIds } from "@/lib/supabase/user-lookup";
import { sendTransactionalBatch } from "@/lib/comms/send";
import { isOrgAccessActive } from "@/lib/membership/status";
import type { OrgMembershipStatus } from "@/lib/membership/types";
import { formatDeadline } from "@/lib/benchmarking/deadline";
import { loadCurrentShowcase, hotProductsDb } from "./data";
import { showcaseDay, showcaseTime } from "./rules";

/**
 * Send the sign-up page to every member who RSVPs to the showcase.
 *
 * Reads `event_registrations`, not Circle: the hourly Circle sync already turns
 * an RSVP into a registration for anyone whose Circle account matches a login,
 * and an RSVP made on the site lands in the same table. So this follows both
 * and makes no Circle call of its own.
 *
 * Once per person per showcase, members only, and never to someone whose name
 * is already on a product.
 */

/** PostgREST refuses an `in` list somewhere past 200 ids. */
const CHUNK = 100;

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** Of these people, the ones who belong to a current, real member school. */
async function membersAmong(userIds: string[], includeTest: boolean): Promise<Set<string>> {
  const members = new Set<string>();
  for (const ids of chunks(userIds)) {
    const { data, error } = await createAdminClient()
      .from("user_organizations")
      .select("user_id, organization:organizations!inner(type, membership_status, is_test, archived_at)")
      .in("user_id", ids)
      .eq("status", "active");
    if (error) throw new Error(`Could not read memberships: ${error.message}`);
    for (const row of data ?? []) {
      const org = Array.isArray(row.organization) ? row.organization[0] : row.organization;
      if (!org || org.type !== "Member" || org.archived_at) continue;
      if (org.is_test && !includeTest) continue;
      if (!isOrgAccessActive(org.membership_status as OrgMembershipStatus | null)) continue;
      members.add(row.user_id);
    }
  }
  return members;
}

export type InviteResult = { invited: number; failed: number; alreadyInvited: number; notMembers: number };

export async function sendHotProductInvites(
  options: { includeTest?: boolean; now?: Date } = {}
): Promise<InviteResult> {
  const result: InviteResult = { invited: 0, failed: 0, alreadyInvited: 0, notMembers: 0 };
  const now = options.now ?? new Date();
  const showcase = await loadCurrentShowcase(now);
  if (!showcase?.eventId || now >= new Date(showcase.startsAt)) return result;

  const db = createAdminClient();
  const loose = hotProductsDb();

  const [{ data: regs, error: regError }, { data: invites, error: inviteError }, { data: products, error: productError }] =
    await Promise.all([
      db
        .from("event_registrations")
        .select("user_id")
        .eq("event_id", showcase.eventId)
        .in("status", ["registered", "promoted"]),
      loose.from("hot_product_invites").select("user_id").eq("showcase_id", showcase.id),
      loose
        .from("hot_products")
        .select("signed_up_by")
        .eq("showcase_id", showcase.id)
        .is("withdrawn_at", null),
    ]);
  // A failed read must not look like "nobody has been invited yet".
  const readError = regError ?? inviteError ?? productError;
  if (readError) throw new Error(`Could not read showcase RSVPs: ${readError.message}`);

  const invited = new Set(((invites ?? []) as Array<{ user_id: string }>).map((i) => i.user_id));
  const started = new Set(
    ((products ?? []) as Array<{ signed_up_by: string | null }>).map((p) => p.signed_up_by)
  );
  const everyone = [...new Set((regs ?? []).map((r) => r.user_id))];
  result.alreadyInvited = everyone.filter((id) => invited.has(id)).length;
  const pending = everyone.filter((id) => !invited.has(id) && !started.has(id));
  if (pending.length === 0) return result;

  const members = await membersAmong(pending, options.includeTest === true);
  result.notMembers = pending.filter((id) => !members.has(id)).length;
  const targets = pending.filter((id) => members.has(id));
  if (targets.length === 0) return result;

  const emails = await lookupUserEmailsByIds(db, targets);
  const names = new Map<string, string | null>();
  for (const ids of chunks(targets)) {
    const { data } = await db.from("profiles").select("id, display_name").in("id", ids);
    for (const p of data ?? []) names.set(p.id, p.display_name);
  }

  // Claim first. Whoever inserts the row sends the email, so an overlapping
  // run finds it taken and sends nothing.
  const claimed: Array<{ userId: string; email: string }> = [];
  for (const userId of targets) {
    const email = emails[userId];
    if (!email) continue;
    const { data } = await loose
      .from("hot_product_invites")
      .upsert({ showcase_id: showcase.id, user_id: userId, email }, { onConflict: "showcase_id,user_id", ignoreDuplicates: true })
      .select("user_id");
    if (data?.length) claimed.push({ userId, email });
  }
  if (claimed.length === 0) return result;

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
  const sends = await sendTransactionalBatch({
    templateKey: "hot_products_invite",
    recipients: claimed.map(({ userId, email }) => ({
      to: email,
      variables: {
        // A login made from an address can carry the address as its name.
        first_name: firstName(names.get(userId)),
        showcase_name: showcase.name,
        showcase_day: showcaseDay(showcase.startsAt),
        showcase_time: showcaseTime(showcase.startsAt),
        slots_close_day: formatDeadline(showcase.slotsCloseAt) ?? showcaseDay(showcase.startsAt),
        page_url: `${appUrl}/hot-products`,
      },
    })),
  });

  for (const [i, { userId }] of claimed.entries()) {
    const sent = sends[i]?.success === true;
    if (sent) result.invited += 1;
    else result.failed += 1;
    await loose
      .from("hot_product_invites")
      .update(sent ? { sent_at: new Date().toISOString() } : { error: sends[i]?.error ?? "Not sent" })
      .eq("showcase_id", showcase.id)
      .eq("user_id", userId);
  }
  return result;
}

function firstName(displayName: string | null | undefined): string {
  const name = displayName?.trim();
  if (!name || name.includes("@")) return "there";
  return name.split(/\s+/)[0];
}
