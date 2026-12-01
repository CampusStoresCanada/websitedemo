/**
 * Drafting the welcomes: Helpful Ghost's new-partner announcements, and the
 * member-store welcomes that post as Stephen Thomas.
 *
 * Split from the server actions so the cron can call it without an admin
 * session. Produces DRAFTS only — nothing here can publish.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import { buildNewPartnerPost } from "@/lib/ghosts/new-partner-post";
import { fetchRecentFirstActivations, NEWEST_ORG_WINDOW_DAYS } from "@/lib/homepage-slides";
import { SPOTLIGHT_EXCLUSIONS } from "@/lib/membership/spotlight-exclusions";
import { resolveWebVisibility } from "@/lib/contacts/visibility";
import {
  MEMBER_WELCOMES_SINCE,
  buildMemberWelcomeBody,
  draftMemberWelcome,
  findMemberArrivals,
  type MembershipLogRow,
} from "@/lib/ghosts/member-welcome";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://campusstores.ca";

/**
 * Draft everything that has arrived and has no announcement yet, partners and
 * member stores alike.
 *
 * No auth guard — this is the shared core. The admin server action wraps it
 * with requireAdmin(); the cron calls it directly, where there is no user.
 *
 * Idempotent by construction: a unique index per kind means a re-run conflicts
 * rather than duplicating, so it is safe to call from the cron on every tick
 * and from the "check now" button at the same time.
 */
export async function draftPendingAnnouncementsCore(): Promise<{
  drafted: number;
  skipped: number;
}> {
  const partners = await draftPartnerAnnouncements();
  const members = await draftMemberWelcomes();
  return { drafted: partners.drafted + members, skipped: partners.skipped };
}

/** Every newly-activated partner that doesn't have an announcement yet. */
async function draftPartnerAnnouncements(): Promise<{ drafted: number; skipped: number }> {
  const db = createAdminClient();
  const activations = await fetchRecentFirstActivations(NEWEST_ORG_WINDOW_DAYS, 100);

  // Orgs deliberately held out of the automated pipeline get a `skipped` row
  // rather than being silently absent — so the review screen can show WHY
  // there is no announcement, instead of leaving a puzzling gap.
  const exclusions = new Map(SPOTLIGHT_EXCLUSIONS.map((e) => [e.organizationId, e]));

  const candidateIds = [...activations.map((a) => a.organizationId), ...exclusions.keys()];
  if (!candidateIds.length) return { drafted: 0, skipped: 0 };

  const { data: existing } = await db
    .from("ghost_announcements")
    .select("organization_id")
    .eq("kind", "new_partner")
    .in("organization_id", candidateIds);

  const alreadyHave = new Set((existing ?? []).map((r) => r.organization_id as string));

  const { data: orgs } = await db
    .from("organizations")
    .select("id, name, slug, website, city, province, primary_category, website_summary, company_description")
    .in("id", candidateIds)
    .eq("type", "Vendor Partner");

  let drafted = 0;
  let skipped = 0;

  for (const org of orgs ?? []) {
    const orgId = org.id as string;
    if (alreadyHave.has(orgId)) continue;

    const exclusion = exclusions.get(orgId);
    if (exclusion) {
      await db.from("ghost_announcements").insert({
        kind: "new_partner",
        organization_id: orgId,
        status: "skipped",
        title: `Welcome, ${org.name}`,
        skip_reason: exclusion.reason,
      });
      skipped++;
      continue;
    }

    const joinedOn = activations.find((a) => a.organizationId === orgId)?.activatedOn;
    if (!joinedOn) continue;

    const summaryText =
      (org.website_summary as string)?.trim() || (org.company_description as string)?.trim() || "";

    const post = buildNewPartnerPost({
      organization: {
        name: org.name as string,
        slug: org.slug as string,
        website: org.website as string | null,
        city: org.city as string | null,
        province: org.province as string | null,
        primaryCategory: org.primary_category as string | null,
        websiteSummary: org.website_summary as string | null,
        companyDescription: org.company_description as string | null,
      },
      joinedOn,
      appUrl: APP_URL,
    });

    await db.from("ghost_announcements").insert({
      kind: "new_partner",
      organization_id: orgId,
      status: "draft",
      title: post.title,
      summary_text: summaryText,
      // Round-tripped to satisfy the generated Json column type — the same
      // coercion signup_applications.application_data uses.
      body_tiptap: JSON.parse(JSON.stringify(post.tiptap_body)),
    });
    drafted++;
  }

  return { drafted, skipped };
}

