import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { readList } from "@/lib/supabase/read";
import { parseOrgCategories } from "@/lib/publication/categories";
import { applyFieldMask, loadVisibilityConfig } from "@/lib/visibility/engine";
import type { ViewerContext } from "@/lib/visibility/viewer";
import { isVisibleTo } from "@/lib/contacts/visibility";
import { isOrgAccessActive } from "@/lib/membership/status";
import type { OrgMembershipStatus } from "@/lib/membership/types";
import { loadOrgsWithMeetingSuites } from "./meeting-suites";
import { indexTopChoices, loadTopChoices } from "./top-choices";
import { compareBooths, type DirectoryContact, type DirectoryListing } from "./member-directory-filter";

export type { DirectoryListing } from "./member-directory-filter";

/**
 * Who is exhibiting, browsable.
 *
 * The map's other half: the map answers "where is this company", this answers
 * "who sells lanyards". Same source of truth — orgs holding a real booth in
 * `entity_balances`, the line getConfirmedExhibitors already draws — plus the
 * booth numbers, so a reader can move from a card straight to the floor.
 *
 * Categories come from `primary_category` parsed against the NACS taxonomy,
 * never `nacs_department`: the first is the controlled vocabulary an org
 * chose, the second is an AI guess. Filtering a directory by a guess would
 * put a company in a department nobody put them in.
 *
 * ⛔ VIEWER-SHAPED. Contacts and picks depend on who is asking, so this is the
 * one reader for the page AND the toolkit's CSV export. An export that
 * re-queried the tables would be a second answer to "who may this person see",
 * and the CSV is the copy that cannot be taken back.
 */

type OrgRow = {
  id: string;
  name: string;
  slug: string | null;
  logo_url: string | null;
  company_description: string | null;
  primary_category: string | null;
  is_test: boolean | null;
  type: string | null;
  membership_status: string | null;
};

/** Exactly what the select below returns; PostgREST cannot infer a runtime string. */
type BalanceRow = {
  organization_id: string | null;
  entity_id: string | null;
  entity: { kind: string; name: string } | { kind: string; name: string }[] | null;
  organizations: OrgRow | OrgRow[] | null;
};

export type MemberDirectory = {
  listings: DirectoryListing[];
  /** Every department actually represented, for the filter chips. */
  departments: string[];
};

const IN_CHUNK = 150;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += IN_CHUNK) out.push(items.slice(i, i + IN_CHUNK));
  return out;
}

const isStaff = (v: ViewerContext | null) =>
  v?.viewerLevel === "admin" || v?.viewerLevel === "super_admin";

/**
 * The org admins of each exhibitor, as this viewer may see them.
 *
 * Two gates, both the website's own:
 *   1. The field mask (lib/visibility/engine) — the same call the org page
 *      makes. A field comes through only if it comes through UNCHANGED: a
 *      masked teaser ("J.S.", "@acme.com") is the org page's way of saying
 *      "not for you", and a directory card has no use for one. Partners
 *      looking at another partner get nothing at all, by the mask's own rule.
 *   2. Each person's directory choice (lib/contacts/visibility) — hidden is
 *      hidden, "members" is members and partners, "public" is everyone.
 *
 * Logged-out readers get no contacts. The mask would only hand them teasers.
 */
