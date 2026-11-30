import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { lookupUserEmailsByIds } from "@/lib/supabase/user-lookup";
import { sendTransactional } from "@/lib/comms/send";
import { isOrgAccessActive } from "@/lib/membership/status";
import type { OrgMembershipStatus } from "@/lib/membership/types";
import type { TemplateKey } from "@/lib/comms/types";
import { formatDeadline } from "@/lib/benchmarking/deadline";
import { hotProductsDb, loadCurrentShowcase, loadHotProducts, type HotProduct, type Showcase } from "./data";
import { buildShowcaseIcs } from "./ics";
import { MAIL_KINDS, dueMail, type MailKind } from "./reminders";
import { hotProductGaps, runningOrder, showcaseDay, showcaseTime, type Slot } from "./rules";

/**
 * The calendar file and reminders, to every member who RSVP'd.
 *
 * Circle takes the RSVP and shows the button to the sign-up page on the spot.
 * What it can't do is attach a calendar file or tell a vendor from a member, so
 * the emails are ours: the file carries the link to join, and vendors can RSVP
 * in Circle too.
 *
 * Reads `event_registrations`, not Circle: the hourly Circle sync already turns
 * an RSVP into a registration for anyone whose Circle account matches a login.
 * So this makes no Circle call of its own. Nothing goes out until the showcase
 * has a join link to put in the file.
 */

/** PostgREST refuses an `in` list somewhere past 200 ids. */
const CHUNK = 100;
/** One message at a time, because a batch send can't carry an attachment. The next run takes the rest. */
const MAX_PER_RUN = 60;

const TEMPLATES: Record<MailKind, TemplateKey> = {
  calendar: "hot_products_calendar",
  add: "hot_products_add",
  last_call: "hot_products_last_call",
  tomorrow: "hot_products_tomorrow",
};

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** The event people RSVP to, once Circle's has come across. */
export async function showcaseEventId(showcase: Showcase): Promise<string | null> {
  if (!showcase.circleEventId) return null;
  const { data, error } = await createAdminClient()
    .from("events")
    .select("id")
    .eq("metadata->>circle_event_id", String(showcase.circleEventId))
    .limit(1);
  if (error) throw new Error(`Could not find the showcase event: ${error.message}`);
  return data?.[0]?.id ?? null;
}

/** Of these people, the ones who belong to a current member school, and which. */
async function memberSchools(userIds: string[], includeTest: boolean): Promise<Map<string, string>> {
  const schools = new Map<string, string>();
  for (const ids of chunks(userIds)) {
    const { data, error } = await createAdminClient()
      .from("user_organizations")
      .select("user_id, organization:organizations!inner(id, type, membership_status, is_test, archived_at)")
      .in("user_id", ids)
      .eq("status", "active");
    if (error) throw new Error(`Could not read memberships: ${error.message}`);
    for (const row of data ?? []) {
      const org = Array.isArray(row.organization) ? row.organization[0] : row.organization;
      if (!org || org.type !== "Member" || org.archived_at) continue;
      if (org.is_test && !includeTest) continue;
      if (!isOrgAccessActive(org.membership_status as OrgMembershipStatus | null)) continue;
      if (!schools.has(row.user_id)) schools.set(row.user_id, org.id);
    }
  }
  return schools;
}

/** Where this school stands, in one sentence, for the email's own moment. */
function productLine(kind: MailKind, slot: Slot<HotProduct> | undefined, total: number, closesOn: string): string {
  if (slot?.entry.completedAt) {
    if (kind !== "tomorrow") return `Your store's product is in. You're number ${slot.position} so far.`;
    return `Your store is number ${slot.position} of ${total}. You get two minutes, and we run the slides.`;
  }
  const needed = slot ? ` Still needed: ${hotProductGaps(slot.entry).join(", ")}.` : "";
  if (kind === "tomorrow") {
    return slot
      ? `Your slide isn't finished.${needed} Finish it before we start and you'll present at the end.`
      : "Want to bring a product? Add it before we start and you'll present at the end. Just coming to watch? You're all set.";
  }
  if (kind === "calendar") {
    return slot
      ? `You've started your product.${needed} You present in the order you finish, so finish by ${closesOn}. After that you go to the end.`
      : `Bringing a product? Add it now and we'll make your slide. You present in the order you finish, so finish by ${closesOn}. After that you go to the end.`;
  }
  return slot ? `You've started your product.${needed}` : "Your store doesn't have a product in yet.";
}

function firstName(displayName: string | null | undefined): string {
  const name = displayName?.trim();
  // A login made from an address can carry the address as its name.
  if (!name || name.includes("@")) return "there";
  return name.split(/\s+/)[0];
}

export type MailResult = Record<MailKind, number> & { failed: number; notMembers: number; held?: string };

