import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { listOrgsPresent } from "@/lib/actions/conference-meeting-preferences";
import { VISIBLE_CONFERENCE_STATUSES } from "@/lib/constants/conference";
import { DRAFT_PREVIEW_ORG_IDS } from "@/lib/conference/draft-preview";
import { loadSeatHoldings } from "@/lib/conference/seats";
import { isVisibleTo } from "@/lib/contacts/visibility";
import { applyFieldMask, loadVisibilityConfig } from "@/lib/visibility/engine";
import type { ViewerContext } from "@/lib/visibility/viewer";
import { loadViewerPicks } from "./member-directory";
import type { DirectoryContact, DirectoryListing } from "./member-directory-filter";

/**
 * The Stores tab: who is coming from the stores, for an exhibitor.
 *
 * The exhibitor directory's other side, in the SAME card shape, so the page,
 * the filters, the people sorts and the Export are the member version reused,
 * not a second tool.
 *
 *   Stores  — listOrgsPresent, the top-5 picker's roster, so this list and the
 *             picker always agree on which stores are coming.
 *   People  — loadSeatHoldings, the one reader of who holds a seat.
 *   Market  — getPartnerMarketData, the "Your Market" panel's answer, so the
 *             chip and the panel cannot disagree about who is in the market.
 *   Buys …  — the store's own procurement_info.category_buyers, written by the
 *             benchmarking survey and by attendees answering "categories you
 *             buy for". Read only; nothing here infers a category.
 *
 * ⛔ A NAME IS SHOWN ONLY IF THAT PERSON ALLOWS IT: their directory choice at
 * the "member" audience ("Members and partners only"), then the field mask as
 * the org page applies it. Anyone else is counted, never named.
 */

type Db = ReturnType<typeof createAdminClient>;

/**
 * Which of these orgs is exhibiting at this conference, i.e. holds a booth.
 *
 * LOCAL PREVIEW: the DevPanel's test orgs hold no booth (giving one a booth
 * would take a real one off sale in the shared database), so on `next dev` a
 * test org counts as exhibiting. Same NODE_ENV rule as hasDraftPreviewAccess:
 * "development" only under `next dev`, always "production" on Vercel.
 */
export async function findExhibitingOrgId(
  orgIds: readonly string[],
  conferenceId: string
): Promise<string | null> {
  if (orgIds.length === 0) return null;
  const db = createAdminClient();
  const { data, error } = await db
    .from("entity_balances")
    .select("organization_id, entity:conference_entities!entity_balances_entity_id_fkey(kind)")
    .eq("conference_id", conferenceId)
    .in("organization_id", [...orgIds]);
  if (error) throw new Error(`Could not load exhibitor holdings: ${error.message}`);
  type Row = { organization_id: string; entity: { kind: string } | { kind: string }[] | null };
  const booth = ((data ?? []) as unknown as Row[]).find((r) => {
    const entity = Array.isArray(r.entity) ? r.entity[0] : r.entity;
    return entity?.kind === "booth";
  });
  if (booth) return booth.organization_id;
  if (process.env.NODE_ENV !== "production") {
    return orgIds.find((id) => DRAFT_PREVIEW_ORG_IDS.includes(id)) ?? null;
  }
  return null;
}

/**
 * Whose Stores tab this is. The one answer for the page, the tab bar, /me and
 * the export, so they cannot disagree about who may open it.
 *
 * Someone at an exhibiting company sees their own company's. CSC staff hold no
 * booth, so they name an exhibitor with `?org=`, through the AdminOrgSwitcher
 * the offers and cart pages already use (Steve, 2026-12-16: a super admin
 * should see what the exhibitors see). ⛔ Never a guessed company for staff:
 * with no `?org=` the page asks them to pick one.
 */
export async function resolveStoresOrg(
  viewer: Pick<ViewerContext, "viewerLevel" | "viewerOrgIds">,
  conferenceId: string,
  requestedOrgId: string | null = null
): Promise<{ orgId: string | null; isStaff: boolean }> {
  const isStaff = viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";
  const orgIds = isStaff && requestedOrgId ? [requestedOrgId] : viewer.viewerOrgIds;
  return { orgId: await findExhibitingOrgId(orgIds, conferenceId), isStaff };
}

/** The newest visible conference this person's org exhibits at, for /me. */
export async function findExhibitingConference(orgIds: readonly string[]): Promise<{
  conference: { id: string; name: string; year: number; edition_code: string };
  orgId: string;
} | null> {
  if (orgIds.length === 0) return null;
  const db = createAdminClient();
  const { data: conferences } = await db
    .from("conference_instances")
    .select("id, name, year, edition_code")
    .in("status", VISIBLE_CONFERENCE_STATUSES)
    .order("year", { ascending: false });
  for (const conference of (conferences ?? []) as Array<{
    id: string; name: string; year: number; edition_code: string;
  }>) {
    const orgId = await findExhibitingOrgId(orgIds, conference.id);
    if (orgId) return { conference, orgId };
  }
  return null;
}

