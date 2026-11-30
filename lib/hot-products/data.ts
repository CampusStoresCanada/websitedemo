import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { isOrgAccessActive } from "@/lib/membership/status";
import type { OrgMembershipStatus } from "@/lib/membership/types";
import { loadMemberDirectory } from "@/lib/conference/member-directory";
import type { AuthContext } from "@/lib/auth/guards";
import type { ExhibitorBooths, HotProductAnswers, Orderable } from "./rules";

/**
 * Reads for the Hot Products Showcase.
 *
 * None of these tables are readable by a signed-in browser, so every reader
 * here goes through the service role and every caller checks who is asking
 * first: `mySchool` for a member, requireAdmin for staff.
 */

/** The new tables are not in the generated types yet; the house shim. */
export type LooseDb = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
};

export function hotProductsDb(): LooseDb {
  return createAdminClient() as unknown as LooseDb;
}

export type Showcase = {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  slotsCloseAt: string;
  conferenceId: string | null;
  joinUrl: string | null;
  /** The Circle event people RSVP to. */
  circleEventId: number | null;
};

const SHOWCASE_COLUMNS = "id, name, starts_at, ends_at, slots_close_at, conference_id, join_url, circle_event_id";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toShowcase(row: any): Showcase {
  return {
    id: row.id,
    name: row.name,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    slotsCloseAt: row.slots_close_at,
    conferenceId: row.conference_id,
    joinUrl: row.join_url,
    circleEventId: row.circle_event_id === null ? null : Number(row.circle_event_id),
  };
}

/** The next showcase, or the last one once they are all over. */
export async function loadCurrentShowcase(now: Date = new Date()): Promise<Showcase | null> {
  const db = hotProductsDb();
  const next = await db
    .from("hot_product_showcases")
    .select(SHOWCASE_COLUMNS)
    .gte("ends_at", now.toISOString())
    .order("starts_at")
    .limit(1);
  if (next.error) throw new Error(`Could not load the showcase: ${next.error.message}`);
  if (next.data?.[0]) return toShowcase(next.data[0]);
  const last = await db
    .from("hot_product_showcases")
    .select(SHOWCASE_COLUMNS)
    .order("starts_at", { ascending: false })
    .limit(1);
  if (last.error) throw new Error(`Could not load the showcase: ${last.error.message}`);
  return last.data?.[0] ? toShowcase(last.data[0]) : null;
}

export async function loadShowcase(id: string): Promise<Showcase | null> {
  const { data } = await hotProductsDb()
    .from("hot_product_showcases")
    .select(SHOWCASE_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  return data ? toShowcase(data) : null;
}

export type School = { id: string; name: string; slug: string | null; isTest: boolean };

/**
 * The member school this person is signing up for, or null when they don't
 * belong to one. Vendors, lapsed schools and non-members all land on null, and
 * null is what keeps the page, the prices and the join link to members.
 */
export async function mySchool(ctx: AuthContext): Promise<School | null> {
  if (ctx.activeOrgIds.length === 0) return null;
  const { data } = await createAdminClient()
    .from("organizations")
    .select("id, name, slug, type, membership_status, is_test")
    .in("id", ctx.activeOrgIds)
    .is("archived_at", null);
  const school = (data ?? []).find(
    (o) => o.type === "Member" && isOrgAccessActive(o.membership_status as OrgMembershipStatus | null)
  );
  return school
    ? { id: school.id, name: school.name, slug: school.slug ?? null, isTest: school.is_test === true }
    : null;
}

/** This conference's exhibitors and their booths, for the vendor list and the tags. */
export async function loadExhibitors(conferenceId: string | null): Promise<ExhibitorBooths[]> {
  if (!conferenceId) return [];
  const { listings } = await loadMemberDirectory(conferenceId);
  return listings.map((l) => ({ organizationId: l.orgId, name: l.name, booths: l.booths }));
}

export type HotProduct = Orderable &
  HotProductAnswers & {
    schoolName: string;
    schoolLogoUrl: string | null;
    schoolHeroUrl: string | null;
    schoolColor: string | null;
    isTest: boolean;
    presenterContactId: string | null;
    photoUrl: string | null;
    useOnStorePage: boolean;
    signedUpBy: string | null;
  };

const ENTRY_COLUMNS =
  "id, organization_id, presenter_contact_id, presenter_name, product_name, photo_path, " +
  "vendor_organization_id, vendor_name, price_cents, margin_percent, why_hot, use_on_store_page, " +
  "signed_up_by, signed_up_at, completed_at, withdrawn_at, " +
  "organization:organizations!hot_products_organization_id_fkey(name, logo_url, hero_image_url, is_test)";

export function photoUrl(path: string | null): string | null {
  if (!path) return null;
  return createAdminClient().storage.from("organization-images").getPublicUrl(path).data.publicUrl;
}

/**
 * Every product in a showcase that has not been withdrawn.
 *
 * Test schools are left out unless asked for, so a rehearsal never takes a real
 * school's place, prints a tag or turns up in the deck.
 */
export async function loadHotProducts(
  showcaseId: string,
  options: { includeTest?: boolean } = {}
): Promise<HotProduct[]> {
  const { data, error } = await hotProductsDb()
    .from("hot_products")
    .select(ENTRY_COLUMNS)
    .eq("showcase_id", showcaseId)
    .is("withdrawn_at", null);
  if (error) throw new Error(`Could not load hot products: ${error.message}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (data ?? []) as any[];
  const orgIds = [...new Set(rows.map((r) => r.organization_id as string))];
  const colors = new Map<string, string>();
  if (orgIds.length > 0) {
    const { data: colorRows } = await createAdminClient()
      .from("brand_colors")
      .select("organization_id, hex, sort_order")
      .in("organization_id", orgIds)
      .order("sort_order");
    for (const c of colorRows ?? []) {
      if (c.organization_id && c.hex && !colors.has(c.organization_id)) colors.set(c.organization_id, c.hex);
    }
  }

  return rows
    .map((r): HotProduct => ({
      id: r.id,
      organizationId: r.organization_id,
      schoolName: r.organization?.name ?? "",
      schoolLogoUrl: r.organization?.logo_url ?? null,
      schoolHeroUrl: r.organization?.hero_image_url ?? null,
      schoolColor: colors.get(r.organization_id) ?? null,
      isTest: r.organization?.is_test === true,
      presenterContactId: r.presenter_contact_id,
      presenterName: r.presenter_name,
      productName: r.product_name,
      photoPath: r.photo_path,
      photoUrl: photoUrl(r.photo_path),
      vendorOrganizationId: r.vendor_organization_id,
      vendorName: r.vendor_name,
      priceCents: r.price_cents,
      // numeric comes back as a string
      marginPercent: r.margin_percent === null ? null : Number(r.margin_percent),
      whyHot: r.why_hot,
      useOnStorePage: r.use_on_store_page === true,
      signedUpBy: r.signed_up_by,
      signedUpAt: r.signed_up_at,
      completedAt: r.completed_at,
      withdrawnAt: r.withdrawn_at,
    }))
    .filter((p) => options.includeTest || !p.isTest);
}
