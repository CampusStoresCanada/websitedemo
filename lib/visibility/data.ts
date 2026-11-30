import { unstable_cache } from "next/cache";
import { isProspectOrgType } from "@/lib/constants/org-types";
import {
  getOrganizationProfile,
  type OrganizationProfile,
} from "@/lib/data";

/**
 * Carries an incomplete profile past the cache, which stores what a function
 * returns and never what it throws. `#profile` keeps it out of the log: Next
 * prints this error when a background refresh hits it, and a profile holds
 * contacts.
 */
class IncompleteProfile extends Error {
  #profile: OrganizationProfile;
  constructor(profile: OrganizationProfile) {
    super("Organization profile read without its benchmarking");
    this.#profile = profile;
  }
  get profile() {
    return this.#profile;
  }
}

const getCachedOrgProfile = unstable_cache(
  async (slug: string) => {
    const profile = await getOrganizationProfile(slug);
    if (profile.incomplete) throw new IncompleteProfile(profile);
    return profile;
  },
  ["org-profile"],
  { revalidate: 60, tags: ["org-profile"] }
);

/**
 * The cached profile, except that a cached "no such organization" is never the
 * last word: it is asked again live before any page calls it a 404.
 *
 * ⛔ The cache has no expiry, only a refresh. Past 60 seconds it hands the old
 * answer to the next visitor and refreshes behind them, so a stored miss greets
 * one person however much later they come: a partner whose page was looked up
 * the day before it existed would be sent to a 404. Measured 2026-11-30.
 *
 * A miss still has to be STORED, or an archived organization's old page would
 * outlive it: a refresh that throws leaves the previous answer in place.
 */
async function loadOrgProfile(slug: string): Promise<OrganizationProfile> {
  try {
    const cached = await getCachedOrgProfile(slug);
    if (cached.organization) return cached;
  } catch (error) {
    if (error instanceof IncompleteProfile) return error.profile;
    throw error;
  }
  return getOrganizationProfile(slug);
}
import type {
  Organization,
  Contact,
  BrandColor,
  Benchmarking,
} from "@/lib/types/db";
import { loadVisibilityConfig, applyFieldMask } from "./engine";
import { viewerMaySeeCancoll, gateCancoll } from "./cancoll";
import type { ViewerContext } from "./viewer";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  resolveOrgPageBenchmarking,
  loadViewerBenchmarkingStanding,
  projectPeerRows,
  mayReceivePeerSet,
  yearsOpenTo,
  resultsTierFor,
  type PeerRow,
  type PeerRowInput,
} from "@/lib/benchmarking/org-page-visibility";
import { loadStatementParts } from "@/lib/benchmarking/statement-parts";
import { buildOrgPageFigures, type OrgPageFigures } from "@/lib/benchmarking/org-page-figures";
import { isOrgAccessActive } from "@/lib/membership/status";
import { getBenchmarkingForYear } from "@/lib/data";
import type { OrgMembershipStatus } from "@/lib/membership/types";

// ---------------------------------------------------------------------------
// Return types with potentially-masked fields
// ---------------------------------------------------------------------------

/** Organization with some fields possibly nulled/masked for unauthorized viewers */
export type VisibleOrganization = Partial<Organization> & {
  id: string;
  slug: string;
  name: string;
  type: string;
};

/** Contact with some fields possibly nulled/masked for unauthorized viewers */
export type VisibleContact = Partial<Contact> & {
  id: string;
};

export interface VisibleOrganizationProfile {
  organization: VisibleOrganization | null;
  contacts: VisibleContact[];
  brandColors: BrandColor[];
  benchmarking: Benchmarking | null;
  /** Set when detail is withheld, so the page can say why instead of going blank. */
  benchmarkingWithheldReason?: string | null;
  /**
   * True when what is shown is the store's OWN filing for a year the committee
   * has not released. Nobody else is ever shown such a row, so this is only
   * ever true for the store itself or for staff.
   */
  benchmarkingIsUnreleased?: boolean;
  /** Years this reader may switch between on the profile. */
  benchmarkingYears?: { fiscalYear: number; released: boolean }[];
  /** The money on `benchmarking`, worked out the way the report does. */
  benchmarkingFigures?: OrgPageFigures | null;
  allBenchmarking: PeerRow[];
}

// ---------------------------------------------------------------------------
// Main visibility-aware data fetcher
// ---------------------------------------------------------------------------

/**
 * Fetch an organization profile with field-level masking applied based on
 * the viewer's permission level. Private fields are either:
 * - Left intact (authorized viewer)
 * - Replaced with a masked teaser string (e.g., initials, domain)
 * - Set to null (fully hidden)
 *
 * Brand colors are always fully visible.
 *
 * Benchmarking is decided HERE, not passed through. It used to be sent to
 * every viewer and gated in the browser by GreyBlur, which meant a member who
 * had never filed still received another store's net profit in the page
 * payload. See lib/benchmarking/org-page-visibility.ts for the three rules.
 */