export async function loadStoresDirectory(
  conferenceId: string,
  exhibitingOrgId: string,
  viewer: ViewerContext
): Promise<{ listings: DirectoryListing[]; departments: string[] }> {
  const db: Db = createAdminClient();

  const stores = await listOrgsPresent(conferenceId, exhibitingOrgId);
  if (stores.length === 0) return { listings: [], departments: [] };
  const storeIds = stores.map((s) => s.id);

  const [{ data: orgRows, error: orgError }, { data: partner }, { seats }] = await Promise.all([
    db.from("organizations").select("id, province, procurement_info").in("id", storeIds),
    db.from("organizations").select("primary_category").eq("id", exhibitingOrgId).maybeSingle(),
    loadSeatHoldings(db, { conferenceId, entityKinds: ["registration"], assigned: true }),
  ]);
  if (orgError) throw new Error(`Could not load stores: ${orgError.message}`);

  type OrgRow = { id: string; province: string | null; procurement_info: Record<string, unknown> | null };
  const orgById = new Map(((orgRows ?? []) as OrgRow[]).map((o) => [o.id, o]));

  // The market, as the "Your Market" panel computes it for this partner.
  const partnerCategory = (partner?.primary_category as string | null) ?? null;
  // Loaded lazily: partner-market brings the email client with it, which has
  // no business in the import graph of everything that reads this module.
  const { getPartnerMarketData } = await import("@/lib/actions/partner-market");
  const market = await getPartnerMarketData(exhibitingOrgId, partnerCategory);
  const inMarket = new Set(market.success ? (market.data?.matches ?? []).map((m) => m.orgId) : []);
  const partnerCategories = new Set(
    (partnerCategory ?? "").split(",").map((c) => c.trim()).filter(Boolean)
  );

  /** Contact → the partner's categories they buy, from the store's own declaration. */
  const buysByContact = new Map<string, string[]>();
  /** Stores that have named someone who buys one of the partner's categories. */
  const namedBuyerStores = new Set<string>();
  for (const org of orgById.values()) {
    const buyers = org.procurement_info?.category_buyers;
    if (!Array.isArray(buyers)) continue;
    for (const entry of buyers as Array<{ category?: string; contact_ids?: string[] }>) {
      if (!entry.category || !partnerCategories.has(entry.category)) continue;
      if ((entry.contact_ids ?? []).length > 0) namedBuyerStores.add(org.id);
      for (const cid of entry.contact_ids ?? []) {
        const list = buysByContact.get(cid) ?? [];
        if (!list.includes(entry.category)) list.push(entry.category);
        buysByContact.set(cid, list);
      }
    }
  }

  // One person can hold two registrations; they are one person here.
  const storeSet = new Set(storeIds);
  const seatByPerson = new Map<string, (typeof seats)[number]>();
  for (const s of seats) {
    if (!storeSet.has(s.organizationId)) continue;
    const key = `${s.organizationId}|${s.holderPersonId}`;
    if (!seatByPerson.has(key)) seatByPerson.set(key, s);
  }
  const people = [...seatByPerson.values()];

  type ContactRow = {
    id: string; name: string | null; role_title: string | null;
    hidden: boolean | null; directory_visibility: string | null;
  };
  const contactIds = [...new Set(people.map((p) => p.holderContactId).filter((id): id is string => !!id))];
  const contacts = new Map<string, ContactRow>();
  for (let i = 0; i < contactIds.length; i += 150) {
    const { data, error } = await db
      .from("contacts")
      .select("id, name, role_title, hidden, directory_visibility")
      .in("id", contactIds.slice(i, i + 150));
    if (error) throw new Error(`Could not load attendee contacts: ${error.message}`);
    for (const c of (data ?? []) as ContactRow[]) contacts.set(c.id, c);
  }

  const [config, picks] = await Promise.all([
    loadVisibilityConfig(),
    loadViewerPicks(db, conferenceId, viewer),
  ]);
  const isStaff = viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";

  const named = new Map<string, DirectoryContact[]>();
  const unlisted = new Map<string, number>();
  for (const p of people) {
    const c = p.holderContactId ? contacts.get(p.holderContactId) : undefined;
    const raw = c ? { name: c.name, role_title: c.role_title } : null;
    const masked = raw ? applyFieldMask(raw, viewer.viewerLevel, config, "contacts", false, "Member") : null;
    const name = raw && masked && masked.name === raw.name ? raw.name : null;
    if (!c || !name || !isVisibleTo(c, isStaff ? "admin" : "member")) {
      unlisted.set(p.organizationId, (unlisted.get(p.organizationId) ?? 0) + 1);
      continue;
    }
    const list = named.get(p.organizationId) ?? [];
    list.push({
      name,
      email: null,
      title: masked!.role_title === raw!.role_title ? raw!.role_title : null,
      buys: buysByContact.get(c.id) ?? [],
    });
    named.set(p.organizationId, list);
  }

  const listings: DirectoryListing[] = stores.map((store) => {
    const province = orgById.get(store.id)?.province ?? null;
    return {
      orgId: store.id,
      name: store.name,
      slug: store.slug,
      logoUrl: store.logoUrl,
      description: null,
      booths: [],
      // The Stores tab's chips are provinces. Same field the exhibitor chips
      // read, so the filter, the counts and the URL need nothing new.
      departments: province ? [province] : [],
      classes: [],
      people: [],
      connected: false,
      contacts: (named.get(store.id) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
      picked: picks.has(store.id),
      /**
       * The engine's market, PLUS any store that has itself named a buyer for
       * one of this partner's categories. The engine can leave such a store
       * out (its run is nightly and capped), and a chip that hid a person
       * marked "Buys Apparel" from an Apparel vendor would contradict the
       * card. The store's own declaration is a fact, not a guess, so it
       * counts on its own.
       */
      inMarket: inMarket.has(store.id) || namedBuyerStores.has(store.id),
      unlistedPeople: unlisted.get(store.id) ?? 0,
    };
  });

  const departments = [...new Set(listings.flatMap((l) => l.departments))].sort();
  return { listings, departments };
}