async function loadVisibleAdminContacts(
  db: ReturnType<typeof createAdminClient>,
  orgs: OrgRow[],
  viewer: ViewerContext | null
): Promise<Map<string, DirectoryContact[]>> {
  const out = new Map<string, DirectoryContact[]>();
  // A login with no organisation is not "members and partners": treat it as public.
  if (!viewer?.userId || viewer.viewerLevel === "public" || viewer.viewerLevel === "authenticated") {
    return out;
  }
  if (orgs.length === 0) return out;

  const orgIds = orgs.map((o) => o.id);
  const links: Array<{ user_id: string; organization_id: string }> = [];
  for (const ids of chunks(orgIds)) {
    const { data, error } = await db
      .from("user_organizations")
      .select("user_id, organization_id, created_at")
      .in("organization_id", ids)
      .eq("role", "org_admin")
      .eq("status", "active")
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not load exhibitor admins: ${error.message}`);
    links.push(...((data ?? []) as Array<{ user_id: string; organization_id: string }>));
  }
  if (links.length === 0) return out;

  const adminKey = new Set(links.map((l) => `${l.organization_id}|${l.user_id}`));
  const userIds = [...new Set(links.map((l) => l.user_id))];

  type ContactRow = {
    organization_id: string;
    profile_id: string | null;
    name: string | null;
    work_email: string | null;
    email: string | null;
    hidden: boolean | null;
    directory_visibility: string | null;
  };
  const contacts: ContactRow[] = [];
  for (const ids of chunks(userIds)) {
    const { data, error } = await db
      .from("contacts")
      .select("organization_id, profile_id, name, work_email, email, hidden, directory_visibility")
      .in("profile_id", ids)
      .in("organization_id", orgIds)
      .is("archived_at", null);
    if (error) throw new Error(`Could not load exhibitor contacts: ${error.message}`);
    contacts.push(...((data ?? []) as ContactRow[]));
  }

  const config = await loadVisibilityConfig();
  const orgById = new Map(orgs.map((o) => [o.id, o]));
  const personViewer = isStaff(viewer) ? "admin" : "member";
  const order = new Map(links.map((l, i) => [`${l.organization_id}|${l.user_id}`, i]));

  contacts
    // contacts is per (person, org): the admin link must be for THIS org.
    .filter((c) => c.profile_id && adminKey.has(`${c.organization_id}|${c.profile_id}`))
    .sort(
      (a, b) =>
        (order.get(`${a.organization_id}|${a.profile_id}`) ?? 0) -
        (order.get(`${b.organization_id}|${b.profile_id}`) ?? 0)
    )
    .forEach((c) => {
      if (!isVisibleTo(c, personViewer)) return;
      const org = orgById.get(c.organization_id);
      if (!org) return;

      // Same inputs as getOrganizationForViewer: a lapsed org shows what the
      // public sees, and an org admin sees their own org whole.
      const accessActive = isOrgAccessActive((org.membership_status as OrgMembershipStatus | null) ?? null);
      const isOwnOrg = viewer.viewerOrgAdminIds.includes(org.id) && accessActive;
      const level = !accessActive && !isStaff(viewer) ? "public" : viewer.viewerLevel;
      const raw = { name: c.name, work_email: c.work_email, email: c.email };
      const masked = applyFieldMask(raw, level, config, "contacts", isOwnOrg, org.type);

      const name = masked.name === raw.name ? raw.name : null;
      if (!name) return;
      const workEmail = masked.work_email === raw.work_email ? raw.work_email : null;
      const email = masked.email === raw.email ? raw.email : null;

      const list = out.get(org.id) ?? [];
      const entry = { name, email: workEmail || email || null };
      // Render-time dedupe only: two contact rows that READ the same are shown
      // once. The rows themselves are never merged (see the identity rules).
      if (list.some((c) => c.name === entry.name && c.email === entry.email)) return;
      list.push(entry);
      out.set(org.id, list);
    });

  return out;
}

/**
 * Companies this viewer put in their own top 5.
 *
 * Person grain only. Org-grain picks are the exhibitor side's company list (a
 * vendor choosing stores), which says nothing about the exhibitors listed here.
 */
export async function loadViewerPicks(
  db: ReturnType<typeof createAdminClient>,
  conferenceId: string,
  viewer: ViewerContext | null
): Promise<Set<string>> {
  if (!viewer?.userId) return new Set();
  const [choices, { data: mine }] = await Promise.all([
    loadTopChoices(conferenceId),
    db.from("contacts").select("id").eq("profile_id", viewer.userId).is("archived_at", null),
  ]);
  const lookup = indexTopChoices(choices);
  const picked = new Set<string>();
  for (const row of (mine ?? []) as Array<{ id: string }>) {
    for (const c of lookup.chosenByContact(row.id)) picked.add(c.chosenOrgId);
  }
  return picked;
}

export async function loadMemberDirectory(
  conferenceId: string,
  viewer: ViewerContext | null = null
): Promise<MemberDirectory> {
  const db = createAdminClient();
  // readList: a slow database is a retry and then "try again", not an empty floor.
  const data = (await readList("exhibitors", () =>
    db
      .from("entity_balances")
      .select(
        "organization_id, entity_id, " +
        "entity:conference_entities!entity_balances_entity_id_fkey(kind, name), " +
        "organizations(id, name, slug, logo_url, company_description, primary_category, is_test, type, membership_status)"
      )
      .eq("conference_id", conferenceId)
  )) as unknown as BalanceRow[];

  const byOrg = new Map<string, DirectoryListing>();
  const orgRows = new Map<string, OrgRow>();
  for (const row of data) {
    const entity = Array.isArray(row.entity) ? row.entity[0] : row.entity;
    if (entity?.kind !== "booth") continue;
    const org = Array.isArray(row.organizations) ? row.organizations[0] : row.organizations;
    if (!org) continue;
    /**
     * ⛔ Test orgs are excluded from every MEMBER-FACING surface, and this was
     * not one of them. `is_test` is honoured by the homepage, the publication
     * loaders and dashboard-stats, but the conference directory and map read
     * organizations through an embedded select and never looked — so seeding a
     * test exhibitor to exercise the scheduler would have put a fake company in
     * front of members, in the directory they use to plan their day.
     *
     * ⚠️ Deliberately NOT applied to meeting-candidates: a test org must still
     * be schedulable, or test data cannot exercise the solver at all. Visible
     * and schedulable are different questions.
     */
    if (org.is_test) continue;

    const existing = byOrg.get(org.id);
    if (existing) {
      // An org with several booths is one listing with several numbers.
      if (entity.name && !existing.booths.includes(entity.name)) existing.booths.push(entity.name);
      continue;
    }
    orgRows.set(org.id, org);
    const categories = parseOrgCategories(org.primary_category);
    byOrg.set(org.id, {
      orgId: org.id,
      name: org.name,
      slug: org.slug ?? null,
      logoUrl: org.logo_url ?? null,
      description: org.company_description ?? null,
      booths: entity.name ? [entity.name] : [],
      departments: categories.departments,
      classes: categories.classes,
      // Person search needs consented names; none exist yet, so this is empty
      // by construction until the directory-consent ask goes out.
      people: [],
      connected: false,
      contacts: [],
      picked: false,
      inMarket: false,
      unlistedPeople: 0,
    });
  }

  const [connected, contacts, picks] = await Promise.all([
    loadOrgsWithMeetingSuites(db, conferenceId, data),
    loadVisibleAdminContacts(db, [...orgRows.values()], viewer),
    loadViewerPicks(db, conferenceId, viewer),
  ]);

  const listings = [...byOrg.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const l of listings) {
    l.booths.sort(compareBooths);
    l.connected = connected.has(l.orgId);
    l.contacts = contacts.get(l.orgId) ?? [];
    l.picked = picks.has(l.orgId);
  }

  const departments = [...new Set(listings.flatMap((l) => l.departments))].sort();
  return { listings, departments };
}