export async function sendHotProductMail(
  options: { includeTest?: boolean; now?: Date } = {}
): Promise<MailResult> {
  const result: MailResult = { calendar: 0, add: 0, last_call: 0, tomorrow: 0, failed: 0, notMembers: 0 };
  const now = options.now ?? new Date();
  const includeTest = options.includeTest === true;
  const showcase = await loadCurrentShowcase(now);
  if (!showcase || now >= new Date(showcase.startsAt)) return result;
  if (!showcase.joinUrl) return { ...result, held: "no join link yet" };
  const eventId = await showcaseEventId(showcase);
  if (!eventId) return { ...result, held: "no event yet" };

  const db = createAdminClient();
  const loose = hotProductsDb();
  const [{ data: regs, error: regError }, { data: mail, error: mailError }, products] = await Promise.all([
    db.from("event_registrations").select("user_id").eq("event_id", eventId).in("status", ["registered", "promoted"]),
    loose.from("hot_product_mail").select("user_id, kind, claimed_at").eq("showcase_id", showcase.id),
    loadHotProducts(showcase.id, { includeTest }),
  ]);
  // A failed read must not look like "nobody has been sent anything yet".
  const readError = regError ?? mailError;
  if (readError) throw new Error(`Could not read showcase RSVPs: ${readError.message}`);

  const everyone = [...new Set((regs ?? []).map((r) => r.user_id))];
  if (everyone.length === 0) return result;
  const schools = await memberSchools(everyone, includeTest);
  result.notMembers = everyone.length - schools.size;

  const sentTo = new Map<string, Partial<Record<MailKind, Date>>>();
  for (const m of (mail ?? []) as Array<{ user_id: string; kind: MailKind; claimed_at: string }>) {
    const mine = sentTo.get(m.user_id) ?? {};
    mine[m.kind] = new Date(m.claimed_at);
    sentTo.set(m.user_id, mine);
  }

  const order = runningOrder(products, showcase.slotsCloseAt);
  // A school's best-placed product speaks for it.
  const slotOf = new Map<string, Slot<HotProduct>>();
  for (const slot of order) if (!slotOf.has(slot.entry.organizationId)) slotOf.set(slot.entry.organizationId, slot);

  const due = [...schools.entries()]
    .map(([userId, schoolId]) => ({
      userId,
      slot: slotOf.get(schoolId),
      kind: dueMail({
        now,
        showcase,
        sent: sentTo.get(userId) ?? {},
        schoolHasFinished: !!slotOf.get(schoolId)?.entry.completedAt,
      }),
    }))
    .filter((d): d is typeof d & { kind: MailKind } => d.kind !== null)
    .slice(0, MAX_PER_RUN);
  if (due.length === 0) return result;

  const ids = due.map((d) => d.userId);
  const emails = await lookupUserEmailsByIds(db, ids);
  const names = new Map<string, string | null>();
  const { data: profiles } = await db.from("profiles").select("id, display_name").in("id", ids);
  for (const p of profiles ?? []) names.set(p.id, p.display_name);

  const pageUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? ""}/hot-products`;
  const closesOn = formatDeadline(showcase.slotsCloseAt) ?? showcaseDay(showcase.startsAt);
  const ics = buildShowcaseIcs({ ...showcase, joinUrl: showcase.joinUrl, pageUrl });

  for (const { userId, kind, slot } of due) {
    const email = emails[userId];
    if (!email) continue;
    // Claim first. Whoever inserts the row sends, so an overlapping run finds it
    // taken and sends nothing.
    const { data: claim } = await loose
      .from("hot_product_mail")
      .upsert(
        { showcase_id: showcase.id, user_id: userId, kind, email, claimed_at: now.toISOString() },
        { onConflict: "showcase_id,user_id,kind", ignoreDuplicates: true }
      )
      .select("user_id");
    if (!claim?.length) continue;

    const done = !!slot?.entry.completedAt;
    const sent = await sendTransactional({
      templateKey: TEMPLATES[kind],
      to: email,
      variables: {
        first_name: firstName(names.get(userId)),
        showcase_name: showcase.name,
        showcase_day: showcaseDay(showcase.startsAt),
        showcase_time: showcaseTime(showcase.startsAt),
        slots_close_day: closesOn,
        product_line: productLine(kind, slot, order.length, closesOn),
        button_label: done ? "See your slide" : slot ? "Finish your product" : "Add your hot product",
        page_url: pageUrl,
        join_url: showcase.joinUrl,
      },
      attachments: [{ filename: "CSC Hot Products Showcase.ics", content: Buffer.from(ics, "utf8") }],
    });
    if (sent.success) result[kind] += 1;
    else result.failed += 1;
    await loose
      .from("hot_product_mail")
      .update(sent.success ? { sent_at: new Date().toISOString() } : { error: sent.error ?? "Not sent" })
      .eq("showcase_id", showcase.id)
      .eq("user_id", userId)
      .eq("kind", kind);
  }
  return result;
}

// ── For the staff page ────────────────────────────────────────────

export type ShowcaseRsvps = {
  members: number;
  /** RSVP'd in Circle, but their account matches no login here, so no email goes to them. */
  unmatched: string[];
  sent: Record<MailKind, number>;
  failed: Array<{ email: string; error: string }>;
};

/** Callers check requireAdmin. Null until the Circle event has come across. */
export async function loadShowcaseRsvps(showcase: Showcase): Promise<ShowcaseRsvps | null> {
  const eventId = await showcaseEventId(showcase);
  if (!eventId) return null;
  const db = createAdminClient();
  const [{ data: regs }, { data: cache }, { data: mail }] = await Promise.all([
    db.from("event_registrations").select("user_id").eq("event_id", eventId).in("status", ["registered", "promoted"]),
    db
      .from("circle_event_rsvp_cache")
      .select("member_name, circle_member_id")
      .eq("event_id", eventId)
      .eq("rsvp_status", "yes")
      .is("supabase_user_id", null),
    hotProductsDb().from("hot_product_mail").select("kind, email, sent_at, error").eq("showcase_id", showcase.id),
  ]);
  const members = await memberSchools([...new Set((regs ?? []).map((r) => r.user_id))], false);
  const rows = (mail ?? []) as Array<{ kind: MailKind; email: string; sent_at: string | null; error: string | null }>;
  return {
    members: members.size,
    unmatched: (cache ?? []).map((r) => r.member_name ?? `Circle member ${r.circle_member_id}`),
    sent: Object.fromEntries(
      MAIL_KINDS.map((k) => [k, rows.filter((r) => r.kind === k && r.sent_at).length])
    ) as Record<MailKind, number>,
    failed: rows.filter((r) => r.error).map((r) => ({ email: r.email, error: r.error as string })),
  };
}