export async function getOrganizationForViewer(
  slug: string,
  viewer: ViewerContext,
  /** Which filed year to show, from ?fy= on the profile. Newest if absent. */
  requestedYear?: number | null,
): Promise<VisibleOrganizationProfile> {
  const raw = await loadOrgProfile(slug);

  if (!raw.organization) {
    return {
      organization: null,
      contacts: [],
      brandColors: [],
      benchmarking: null,
      allBenchmarking: [],
      benchmarkingWithheldReason: null,
    };
  }

  // ⛔ A prospect is for CSC staff only: its people were added by us and never
  // agreed to be listed, and the field mask has no rule for a prospect type.
  // Withheld here, not on the page, so every reader of this (the org page and
  // the toolkit Export) gets the same answer.
  if (
    isProspectOrgType(raw.organization.type) &&
    viewer.viewerLevel !== "admin" &&
    viewer.viewerLevel !== "super_admin"
  ) {
    return {
      organization: null,
      contacts: [],
      brandColors: [],
      benchmarking: null,
      allBenchmarking: [],
      benchmarkingWithheldReason: null,
    };
  }

  const config = await loadVisibilityConfig();
  const targetOrgId = raw.organization.id;
  const targetOrgType = raw.organization.type;

  // Whether the TARGET org's own membership/partnership is currently active
  // (active/grace/reactivated). A lapsed org (locked/canceled) shows exactly
  // what a public visitor sees — including to its own admin — until it
  // reactivates; the reminder card/banner is the explicit path to fix that,
  // not a silent unmasking bypass here.
  const orgAccessActive = isOrgAccessActive(
    (raw.organization.membership_status as OrgMembershipStatus | null) ?? null
  );
  const isStaffViewer = viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";

  // org_admin viewing their own org sees everything — but only while that
  // org's own access is active.
  const isOwnOrg = viewer.viewerOrgAdminIds.includes(targetOrgId) && orgAccessActive;

  // CSC staff still see the real (unmasked-by-status) view regardless, so
  // they can act on a lapsed org (billing, support). Everyone else — public
  // visitors and the lapsed org's own people alike — sees public-tier
  // masking once the org's access isn't active.
  const maskingViewerLevel =
    !orgAccessActive && !isStaffViewer ? "public" : viewer.viewerLevel;

  // Mask organization fields
  const maskedOrg = applyFieldMask(
    raw.organization as unknown as Record<string, unknown>,
    maskingViewerLevel,
    config,
    "organizations",
    isOwnOrg,
    targetOrgType
  );

  // Always ensure essential fields are present. id/slug/name/type are
  // "in public_allowlist" by convention but forced through regardless in
  // case that admin-editable policy value ever drifts. membership_status/
  // membership_expires_at/grace_period_started_at are forced through for a
  // different reason: they're structural status fields the renewal UI
  // (banner, reactivation card, isOrgAccessActive checks) depends on to
  // function at all — not sensitive content, so they shouldn't be at the
  // mercy of the same content-visibility policy that masks contact PII.
  const visibleOrg: VisibleOrganization = {
    ...(maskedOrg as Partial<Organization>),
    id: raw.organization.id,
    slug: raw.organization.slug,
    name: raw.organization.name,
    type: raw.organization.type,
    membership_status: raw.organization.membership_status,
    membership_expires_at: raw.organization.membership_expires_at,
    grace_period_started_at: raw.organization.grace_period_started_at,
  };

  // CANCOLL rides in the same `certifications` array as the eight self-declared
  // badges, but it is not one of them: it's a purchasing-group relationship and
  // only orgs in that relationship (either side) may see it. The eight are
  // public. Decided here, before serialisation — the array is now publicly
  // visible, so a render-time filter would still ship the string to a client
  // that has no business holding it.
  const maySeeCancoll = viewerMaySeeCancoll(viewer, isOwnOrg);
  if (Array.isArray(visibleOrg.certifications)) {
    visibleOrg.certifications = gateCancoll(
      visibleOrg.certifications as string[],
      maySeeCancoll
    );
  }

  // Mask each contact
  const maskedContacts: VisibleContact[] = raw.contacts.map((contact) => {
    const masked = applyFieldMask(
      contact as unknown as Record<string, unknown>,
      maskingViewerLevel,
      config,
      "contacts",
      isOwnOrg,
      targetOrgType
    );
    return {
      ...(masked as Partial<Contact>),
      id: contact.id,
    };
  });

  // -------------------------------------------------------------------------
  // Org-controlled section visibility flags
  // Admins and the org's own org_admin always see everything.
  // -------------------------------------------------------------------------
  const isPrivilegedViewer =
    isOwnOrg ||
    viewer.viewerLevel === "org_admin" ||
    viewer.viewerLevel === "admin" ||
    viewer.viewerLevel === "super_admin";

  const orgFlags = raw.organization as Organization;

  // Contacts: hide entire section if opted out and viewer isn't privileged.
  // Also filter out individually-hidden contacts for non-privileged viewers.
  const visibleContacts =
    !isPrivilegedViewer && orgFlags.show_contacts === false
      ? []
      : isPrivilegedViewer
        ? maskedContacts
        : maskedContacts.filter((c) => !c.hidden);

  // show_primary_contact and show_store_information are passed through on visibleOrg
  // and enforced by the rendering layer (MemberProfile) against viewerLevel.

  // Brand colors: hide if opted out and viewer isn't privileged
  const visibleBrandColors =
    !isPrivilegedViewer && orgFlags.show_brand_colors === false
      ? []
      : raw.brandColors;

  /*
    Released figures by default; the store's own in-progress row only for the
    store itself and for CSC staff.

    ⛔ Filing is not publishing. A figure used to go live the moment a row
    existed — including a row a store had merely OPENED, which replaced a full
    year of verified figures with an empty one before anyone typed anything.
    The committee's release is the switch now, and a store reading back its own
    unreleased filing is told that is what it is looking at.
  */
  const isOwnOrgViewer = (viewer.viewerOrgIds ?? []).includes(targetOrgId);
  const maySeeUnreleased = isOwnOrgViewer || isStaffViewer;

  const ownUnreleased =
    raw.ownLatest &&
    raw.benchmarking?.fiscal_year !== raw.ownLatest.fiscal_year
      ? raw.ownLatest
      : null;

  /*
    What the VIEWER is entitled to, settled before anything picks a year.

    This path reads with the service role, so RLS is not a backstop and an
    ungated peer set is a financial disclosure.
  */
  const viewerInExchange = mayReceivePeerSet(
    viewer.viewerLevel,
    viewer.viewerOrgIds ?? [],
    viewer.viewerIsMemberStore === true,
  );

  const standing = viewerInExchange
    ? await loadViewerBenchmarkingStanding(viewer.viewerOrgIds ?? [])
    : { filed: false, disclosureLevel: null, fiscalYear: null };

  const openYears = (years: number[]) =>
    yearsOpenTo(years, { isStaff: isStaffViewer, newestFiled: standing.fiscalYear });

  // A store reads every year of its own. Anybody else's is per year filed.
  const mayShowYear = (year: { fiscalYear: number; released: boolean }) =>
    maySeeUnreleased || (year.released && openYears([year.fiscalYear]).length > 0);

  let visibleBenchmarking =
    maySeeUnreleased && ownUnreleased ? ownUnreleased : raw.benchmarking;
  let benchmarkingIsUnreleased = Boolean(maySeeUnreleased && ownUnreleased);

  if (
    visibleBenchmarking &&
    !mayShowYear({ fiscalYear: visibleBenchmarking.fiscal_year, released: true })
  ) {
    // Newest first, so this is the newest year of theirs this viewer has bought.
    const open = (raw.benchmarkingYears ?? []).find(mayShowYear);
    visibleBenchmarking = open
      ? await getBenchmarkingForYear(targetOrgId, open.fiscalYear)
      : null;
  }

  /*
    A year the reader asked for, if they are allowed it.

    ⛔ The permission check is the same one above, not a separate rule: asking
    for ?fy=2026 must not be a way round the release. An unreleased year is
    offered only to the store itself and to staff, so requesting one as anybody
    else falls through to the released row.
  */
  if (typeof requestedYear === "number") {
    const year = (raw.benchmarkingYears ?? []).find(
      (y) => y.fiscalYear === requestedYear,
    );
    if (year && mayShowYear(year)) {
      const row = await getBenchmarkingForYear(targetOrgId, requestedYear);
      if (row) {
        visibleBenchmarking = row;
        benchmarkingIsUnreleased = !year.released;
      }
    }
  }
  let visibleAllBenchmarking: PeerRow[] = [];
  let benchmarkingFigures: OrgPageFigures | null = null;

  if (!isPrivilegedViewer && orgFlags.show_in_benchmarking === false) {
    visibleBenchmarking = null;
    benchmarkingIsUnreleased = false;
  }

  let benchmarkingWithheldReason: string | null = null;

  /*
    ONE year of peers: the year on screen where there are peers for it,
    otherwise the newest this viewer is entitled to. Every released year came
    through together, so releasing FY2026 would have listed each store twice
    and ranked the two years against each other.
  */
  const peerYears = openYears([
    ...new Set(raw.allBenchmarking.map((b) => b.fiscal_year)),
  ]).sort((a, b) => b - a);
  const onScreen = visibleBenchmarking?.fiscal_year;
  const peerYear =
    onScreen !== undefined && peerYears.includes(onScreen) ? onScreen : peerYears[0];

  /*
    The viewer's choice for THAT year. The newest filing decides which years are
    open; what the viewer agreed to for the year in front of them decides how
    much of it they see. A store named in FY2025 sees FY2025 named, the way the
    compare page has always read it.
  */
  const yearStanding =
    viewerInExchange && peerYear !== undefined && peerYear !== standing.fiscalYear
      ? await loadViewerBenchmarkingStanding(viewer.viewerOrgIds ?? [], peerYear)
      : standing;

  /*
    The peer set is gated and projected UNCONDITIONALLY, before anything else
    touches it. Both of those used to happen inside `if (visibleBenchmarking)`,
    which is a different question — it asks whether THIS page's store has a
    visible row, not what the VIEWER is entitled to. A store that had switched
    show_in_benchmarking off nulled that variable and skipped the projection
    entirely, handing out whole unprojected rows for everyone else.
  */
  const decision = resolveOrgPageBenchmarking({
    targetDisclosureLevel: (visibleBenchmarking as { disclosure_level?: string | null } | null)
      ?.disclosure_level,
    viewerFiled: yearStanding.filed,
    viewerDisclosureLevel: yearStanding.disclosureLevel,
    isOwnOrg: isOwnOrgViewer,
    isStaff: isStaffViewer,
  });

  /*
    ⛔ Names follow the viewer's own choice, not the page they are on. This was
    `decision.show === "detail"`, and "detail" is about the store on the page:
    every store gets it on its own page. So a store that chose not to be named
    went home and found every other store named there.
  */
  const nameThem = isStaffViewer || resultsTierFor(yearStanding) === "full";

  if (!viewerInExchange || decision.show === "none") {
    // Nothing. A non-participant does not receive the group's figures, and
    // neither does an account outside the exchange.
    visibleAllBenchmarking = [];
    visibleBenchmarking = null;
    benchmarkingIsUnreleased = false;
    if (viewerInExchange && decision.show === "none") {
      benchmarkingWithheldReason = decision.reason;
    }
  } else {
    if (decision.show === "aggregate") {
      visibleBenchmarking = null;
      benchmarkingIsUnreleased = false;
      benchmarkingWithheldReason = decision.reason;
    }

    let peerRows = raw.allBenchmarking.filter((b) => b.fiscal_year === peerYear);

    try {
      /*
        Stores that asked to be left out of the comparison entirely. Left out
        before the projection, because a projected row may no longer say which
        store it is. A failed read throws: withhold the table rather than send
        an unfiltered one.
      */
      if (!isStaffViewer) {
        const { data: optedOut, error } = await createAdminClient()
          .from("organizations")
          .select("id")
          .eq("show_in_benchmarking", false);
        if (error) throw error;
        const optedOutIds = new Set((optedOut ?? []).map((o) => o.id));
        peerRows = peerRows.filter((b) => !optedOutIds.has(b.organization_id));
      }

      const statementById = await loadStatementParts(createAdminClient(), [
        ...peerRows,
        ...(visibleBenchmarking ? [visibleBenchmarking] : []),
      ]);
      if (visibleBenchmarking) {
        benchmarkingFigures = buildOrgPageFigures(
          visibleBenchmarking,
          statementById.get(visibleBenchmarking.id),
        );
      }
      // Only what renders, and names only for a viewer entitled to them.
      visibleAllBenchmarking = projectPeerRows(
        peerRows as unknown as PeerRowInput[],
        {
          nameThem,
          viewerOrgIds: viewer.viewerOrgIds ?? [],
          statementById,
        },
      );
    } catch (err) {
      // Nothing rather than zeros: an empty statement reads as a real answer.
      console.error("[visibility] benchmarking figures unavailable:", err);
      visibleBenchmarking = null;
      benchmarkingFigures = null;
      benchmarkingIsUnreleased = false;
    }
  }

  return {
    organization: visibleOrg,
    contacts: visibleContacts,
    brandColors: visibleBrandColors,
    benchmarking: visibleBenchmarking,
    benchmarkingIsUnreleased,
    benchmarkingYears: (raw.benchmarkingYears ?? []).filter(mayShowYear),
    benchmarkingFigures,
    allBenchmarking: visibleAllBenchmarking,
    benchmarkingWithheldReason,
  };
}
