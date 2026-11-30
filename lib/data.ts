import { cache } from "react";
import { supabase } from "./supabase";
import type { Organization, Contact, BrandColor, Benchmarking, SiteContent } from "./types/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { releasedFiscalYears } from "@/lib/benchmarking/release";
import { PUBLIC_LISTABLE_ORG_STATUSES, ORG_PROFILE_RESOLVABLE_STATUSES } from "@/lib/membership/status";
import { PROSPECT_ORG_TYPES } from "@/lib/constants/org-types";
import { ReadFailedError, readList, readOne } from "@/lib/supabase/read";

/** Org data embedded in a board card contact join. */
export type OrgForCard = Pick<Organization, "id" | "slug" | "logo_url" | "type" | "membership_status" | "archived_at"> & {
  brand_colors: Pick<BrandColor, "hex" | "sort_order">[];
};

/** Contact data embedded in a site_content slot join. */
export type ContactForCard = Pick<Contact, "id" | "name" | "profile_picture_url" | "role_title" | "circle_id"> & {
  organization: OrgForCard | null;
};

/** site_content row with the linked contact record (and its org + brand colours) if any. */
export type SiteContentWithContact = SiteContent & {
  contact: ContactForCard | null;
};

// Timeout fallback that works with PostgrestResponse types
const TIMEOUT_ERROR = { message: "timeout", details: "", hint: "", code: "TIMEOUT", name: "TimeoutError" } as const;