/**
 * Every member store that has joined or come back and has no welcome yet.
 *
 * One welcome per ARRIVAL, keyed on the membership_state_log row, so a store
 * that leaves and returns again is welcomed again.
 *
 * Never throws: a member welcome that cannot be drafted must not stop the
 * partner pipeline it shares a cron with. It logs, and the next tick retries.
 */
async function draftMemberWelcomes(): Promise<number> {
  const db = createAdminClient();

  const { data: stores, error: storesError } = await db
    .from("organizations")
    .select("id, name")
    .eq("type", "Member")
    .in("membership_status", ["active", "reactivated"])
    .eq("is_test", false)
    .is("archived_at", null);
  if (storesError) {
    console.error("[ghosts/draft] could not read member stores", storesError);
    return 0;
  }

  const storeById = new Map((stores ?? []).map((o) => [o.id as string, o.name as string]));

  // Whole history, not just the window: whether a payment is a return or a late
  // renewal depends on what came before it. Filtered here rather than with
  // `.in()` on the store ids, which fails silently on a long list.
  const history: MembershipLogRow[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data: page, error } = await db
      .from("membership_state_log")
      .select("id, organization_id, from_status, to_status, triggered_by, created_at")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      console.error("[ghosts/draft] could not read membership history", error);
      return 0;
    }
    history.push(...((page ?? []) as MembershipLogRow[]));
    if (!page || page.length < PAGE) break;
  }

  const since = Date.parse(MEMBER_WELCOMES_SINCE);
  const arrivals = findMemberArrivals(
    history.filter((row) => storeById.has(row.organization_id))
  ).filter((a) => Date.parse(a.arrivedAt) >= since);
  if (!arrivals.length) return 0;

  const { data: existing, error: existingError } = await db
    .from("ghost_announcements")
    .select("membership_log_id")
    .eq("kind", "new_member");
  if (existingError) {
    console.error("[ghosts/draft] could not read existing member welcomes", existingError);
    return 0;
  }
  const alreadyDrafted = new Set((existing ?? []).map((r) => r.membership_log_id as string));

  let drafted = 0;
  for (const arrival of arrivals) {
    if (alreadyDrafted.has(arrival.logId)) continue;

    const welcome = draftMemberWelcome({
      organizationName: storeById.get(arrival.organizationId) ?? "",
      kind: arrival.kind,
      people: await peopleToThank(db, arrival.organizationId),
    });

    const { error } = await db.from("ghost_announcements").insert({
      kind: "new_member",
      organization_id: arrival.organizationId,
      membership_log_id: arrival.logId,
      status: "draft",
      title: welcome.title,
      summary_text: welcome.message,
      body_tiptap: JSON.parse(JSON.stringify(buildMemberWelcomeBody(welcome.message))),
    });

    // 23505: another tick drafted it first, which is the index doing its job.
    if (error && error.code !== "23505") {
      console.error("[ghosts/draft] could not draft a member welcome", arrival, error);
    } else if (!error) {
      drafted++;
    }
  }

  return drafted;
}

/**
 * The store's admins, by the name on their contact record. A login's display
 * name is often just an email address, so it is never used. Anyone who has
 * chosen not to be listed is left out.
 */
async function peopleToThank(
  db: ReturnType<typeof createAdminClient>,
  organizationId: string
): Promise<string[]> {
  const { data: admins } = await db
    .from("user_organizations")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("role", "org_admin")
    .eq("status", "active");

  const userIds = (admins ?? []).map((a) => a.user_id as string);
  if (!userIds.length) return [];

  const { data: contacts } = await db
    .from("contacts")
    .select("name, hidden, directory_visibility")
    .eq("organization_id", organizationId)
    .in("profile_id", userIds)
    .is("archived_at", null)
    .order("name", { ascending: true });

  const names = (contacts ?? [])
    .filter((c) => resolveWebVisibility(c) !== "hidden")
    .map((c) => (c.name as string | null)?.trim() ?? "")
    .filter((name) => name && !name.includes("@"));

  return [...new Set(names)];
}