// Helper to add timeout to DB queries - prevents page hangs
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function withTimeout<T>(promiseLike: PromiseLike<T>, ms: number, fallback: any): Promise<T> {
  return Promise.race([
    Promise.resolve(promiseLike),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

const DB_TIMEOUT = 5000; // 5 seconds

// Fetch all active organizations (members and partners)
// Throws rather than returning [] when the read fails: to the pickers that use
// it, an empty list says there are no organizations.
export async function getOrganizations(): Promise<Organization[]> {
  return readList(
    "organizations",
    () =>
      supabase
        .from("organizations")
        .select("*")
        .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
        .is("archived_at", null)
        .order("name"),
    { timeoutMs: DB_TIMEOUT }
  );
}

// Fetch organizations by type
export async function getOrganizationsByType(
  type: "Member" | "Vendor Partner"
): Promise<Organization[]> {
  const query = supabase
    .from("organizations")
    .select("*")
    .eq("type", type)
    .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
    .is("archived_at", null)
    .order("name");

  const result = await withTimeout(
    query,
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (result.error) {
    console.error(`Error fetching ${type}s:`, result.error);
    return [];
  }

  return result.data || [];
}

// Fetch active members only
export async function getMembers(): Promise<Organization[]> {
  const result = await withTimeout(
    supabase
      .from("organizations")
      .select("*")
      .eq("type", "Member")
      .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
      .is("archived_at", null)
      .eq("is_test", false)
      .order("name"),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (result.error) {
    console.error("Error fetching members:", result.error);
    return [];
  }

  return result.data || [];
}

// Fetch vendor partners only
export async function getPartners(): Promise<Organization[]> {
  const result = await withTimeout(
    supabase
      .from("organizations")
      .select("*")
      .eq("type", "Vendor Partner")
      .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
      .is("archived_at", null)
      .eq("is_test", false)
      .order("name"),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (result.error) {
    console.error("Error fetching partners:", result.error);
    return [];
  }

  return result.data || [];
}

// Fetch single organization by slug. Null means there is no such organization;
// a read that timed out or failed throws, so no page can call it a 404.
export async function getOrganizationBySlug(
  slug: string
): Promise<Organization | null> {
  return readOne(
    `organization ${slug}`,
    () =>
      supabase
        .from("organizations")
        .select("*")
        .eq("slug", slug)
        // A prospect has no membership status, and its page is staff-only
        // (getOrganizationForViewer withholds it from everyone else).
        .or(
          `membership_status.in.(${ORG_PROFILE_RESOLVABLE_STATUSES.join(",")}),` +
            `type.in.(${PROSPECT_ORG_TYPES.map((t) => `"${t}"`).join(",")})`
        )
        .is("archived_at", null)
        .maybeSingle(),
    { timeoutMs: DB_TIMEOUT }
  );
}

// Fetch contacts for an organization
export async function getContactsForOrganization(
  organizationId: string
): Promise<Contact[]> {
  // Uses the admin client because "contacts" has no public/anon SELECT
  // policy (removed in 20260723220000_scope_contacts_select_to_service_role.sql
  // — the PII exposure fix). Callers (getOrganizationForViewer via
  // getOrganizationProfile) already apply viewer-based field masking
  // downstream, so this is safe.
  const adminClient = createAdminClient();
  return readList(
    "contacts",
    () =>
      adminClient
        .from("contacts")
        .select("*")
        .eq("organization_id", organizationId)
        .is("archived_at", null)
        .order("is_primary", { ascending: false })
        .order("name"),
    { timeoutMs: DB_TIMEOUT }
  );
}

// Fetch organization with contacts
export async function getOrganizationWithContacts(slug: string): Promise<{
  organization: Organization | null;
  contacts: Contact[];
}> {
  const organization = await getOrganizationBySlug(slug);

  if (!organization || !organization.id) {
    return { organization: null, contacts: [] };
  }

  const contacts = await getContactsForOrganization(organization.id);

  return { organization, contacts };
}

// Fetch brand colors for an organization
export async function getBrandColorsForOrganization(
  organizationId: string
): Promise<BrandColor[]> {
  return readList(
    "brand colors",
    () =>
      supabase
        .from("brand_colors")
        .select("*")
        .eq("organization_id", organizationId)
        .order("sort_order"),
    { timeoutMs: DB_TIMEOUT }
  );
}

// Fetch latest benchmarking data for an organization
export async function getLatestBenchmarking(
  organizationId: string,
  /** Restrict to released years. Omit to get the newest row whatever its state. */
  onlyYears?: number[],
): Promise<Benchmarking | null> {
  return readOne(
    "benchmarking",
    // Service role. This used to read through the anon singleton, and anon lost
    // SELECT on benchmarking in the 2026-08-24 lockdown — so it returned null
    // on every org page from that day, logging an error and rendering nothing.
    // Who may SEE these figures is decided in lib/visibility/data.ts, before
    // the payload is built; it is not, and never was, an RLS decision.
    () => {
      /*
        ⛔ `onlyYears` is the committee's release, not a nicety.

        Without it this returns the newest row whatever its state, so a DRAFT a
        store has merely opened becomes its public figures and displaces the
        verified year underneath. Callers that legitimately want the newest row
        regardless — the survey itself, the admin tools — pass nothing.
      */
      let q = createAdminClient()
        .from("benchmarking")
        .select("*")
        .eq("organization_id", organizationId);
      // A released year is not a reason to publish a draft inside it.
      if (onlyYears) q = q.in("fiscal_year", onlyYears).neq("status", "draft");
      return q.order("fiscal_year", { ascending: false }).limit(1).maybeSingle();
    },
    { timeoutMs: DB_TIMEOUT }
  );
}

// Fetch all benchmarking data with organization info for comparison table
export type BenchmarkingWithOrg = Benchmarking & {
  organization: Pick<Organization, 'id' | 'name' | 'slug'>;
};

/** One store's filing for one year, for the profile's year switcher. */
export async function getBenchmarkingForYear(
  organizationId: string,
  fiscalYear: number,
): Promise<Benchmarking | null> {
  const { data } = await createAdminClient()
    .from("benchmarking")
    .select("*")
    .eq("organization_id", organizationId)
    .eq("fiscal_year", fiscalYear)
    .maybeSingle();
  return (data as Benchmarking | null) ?? null;
}

export async function getAllBenchmarking(
  /** Released years. Omit for the admin views that need everything. */
  onlyYears?: number[],
): Promise<BenchmarkingWithOrg[]> {
  // Service role, not the anon singleton — see the note on getLatestBenchmarking.
  const rows = await readList(
    "all benchmarking",
    () => {
      // ⛔ The peer set never carries an unreleased year, for anybody. A store
      // may read back its own figures early; it may not read anyone else's.
      let q = createAdminClient()
        .from("benchmarking")
        .select(`
        *,
        organization:organizations!benchmarking_organization_id_fkey (
          id,
          name,
          slug,
          is_test
        )
      `);
      // Nor a draft inside a released one: half the survey is not a figure.
      if (onlyYears) q = q.in("fiscal_year", onlyYears).neq("status", "draft");
      return q.order("fiscal_year", { ascending: false });
    },
    { timeoutMs: DB_TIMEOUT }
  );

  // organization can be null if the FK target was deleted; is_test is
  // filtered here (rather than via the query) because supabase-js can't
  // filter on embedded-relation columns without an inner join, and we still
  // want rows whose organization join failed to be dropped safely too.
  return (rows as BenchmarkingWithOrg[]).filter(
    (row) => row.organization && !(row.organization as { is_test?: boolean }).is_test
  );
}

export interface OrganizationProfile {
  organization: Organization | null;
  contacts: Contact[];
  brandColors: BrandColor[];
  benchmarking: Benchmarking | null;
  /** Newest row of any state, for the store itself and for staff. */
  ownLatest: Benchmarking | null;
  /** Every year this store has filed, newest first, with its release state. */
  benchmarkingYears: { fiscalYear: number; released: boolean }[];
  allBenchmarking: BenchmarkingWithOrg[];
  /** A benchmarking read failed and was left out. Show this, never store it. */
  incomplete: boolean;
}

/**
 * Fetch organization with all related data for profile page.
 *
 * Throws when the organization, its contacts or its brand colours could not be
 * read: those ARE the page, and a page without its people says they are gone.
 * Benchmarking is a section only the exchange sees, so a failure there leaves it
 * out, marked `incomplete`, rather than taking the page from everyone else.
 */
export async function getOrganizationProfile(slug: string): Promise<OrganizationProfile> {
  const organization = await getOrganizationBySlug(slug);

  if (!organization || !organization.id) {
    return {
      organization: null,
      contacts: [],
      brandColors: [],
      benchmarking: null,
      ownLatest: null,
      benchmarkingYears: [],
      allBenchmarking: [],
      incomplete: false,
    };
  }

  let incomplete = false;
  const orLeaveOut = async <T>(read: Promise<T>, without: T): Promise<T> => {
    try {
      return await read;
    } catch (error) {
      if (!(error instanceof ReadFailedError)) throw error;
      incomplete = true;
      return without;
    }
  };

  /*
    Two rows for this store, not one.

    `benchmarking` is what the world may see: the newest RELEASED year. `ownDraft`
    is the newest row of any state, which only the store itself and CSC staff are
    shown, marked as not yet released. Deciding between them needs the viewer,
    and the viewer is not known here.
  */
  const released = await releasedFiscalYears();

  /*
    Every year this store has filed, so the profile can offer a year switcher.
    Status travels with it: the switcher marks an unreleased year rather than
    presenting it as though it were published.
  */
  const yearRows = await orLeaveOut(
    readList("benchmarking years", () =>
      createAdminClient()
        .from("benchmarking")
        .select("fiscal_year, status")
        .eq("organization_id", organization.id)
        .order("fiscal_year", { ascending: false })
    ),
    []
  );

  const benchmarkingYears = yearRows.map((r) => ({
    fiscalYear: r.fiscal_year as number,
    released: released.includes(r.fiscal_year as number) && r.status !== "draft",
  }));

  const [contacts, brandColors, benchmarking, ownLatest, allBenchmarking] =
    await Promise.all([
      getContactsForOrganization(organization.id),
      getBrandColorsForOrganization(organization.id),
      orLeaveOut(getLatestBenchmarking(organization.id, released), null),
      orLeaveOut(getLatestBenchmarking(organization.id), null),
      orLeaveOut(getAllBenchmarking(released), []),
    ]);

  return {
    organization,
    contacts,
    brandColors,
    benchmarking,
    ownLatest,
    benchmarkingYears,
    allBenchmarking,
    incomplete,
  };
}

// ─────────────────────────────────────────────────────────────────
// FTE stats helper — exact benchmarking + bucket-floor fallback
// ─────────────────────────────────────────────────────────────────

/**
 * Computes total FTE served across active members.
 *
 * Strategy:
 *   1. Members with benchmarking.enrollment_fte → exact value.
 *   2. Members without benchmarking but with a computed membership_assessment
 *      → use the assessment's metric_value (the FTE submitted for billing).
 *   3. Members with no data at all → use the smallest known benchmarking
 *      enrollment_fte as a conservative floor (i.e. at least one Royal Roads).
 *
 * Returns the total and a flag indicating whether estimates were used
 * (so the UI can append "+" to the display).
 */
async function computeFteStats(): Promise<{ total: number; hasEstimates: boolean }> {
  const adminClient = createAdminClient();

  // 1. All active member IDs
  const memberOrgsResult = await withTimeout(
    adminClient
      .from("organizations")
      .select("id")
      .eq("type", "Member")
      .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
      .is("archived_at", null)
      .eq("is_test", false),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  const allMemberIds = ((memberOrgsResult.data ?? []) as { id: string }[]).map((o) => o.id);
  if (!allMemberIds.length) return { total: 0, hasEstimates: false };

  // 2. Benchmarking FTE + organizations.fte + assessment metric_values (parallel)
  const [benchmarkingResult, orgFteResult, assessmentResult] = await Promise.all([
    withTimeout(
      adminClient
        .from("benchmarking")
        .select("organization_id, enrollment_fte, fiscal_year")
        .in("organization_id", allMemberIds)
        .not("enrollment_fte", "is", null)
        .order("fiscal_year", { ascending: false }),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    ),
    withTimeout(
      adminClient
        .from("organizations")
        .select("id, fte")
        .in("id", allMemberIds)
        .not("fte", "is", null),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    ),
    withTimeout(
      adminClient
        .from("membership_assessments")
        .select("organization_id, metric_value, metric_key, billing_cycle_year")
        .in("organization_id", allMemberIds)
        .eq("assessment_status", "computed")
        .not("metric_value", "is", null)
        .order("billing_cycle_year", { ascending: false }),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    ),
  ]);

  // Direct organizations.fte values (populated from Notion sync)
  const orgFteMap = new Map<string, number>();
  for (const row of ((orgFteResult.data ?? []) as { id: string; fte: number }[])) {
    if (row.fte > 0) orgFteMap.set(row.id, row.fte);
  }

  // Latest benchmarking per org (rows ordered fiscal_year desc → first = latest)
  const benchmarkedOrgs = new Map<string, number>();
  for (const row of ((benchmarkingResult.data ?? []) as { organization_id: string; enrollment_fte: number }[])) {
    if (!benchmarkedOrgs.has(row.organization_id)) {
      benchmarkedOrgs.set(row.organization_id, row.enrollment_fte);
    }
  }

  // Latest assessment metric_value per org — prefer enrollment_fte key, accept any
  const assessedOrgs = new Map<string, number>();
  // First pass: enrollment-based metric keys
  for (const row of ((assessmentResult.data ?? []) as { organization_id: string; metric_value: number; metric_key: string }[])) {
    if (assessedOrgs.has(row.organization_id)) continue;
    if (row.metric_key?.includes("enrollment_fte")) {
      assessedOrgs.set(row.organization_id, row.metric_value);
    }
  }
  // Second pass: any computed metric_value for orgs still missing
  for (const row of ((assessmentResult.data ?? []) as { organization_id: string; metric_value: number; metric_key: string }[])) {
    if (!assessedOrgs.has(row.organization_id) && row.metric_value != null) {
      assessedOrgs.set(row.organization_id, row.metric_value);
    }
  }

  // Conservative floor: smallest known enrollment_fte across all benchmarked members
  const knownFteValues = Array.from(benchmarkedOrgs.values());
  const conservativeFloor = knownFteValues.length > 0
    ? Math.min(...knownFteValues)
    : 90; // Royal Roads approximation if no benchmarking data at all

  // 3. Sum: exact benchmarking first, then org FTE, then assessment, then floor
  //    Priority: benchmarking.enrollment_fte > organizations.fte (Notion) > assessment metric_value > conservative floor
  let total = 0;
  for (const fte of benchmarkedOrgs.values()) {
    total += fte;
  }
  const unbenchmarkedIds = allMemberIds.filter((id) => !benchmarkedOrgs.has(id));
  for (const id of unbenchmarkedIds) {
    const orgFte = orgFteMap.get(id);
    const assessedFte = assessedOrgs.get(id);
    total += orgFte ?? assessedFte ?? conservativeFloor;
  }

  return { total, hasEstimates: unbenchmarkedIds.length > 0 };
}

// Get counts for stats
export async function getStats(): Promise<{
  memberCount: number;
  partnerCount: number;
  provinceCount: number;
  totalFteServed: number;
  fteIsEstimate: boolean;
}> {
  // Member/partner counts and province list run in parallel with FTE computation
  const [memberResult, partnerResult, provincesResult, fteData] = await Promise.all([
    withTimeout(
      supabase
        .from("organizations")
        .select("*", { count: "exact", head: true })
        .eq("type", "Member")
        .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
        .is("archived_at", null)
        .eq("is_test", false),
      DB_TIMEOUT,
      { count: 0, error: null }
    ),
    withTimeout(
      supabase
        .from("organizations")
        .select("*", { count: "exact", head: true })
        .eq("type", "Vendor Partner")
        .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
        .is("archived_at", null)
        .eq("is_test", false),
      DB_TIMEOUT,
      { count: 0, error: null }
    ),
    withTimeout(
      supabase
        .from("organizations")
        .select("province")
        .eq("type", "Member")
        .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
        .is("archived_at", null)
        .eq("is_test", false)
        .not("province", "is", null),
      DB_TIMEOUT,
      { data: null, error: null }
    ),
    computeFteStats().catch(() => ({ total: 0, hasEstimates: false })),
  ]);

  const uniqueProvinces = new Set(
    (provincesResult.data as { province: string | null }[] | null)?.map((p) => p.province)
  );

  return {
    memberCount: memberResult.count || 0,
    partnerCount: partnerResult.count || 0,
    provinceCount: uniqueProvinces.size,
    totalFteServed: fteData.total,
    fteIsEstimate: fteData.hasEstimates,
  };
}

// ─────────────────────────────────────────────────────────────────
// Directory queries — projection-only (no private fields leave DB)
// ─────────────────────────────────────────────────────────────────

/** Public-safe columns for directory listings. Never includes contacts, emails, phones, etc. */
const DIRECTORY_SELECT =
  "id, slug, name, type, membership_status, logo_url, logo_horizontal_url, city, province, country, primary_category, company_description, website" as const;

/** Active members for public directory. */
export async function getDirectoryMembers(): Promise<Partial<Organization>[]> {
  const result = await withTimeout(
    supabase
      .from("organizations")
      .select(DIRECTORY_SELECT)
      .eq("type", "Member")
      .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
      .is("archived_at", null)
      .eq("is_test", false)
      .order("name"),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (result.error) {
    console.error("Error fetching directory members:", result.error);
    return [];
  }

  return (result.data || []) as Partial<Organization>[];
}

/** Active partners for public directory. */
export async function getDirectoryPartners(): Promise<Partial<Organization>[]> {
  const result = await withTimeout(
    supabase
      .from("organizations")
      .select(DIRECTORY_SELECT)
      .eq("type", "Vendor Partner")
      .in("membership_status", PUBLIC_LISTABLE_ORG_STATUSES)
      .is("archived_at", null)
      .eq("is_test", false)
      .order("name"),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (result.error) {
    console.error("Error fetching directory partners:", result.error);
    return [];
  }

  return (result.data || []) as Partial<Organization>[];
}

// ─────────────────────────────────────────────────────────────────
// Site content (admin-editable: board, staff, etc.)
// ─────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────
// CSC staff — live contact query
// ─────────────────────────────────────────────────────────────────

export interface PlatformIdentity {
  clientName: string;
  clientShortName: string;
  clientDomain: string;
  supportEmail: string;
  logoUrl: string | null;
  primaryColor: string;
  hostOrgSlug: string | null;
}

const DEFAULT_PLATFORM_IDENTITY: PlatformIdentity = {
  clientName: "Your Organization",
  clientShortName: "Org",
  clientDomain: "",
  supportEmail: "",
  logoUrl: null,
  primaryColor: "#1e3a5f",
  hostOrgSlug: null,
};

/**
 * Public, unauthenticated read of the platform's branding/identity —
 * for Header/Footer/page metadata/email templates, none of which have an
 * admin session to satisfy `getPlatformConfig()`'s auth guard. Falls back
 * to generic placeholder values on a fresh, not-yet-bootstrapped deployment
 * (no platform_config row yet) rather than failing the page render.
 * React-cached so one request rendering Header+Footer+layout only hits the
 * database once.
 */
export const getPlatformIdentity = cache(async (): Promise<PlatformIdentity> => {
  try {
    const adminClient = createAdminClient();
    const result = await withTimeout(
      adminClient
        .from("platform_config")
        .select("client_name, client_short_name, client_domain, support_email, logo_url, primary_color, host_org_slug")
        .maybeSingle(),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    );

    if (result.error || !result.data) {
      return DEFAULT_PLATFORM_IDENTITY;
    }

    return {
      clientName: result.data.client_name || DEFAULT_PLATFORM_IDENTITY.clientName,
      clientShortName: result.data.client_short_name || DEFAULT_PLATFORM_IDENTITY.clientShortName,
      clientDomain: result.data.client_domain || DEFAULT_PLATFORM_IDENTITY.clientDomain,
      supportEmail: result.data.support_email || DEFAULT_PLATFORM_IDENTITY.supportEmail,
      logoUrl: result.data.logo_url,
      primaryColor: result.data.primary_color || DEFAULT_PLATFORM_IDENTITY.primaryColor,
      hostOrgSlug: result.data.host_org_slug,
    };
  } catch (err) {
    console.error("getPlatformIdentity: unexpected error", err);
    return DEFAULT_PLATFORM_IDENTITY;
  }
});

/**
 * Public, unauthenticated check of whether a platform feature module is
 * turned on for this deployment — for gating actual code paths (Circle
 * API routes, conference actions, QuickBooks export), not just the admin
 * policy UI's tab visibility (which `FEATURE_POLICY_CATEGORIES` already
 * handles separately). Fails OPEN (returns true) on a read error or on a
 * fresh, not-yet-bootstrapped deployment with no `platform_features` rows
 * yet — so a broken/unconfigured toggle can't silently disable a feature
 * that was never deliberately turned off. React-cached per request.
 */
export const isFeatureEnabled = cache(async (featureKey: string): Promise<boolean> => {
  try {
    const adminClient = createAdminClient();
    const result = await withTimeout(
      adminClient
        .from("platform_features")
        .select("enabled, always_on")
        .eq("feature_key", featureKey)
        .maybeSingle(),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    );

    if (result.error || !result.data) return true;
    return result.data.always_on || result.data.enabled;
  } catch (err) {
    console.error("isFeatureEnabled: unexpected error", err);
    return true;
  }
});

/**
 * Fetch all non-archived contacts from the organization configured as the
 * platform operator (`platform_config.host_org_slug`), whose contact_type
 * includes "Staff", ordered by name.
 *
 * Uses the admin client so it works server-side without depending on RLS.
 */
export async function getCSCStaff(): Promise<Contact[]> {
  try {
    const adminClient = createAdminClient();
    const identity = await getPlatformIdentity();

    if (!identity.hostOrgSlug) {
      console.error("getCSCStaff: no host_org_slug configured on platform_config");
      return [];
    }

    const orgResult = await withTimeout(
      adminClient
        .from("organizations")
        .select("id")
        .eq("slug", identity.hostOrgSlug)
        .single(),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    );

    if (orgResult.error || !orgResult.data?.id) {
      console.error("getCSCStaff: could not resolve host organization", orgResult.error);
      return [];
    }

    const staffResult = await withTimeout(
      adminClient
        .from("contacts")
        .select("*")
        .eq("organization_id", orgResult.data.id)
        .contains("contact_type", ["Staff"])
        .is("archived_at", null)
        .order("name"),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    );

    if (staffResult.error) {
      console.error("getCSCStaff: error fetching staff contacts", staffResult.error);
      return [];
    }

    return (staffResult.data || []) as Contact[];
  } catch (err) {
    console.error("getCSCStaff: unexpected error", err);
    return [];
  }
}

/** Fetch active site content entries for a given section, ordered by display_order.
 *  Joins the linked contact record (name, profile_picture_url, role_title) when contact_id is set. */
export async function getSiteContent(section: string): Promise<SiteContentWithContact[]> {
  const CONTACT_JOIN = `*, contact:contacts!site_content_contact_id_fkey(
    id, name, profile_picture_url, role_title, circle_id,
    organization:organizations!contacts_organization_id_fkey(id, slug, logo_url, type, membership_status, archived_at, brand_colors(hex, sort_order))
  )`;

  // Prefer trusted server-side read (service role) so public rendering does not depend on anon RLS policy.
  try {
    const adminClient = createAdminClient();
    const adminResult = await withTimeout(
      adminClient
        .from("site_content")
        .select(CONTACT_JOIN)
        .eq("section", section)
        .or("is_active.eq.true,is_active.is.null")
        .order("display_order"),
      DB_TIMEOUT,
      { data: null, error: TIMEOUT_ERROR }
    );

    if (!adminResult.error) {
      return (adminResult.data || []) as unknown as SiteContentWithContact[];
    }
    // Log the admin client error so it's visible — don't swallow it silently
    console.warn(
      `[getSiteContent] Admin client failed for "${section}" (code: ${adminResult.error.code}): ${adminResult.error.message}. Falling back to anon client.`
    );
  } catch (err) {
    // Service role may be unavailable in some local setups; fallback to anon client below.
    console.warn(`[getSiteContent] Admin client threw for "${section}":`, err);
  }

  const anonResult = await withTimeout(
    supabase
      .from("site_content")
      .select(CONTACT_JOIN)
      .eq("section", section)
      .or("is_active.eq.true,is_active.is.null")
      .order("display_order"),
    DB_TIMEOUT,
    { data: null, error: TIMEOUT_ERROR }
  );

  if (!anonResult.error) {
    return (anonResult.data || []) as unknown as SiteContentWithContact[];
  }

  const errorCode = typeof anonResult.error.code === "string" ? anonResult.error.code : "";
  if (errorCode === "42P01") {
    console.error(
      `Error fetching site content (${section}): missing table 'public.site_content'. Apply latest Supabase migrations.`
    );
    return [];
  }
  if (errorCode === "42501") {
    console.error(
      `Error fetching site content (${section}): read denied by RLS and no service-role fallback succeeded.`
    );
    return [];
  }
  if (errorCode === "TIMEOUT") {
    console.error(
      `Error fetching site content (${section}): query timed out after ${DB_TIMEOUT}ms.`
    );
    return [];
  }

  console.error(`Error fetching site content (${section}):`, anonResult.error);
  return [];
}

/**
 * The board as the public sees it, driven by the register rather than by hand.
 *
 * Until now `/about` read nine `site_content` slots and nothing else. Those
 * slots are where the governance register was originally backfilled FROM — the
 * officer rows still say "sourced from the site_content board_of_directors/staff
 * slots" — so the public page was the older source of truth and nothing synced
 * the two in either direction. A director elected in January stayed off the page
 * until somebody typed them in; one who left stayed on it until somebody deleted
 * them.
 *
 * ⛔ Membership comes from `holdsOn`, NOT `hasBoardAccessOn`. Those are
 * deliberately different: the access window keeps an outgoing director on the
 * mailing list through the conference, and lets an incoming one into the board
 * space early, but neither makes them a director. This page answers "who IS the
 * board", so it tracks the seat. Shawn Davies drops off the day his term ends;
 * Jackie Nguyen appears the day hers begins, and not in November when she is let
 * into the board space.
 *
 * The slot is still the editorial record — display order, photograph, any
 * wording — and is joined on by contact. What the slot no longer decides is
 * WHO IS ON IT.
 *
 * ⚠️ Falls back to the raw slots if the register comes back empty. A public page
 * showing no board at all is a worse failure than a stale one, and these three
 * governance tables read zero rows through the wrong client without erroring.
 */
const BOARD_OFFICER_TITLES: Record<string, string> = {
  president: "President",
  vice_president: "Vice President",
  secretary: "Secretary",
  treasurer: "Treasurer",
  past_president: "Past President",
};

export async function getPublicBoard(asOfOverride?: string): Promise<SiteContentWithContact[]> {
  const slots = await getSiteContent("board_of_directors");

  try {
    const { loadBoardRegister } = await import("@/lib/governance/register");
    const asOf =
      asOfOverride ??
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Edmonton",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());

    const register = await loadBoardRegister({ asOf });
    if (!register || register.holding.length === 0) return slots;

    // ⛔ An incomplete register must not quietly shrink the public board.
    //
    // On 2027-01-01 four terms end on the same day. If the incoming four have
    // not been recorded yet — certification is a button somebody has to press —
    // the register holds five against a by-law floor of seven, and rendering
    // that would tell the membership the board had halved overnight. Below the
    // floor is far more likely to mean "not entered yet" than "four directors
    // resigned", so fall back to the editorial slots and stay stale on purpose.
    if (register.belowMinimum) {
      console.warn(
        `[getPublicBoard] register holds ${register.holding.length} as at ${asOf}, below the minimum of ${register.body.minSeatCount}. Showing the site_content slots instead — the terms are probably not recorded yet.`
      );
      return slots;
    }

    // Offices are their own assignments on the same body, open-ended and not
    // counting toward the cap. They are what turns "Director" into "Treasurer".
    const adminClient = createAdminClient();
    const { data: officerRows } = await adminClient
      .from("governance_role_assignments")
      .select("person_contact_id, role_key, term_start, term_end")
      .eq("body_id", register.body.id)
      .in("role_key", Object.keys(BOARD_OFFICER_TITLES));

    const officeFor = new Map<string, string>();
    for (const o of officerRows ?? []) {
      const start = o.term_start as string;
      const end = o.term_end as string | null;
      if (start > asOf) continue;
      if (end && end <= asOf) continue;
      const title = BOARD_OFFICER_TITLES[o.role_key as string];
      if (title && o.person_contact_id) officeFor.set(o.person_contact_id as string, title);
    }

    const slotByContact = new Map<string, SiteContentWithContact>();
    for (const s of slots) if (s.contact_id) slotByContact.set(s.contact_id, s);

    // Directors with no slot still need a contact card, fetched with the same
    // join the slots use so both render identically.
    const unslotted = register.holding
      .map((t) => t.personContactId)
      .filter((id): id is string => Boolean(id) && !slotByContact.has(id as string));

    const extraContacts = new Map<string, SiteContentWithContact["contact"]>();
    if (unslotted.length > 0) {
      const { data: rows } = await adminClient
        .from("contacts")
        .select(
          `id, name, profile_picture_url, role_title, circle_id,
           organization:organizations!contacts_organization_id_fkey(id, slug, logo_url, type, membership_status, archived_at, brand_colors(hex, sort_order))`
        )
        .in("id", unslotted);
      for (const r of rows ?? [])
        extraContacts.set(
          r.id as string,
          r as unknown as NonNullable<SiteContentWithContact["contact"]>
        );
    }

    const members: SiteContentWithContact[] = [];
    for (const term of register.holding) {
      const contactId = term.personContactId;
      if (!contactId) continue;
      const office = officeFor.get(contactId) ?? "Director";
      const slot = slotByContact.get(contactId);

      if (slot) {
        // Keep the slot's editorial content; the register decides the title.
        members.push({ ...slot, subtitle: office });
        continue;
      }
      const contact = extraContacts.get(contactId);
      if (!contact) continue;
      members.push({
        ...(slots[0] ?? ({} as SiteContentWithContact)),
        id: `register-${term.assignmentId}`,
        section: "board_of_directors",
        contact_id: contactId,
        title: term.name,
        subtitle: office,
        body: null,
        image_url: null,
        display_order: 999,
        is_active: true,
        contact,
      } as SiteContentWithContact);
    }

    // Editorial order where a slot gave one; everyone else after, by name.
    members.sort((a, b) => {
      const ao = a.display_order ?? 999;
      const bo = b.display_order ?? 999;
      return ao - bo || (a.title ?? "").localeCompare(b.title ?? "");
    });

    // ⚠️ A slot with no contact linked cannot be checked against the register,
    // so it is kept rather than silently dropped. Deleting content nobody can
    // verify is the wrong direction to fail in.
    for (const s of slots) if (!s.contact_id) members.push(s);

    return members;
  } catch (err) {
    console.error("[getPublicBoard] falling back to site_content slots:", err);
    return slots;
  }
}
