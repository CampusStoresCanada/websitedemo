import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ORG_TYPE } from "@/lib/constants/org-types";
import { isBot, recordDirectoryScan } from "@/lib/publication/scan-tracking";
import { recordAct } from "@/lib/signals/inbox";
import { getOrgPageViewerContext } from "@/lib/visibility/viewer";
import { getOrganizationForViewer } from "@/lib/visibility/data";
import { createAdminClient } from "@/lib/supabase/admin";
import { graceLocksAt } from "@/lib/renewal/jobs";
import { lookupUserEmailsByIds } from "@/lib/supabase/user-lookup";
import MemberProfile from "@/components/org/MemberProfile";
import { loadSupportedSeats } from "@/lib/conference/bursary-access";
import PartnerProfile from "@/components/org/PartnerProfile";
import ConferenceChecklistSection from "@/components/org/ConferenceChecklistSection";
import OrgOnboardingCallout from "@/components/onboarding/OrgOnboardingCallout";
import type {
  PendingTransferInfo,
  TransferCandidate,
} from "@/components/org/admin/AdminTransferFlow";
import { parsePartnerLinks, canViewLink } from "@/lib/partner-links";
import { resolvePartnerLinksForViewer } from "@/lib/actions/get-partner-document-url";
import { listRFPsForOrg, listRFPsForPartner } from "@/lib/actions/rfps";
import type { RFPWithContext } from "@/lib/types/rfp";
import { getPartnerMarketData, checkNudgeCooldown } from "@/lib/actions/partner-market";
import { loadMarketRatings } from "@/lib/actions/market-ratings";
import type { RatingRow } from "@/lib/match/rating-standing";
import type { MarketData } from "@/lib/actions/partner-market";
import { getMemberSupplierData } from "@/lib/actions/member-suppliers";
import type { SupplierData } from "@/lib/actions/member-suppliers";
import { listEntitySeatsForOrg, type OrgEntitySeat } from "@/lib/actions/conference-entity-commerce";
import { getExhibitorStatusForOrg, type ExhibitorStatus } from "@/lib/conference/exhibitor-status";
import { getBigIdeasDayPartners } from "@/lib/conference/big-ideas-day";
import { declaredSeatsToFill } from "@/lib/conference/seats";
import { getNewPartnerJoinedOn } from "@/lib/membership/new-partner-spotlight";
import { listConferenceOffers, type ConferenceOffer, type EntityKind } from "@/lib/actions/conference-entities";
import { SALES_OPEN_STATUSES } from "@/lib/constants/conference";
import { getRenewalConfig } from "@/lib/policy/engine";
import { isRenewalWindowOpen } from "@/lib/membership/renewal-activation";
import {
  getManualEditMarks,
  surveyYearIsPublished,
} from "@/lib/benchmarking/manual-edit";

type OrgConferenceAttendanceRow = {
  id: string;
  conferenceId: string;
  conferenceName: string;
  conferenceYear: number;
  conferenceEditionCode: string;
  conferenceStartDate: string | null;
  conferenceStatus: string;
  organizationId: string;
  sourceType: string;
  sourceId: string;
  personKind: string;
  displayName: string | null;
  contactEmail: string | null;
  userId: string | null;
  assignmentStatus: string;
  badgeStatus: string;
  checkedInAt: string | null;
};

type RawConferenceAttendanceRow = {
  id: string;
  conference_id: string;
  organization_id: string;
  source_type: string;
  source_id: string;
  person_kind: string;
  display_name: string | null;
  contact_email: string | null;
  user_id: string | null;
  assignment_status: string;
  badge_print_status: string;
  checked_in_at: string | null;
  conference_instances: {
    name: string;
    year: number;
    edition_code: string;
    start_date: string | null;
    status: string;
  } | null;
};

type OrgAssignableUser = {
  userId: string;
  displayName: string | null;
  email: string | null;
  role: string;
};

export type AssignableEntityColumn = {
  entityId: string;
  name: string;
  kind: EntityKind;
  seats: OrgEntitySeat[];
  /** Set only when this entity can be bought individually beyond what's included — drives the overage-to-cart flow. */
  overageOffer: { unitPriceCents: number; eligible: boolean; soldOut: boolean } | null;
  /** How many of these seats the org has said it actually plans to use — null means never declared (defaults to "all of them" for readiness purposes). See setEntityUsageIntent. */
  intendedQuantity: number | null;
};

// Viewer-dependent masking means different responses per viewer
export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ slug: string }>;
  /** `?s=b` marks an arrival from an exhibitor badge — see the scan record below. */
  searchParams: Promise<{ s?: string; fy?: string }>;
}

export default async function OrgProfilePage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  // Resolves the viewer AND the "own org" elevation. Shared with the toolkit's
  // Contacts CSV export, which has to land on the same answer as this page or
  // the downloaded file contradicts the screen it came from.
  const { viewer, effectiveViewer, org: orgIdRow, orgAccessActive } =
    await getOrgPageViewerContext(slug);

  const requestedYear = Number((await searchParams)?.fy);
  const {
    organization,
    contacts,
    brandColors,
    benchmarking,
    allBenchmarking,
    benchmarkingFigures,
    benchmarkingWithheldReason,
    benchmarkingIsUnreleased,
    benchmarkingYears,
  } = await getOrganizationForViewer(
    slug,
    effectiveViewer,
    Number.isFinite(requestedYear) ? requestedYear : null,
  );

  if (!organization) {
    notFound();
  }

  // An exhibitor's badge front encodes /org/<slug>?s=b and lands here directly,
  // without passing through /scan — so this is the only place that scan can be
  // counted.
  //
  // ⛔ Only recorded when the marker is present. /e/[code] logs every visit
  // because every visit there IS a directory arrival; this page carries ordinary
  // web traffic, and logging all of it as "link" would drown the signal and
  // change what "did the printed book get used" means.
  //
  // ⛔ public_code comes from the UNMASKED admin lookup above, not from
  // `organization`. That object has been through applyFieldMask, which rewrites
  // or nulls any field the viewer is not entitled to — so for an anonymous
  // scanner the masked value is not the real code, and the write would either
  // insert nonsense or (because recordDirectoryScan swallows everything) fail
  // in complete silence.
  const { s: scanSource } = await searchParams;
  const scanPublicCode = orgIdRow?.public_code as string | null | undefined;
  if (scanSource === "b" && orgIdRow?.id && scanPublicCode) {
    const userAgent = (await headers()).get("user-agent");
    // ⛔ ONE bot check gating BOTH writes.
    //
    // `recordDirectoryScan` filters bots internally; `recordAct` does NOT. This
    // is a public page carrying a URL printed on a badge, so it gets crawled —
    // and without this the crawler was silently skipped from the scan counts
    // while still being fed into the signal spine, which is the input to
    // scoring. Verified: five bot-UA requests produced 0 directory rows and 2
    // signals. A missing user agent counts as a bot; a person has one.
    if (!isBot(userAgent)) {
      // Awaited, not fire-and-forget: this runs during render and a floating
      // promise can be killed before it lands. recordDirectoryScan never throws.
      await recordDirectoryScan({
        organizationId: orgIdRow.id,
        publicCode: scanPublicCode,
        userAgent,
        source: "badge",
      });
      // The attributable half. recordAct resolves the actor from the session
      // itself and stores unattributed rows too, so a signed-out passer-by
      // still counts without pretending to be someone.
      //
      // ⛔ This inbox row is a POINTER, not evidence — it carries no provenance.
      // The authoritative record of a badge arrival is `directory_scan_events`
      // (org grain, above) and `conference_badge_scans` (person grain). Join
      // back to those rather than training on the payload here.
      void recordAct({
        source: "conference",
        verb: "scanned",
        objectType: "org",
        objectOrgId: orgIdRow.id,
        dedupeKey: `conference:badge-front:${orgIdRow.id}`,
      });
    }
  }

  // Which of this store's figures were corrected outside the survey. Read here
  // rather than in the component because it is a database read, and only for a
  // row the viewer is already entitled to see — getOrganizationForViewer has
  // decided that above, and returns null when they are not.
  const benchmarkingManualEdits = benchmarking
    ? await getManualEditMarks(benchmarking.id)
    : {};
  const benchmarkingYearIsPublished = benchmarking
    ? await surveyYearIsPublished(benchmarking.fiscal_year)
    : false;

  // Check for active sponsorship
  const today = new Date().toISOString().slice(0, 10);
  const { data: sponsorRow } = await (createAdminClient() as any)
    .from("sponsor_agreements")
    .select("tier:sponsor_tiers(name, slug, color, icon)")
    .eq("organization_id", organization.id)
    .eq("status", "active")
    .lte("start_date", today)
    .gte("end_date", today)
    .limit(1)
    .maybeSingle();
  const sponsorTier = sponsorRow?.tier
    ? { name: sponsorRow.tier.name, slug: sponsorRow.tier.slug, color: sponsorRow.tier.color ?? "#888", icon: sponsorRow.tier.icon ?? null }
    : null;

  const canViewConferenceAttendance = viewer.viewerLevel !== "public";
  let conferenceAttendance: OrgConferenceAttendanceRow[] = [];
  let orgAssignableUsers: OrgAssignableUser[] = [];

  if (canViewConferenceAttendance) {
    const adminClient = createAdminClient();
    const { data: rows } = (await adminClient
      .from("conference_people")
      .select(
        "id, conference_id, organization_id, source_type, source_id, person_kind, display_name, contact_email, user_id, assignment_status, badge_print_status, checked_in_at, conference_instances!inner(name, year, edition_code, start_date, status)"
      )
      .eq("organization_id", organization.id)
      .neq("assignment_status", "canceled")
      .order("updated_at", { ascending: false })) as {
      data: RawConferenceAttendanceRow[] | null;
    };

    const { data: orgMemberships } = await adminClient
      .from("user_organizations")
      .select("user_id, role")
      .eq("organization_id", organization.id)
      .eq("status", "active")
      .eq("hidden", false);

    const userIds = Array.from(
      new Set(
        [
          ...(rows ?? []).map((row) => row.user_id),
          ...((orgMemberships ?? []).map((row) => row.user_id as string | null)),
        ].filter((value): value is string => Boolean(value))
      )
    );
    const profileNameById = new Map<string, string | null>();
    const emailById = new Map<string, string | null>();

    if (userIds.length > 0) {
      const { data: profiles } = await adminClient
        .from("profiles")
        .select("id, display_name")
        .in("id", userIds);
      for (const profile of profiles ?? []) {
        profileNameById.set(profile.id as string, (profile.display_name as string | null) ?? null);
      }

      const emailMap = await lookupUserEmailsByIds(adminClient, userIds);
      for (const id of userIds) {
        if (emailMap[id]) emailById.set(id, emailMap[id]);
      }
    }

    conferenceAttendance = (rows ?? []).map((row) => ({
      id: row.id,
      conferenceId: row.conference_id,
      conferenceName: row.conference_instances?.name ?? "Conference",
      conferenceYear: row.conference_instances?.year ?? 0,
      conferenceEditionCode: row.conference_instances?.edition_code ?? "",
      conferenceStartDate: row.conference_instances?.start_date ?? null,
      conferenceStatus: row.conference_instances?.status ?? "draft",
      organizationId: row.organization_id,
      sourceType: row.source_type,
      sourceId: row.source_id,
      personKind: row.person_kind,
      displayName:
        row.display_name ??
        (row.user_id ? (profileNameById.get(row.user_id) ?? null) : null),
      contactEmail:
        row.contact_email ??
        (row.user_id ? (emailById.get(row.user_id) ?? null) : null),
      userId: row.user_id,
      assignmentStatus: row.assignment_status,
      badgeStatus: row.badge_print_status,
      checkedInAt: row.checked_in_at,
    }));

    orgAssignableUsers = (orgMemberships ?? [])
      .map((membership) => {
        const userId = membership.user_id as string | null;
        if (!userId) return null;
        return {
          userId,
          displayName: profileNameById.get(userId) ?? null,
          email: emailById.get(userId) ?? null,
          role: (membership.role as string | null) ?? "member",
        };
      })
      .filter((row): row is OrgAssignableUser => Boolean(row))
      .sort((a, b) => {
        const aName = (a.displayName ?? a.email ?? a.userId).toLowerCase();
        const bName = (b.displayName ?? b.email ?? b.userId).toLowerCase();
        return aName.localeCompare(bName);
      });
  }

  // v3 conference presence — which entities (booth, registrations, optional
  // extras) this org holds seats for, and what else it could buy. Resolved
  // for the same "current conference" conferenceAttendance already implies
  // (nearest upcoming, else latest past) so both stay in sync.
  let assignableEntities: AssignableEntityColumn[] = [];
  let buyableExtras: ConferenceOffer[] = [];
  let currentConferenceId: string | null = null;
  let bursaryRecipientPersonId: string | null = null;
  let currentConferenceIsPublic = false;
  // Booth ownership drives the public "Exhibitor" badge + booth number, so it
  // is resolved OUTSIDE canViewConferenceAttendance: the floor plan is public
  // and already names who's in each booth. Its own status filter keeps a
  // draft conference's sales off the profile. See lib/conference/exhibitor-status.ts.
  const exhibitorStatus: ExhibitorStatus | null = await getExhibitorStatusForOrg(organization.id);
  // Taking part in Big Ideas Day drives the partner's Big Ideas Day mark. Public
  // for the same reason: the Big Ideas Day page already lists these partners,
  // and this reads that same list. Partners only, as the list is.
  const bigIdeasDay =
    organization.type === "Vendor Partner" ? await getBigIdeasDayPartners(createAdminClient()) : null;
  const bigIdeasDayConference = bigIdeasDay?.orgIds.has(organization.id) ? bigIdeasDay.conferenceName : null;
  // Derived "New Partner" badge — null unless they activated inside the window.
  const newPartnerJoinedOn = await getNewPartnerJoinedOn(organization.id);

  if (canViewConferenceAttendance) {
    const startById = new Map<string, number>();
    const statusById = new Map<string, string>();
    for (const row of conferenceAttendance) {
      statusById.set(row.conferenceId, row.conferenceStatus);
      if (!row.conferenceStartDate) continue;
      const start = new Date(row.conferenceStartDate).getTime();
      if (Number.isFinite(start) && !startById.has(row.conferenceId)) startById.set(row.conferenceId, start);
    }

    // conferenceAttendance alone misses a conference the org holds seats in
    // but hasn't assigned anyone to yet — every unit left "assign later," or
    // a booth, which never gets its own conference_people row at all.
    // Without this, a first-time buyer would never see anything to assign:
    // the checkbox matrix below only exists for a conference this resolves.
    const { data: heldBalanceRows } = await createAdminClient()
      .from("entity_balances")
      .select("conference_id")
      .eq("organization_id", organization.id);
    const heldConferenceIds = [...new Set((heldBalanceRows ?? []).map((r) => r.conference_id))];
    const unseenHeldIds = heldConferenceIds.filter((id) => !startById.has(id));
    if (unseenHeldIds.length > 0) {
      const { data: heldConferences } = await createAdminClient()
        .from("conference_instances")
        .select("id, start_date, status")
        .in("id", unseenHeldIds);
      for (const conf of heldConferences ?? []) {
        if (conf.status) statusById.set(conf.id, conf.status);
        const start = conf.start_date ? new Date(conf.start_date).getTime() : NaN;
        if (Number.isFinite(start)) startById.set(conf.id, start);
      }
    }

    const ids = [...new Set([...conferenceAttendance.map((r) => r.conferenceId), ...heldConferenceIds])];
    const now = new Date().getTime();
    const upcoming = ids
      .map((id) => ({ id, start: startById.get(id) }))
      .filter((e): e is { id: string; start: number } => Number.isFinite(e.start))
      .filter((e) => e.start >= now)
      .sort((a, b) => a.start - b.start);
    const latestPast = ids
      .map((id) => ({ id, start: startById.get(id) }))
      .filter((e): e is { id: string; start: number } => Number.isFinite(e.start))
      .filter((e) => e.start < now)
      .sort((a, b) => b.start - a.start);
    currentConferenceId = upcoming[0]?.id ?? latestPast[0]?.id ?? ids[0] ?? null;

    /**
     * A partner who is NOT coming to the conference still has things to buy.
     *
     * Every id above comes from something the org already holds — attendance or
     * an entity_balance. So an org with nothing resolved to null, the whole
     * block below was skipped, and they saw no storefront at all. That is
     * exactly the population the Conference in a Box is sold to: partners
     * who want their product in every member's hands without exhibiting.
     *
     * Falling back to the open conference opens a door, so what comes through
     * it is narrowed to `standalone` offers below — never the full storefront.
     */
    const participatesInCurrent = currentConferenceId !== null;
    if (!currentConferenceId) {
      const { data: openConf } = await createAdminClient()
        .from("conference_instances")
        .select("id, status, start_date")
        .in("status", SALES_OPEN_STATUSES as unknown as string[])
        .order("start_date", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (openConf?.id) {
        currentConferenceId = openConf.id as string;
        if (openConf.status) statusById.set(currentConferenceId, openConf.status as string);
      }
    }

    currentConferenceIsPublic = Boolean(
      currentConferenceId &&
        (SALES_OPEN_STATUSES as readonly string[]).includes(statusById.get(currentConferenceId) ?? "draft")
    );

    if (currentConferenceId) {
      // Booth holdings used to be read here too; they now come from
      // getExhibitorStatusForOrg() above, which is public and not gated behind
      // canViewConferenceAttendance. Booths never mint a person-level seat row
      // in entity_balance_seats, so they're still absent from listEntitySeatsForOrg.
      const [seatsResult, offersResult, usageIntentsResult] = await Promise.all([
        listEntitySeatsForOrg(currentConferenceId, organization.id),
        listConferenceOffers(currentConferenceId, organization.id),
        createAdminClient()
          .from("conference_entity_usage_intents")
          .select("entity_id, intended_quantity, declared_against_total")
          .eq("conference_id", currentConferenceId)
          .eq("organization_id", organization.id),
      ]);
      const offerById = new Map((offersResult.success ? offersResult.data : []).map((o) => [o.id, o]));
      const usageIntentByEntity = new Map(
        (usageIntentsResult.data ?? []).map((r) => [r.entity_id, r])
      );

      const byEntity = new Map<string, AssignableEntityColumn>();
      for (const seat of seatsResult.success ? seatsResult.data : []) {
        /*
          Org-level holdings (e.g. a membership renewal) and the booth
          itself aren't something a specific person is seated into — keep
          them out of the per-person assignment columns.

          ⛔ `presentation_slot` joined them 2026-10-07. A pitch slot is a
          right the ORG buys, and the kind already carries `presenter_org`
          for "who is presenting" — an org, filled in by staff once a vendor
          claims it. Offering a per-person checkbox beside it was a second
          answer to that question, asking for a person, and nothing anywhere
          read the result: `presentation_slot` appears in exactly one other
          file in the tree, its own kind definition. Worse, assigning one ran
          deriveRegistrationTier, which has no case for it and falls through
          to `delegate` with the product name as the badge tier.

          Seen on the page, not inferred: a partner holding the $1,000 place
          and the $250 slot got two identical-looking columns, only one of
          which meant anything.
        */
        if (
          seat.kind === "membership_renewal" ||
          seat.kind === "booth" ||
          seat.kind === "presentation_slot"
        ) continue;
        /*
          A social that came inside a registration is part of that
          registration, not a second thing to hand out: the registration's
          access closure already admits its holder. Listing it as its own
          column made a Full Conference Registration read as three purchases.
          A social bought on its own (e.g. a Meet & Greet ticket for a
          Wednesday-only attendee) is still a ticket somebody must be named to,
          so it keeps its column.
        */
        if (seat.kind === "event" && seat.bundled) continue;
        const existing = byEntity.get(seat.entityId);
        if (existing) {
          existing.seats.push(seat);
        } else {
          const offer = offerById.get(seat.entityId);
          byEntity.set(seat.entityId, {
            entityId: seat.entityId,
            name: seat.name,
            kind: seat.kind,
            seats: [seat],
            overageOffer: offer
              ? { unitPriceCents: offer.unitPriceCents, eligible: offer.eligible, soldOut: offer.soldOut }
              : null,
            // Filled in below, once each entity's final seat count is known.
            intendedQuantity: null,
          });
        }
      }

      // The same rule the checklist reads (declaredSeatsToFill), so the
      // staffing banner never asks for names the checklist calls done. A
      // pass after the loop above because a seat's final count isn't known
      // until every seat for that entity has been collected.
      for (const column of byEntity.values()) {
        column.intendedQuantity = declaredSeatsToFill(
          column.seats.length,
          usageIntentByEntity.get(column.entityId)
        );
      }

      assignableEntities = [...byEntity.values()].sort((a, b) => a.name.localeCompare(b.name));

      // Who holds this school's supported registration: the travel bursary
      // recipient, named on the roster (bursary-access.ts).
      if (organization.type === "Member") {
        const supported = await loadSupportedSeats(createAdminClient(), currentConferenceId);
        bursaryRecipientPersonId = supported.get(organization.id)?.holderPersonId ?? null;
      }

      // Held entities stay in buyableExtras too now — MemberProfile/
      // PartnerProfile render those as HeldOfferCard instead of plain
      // OfferCard, showing current holdings and reusing a free seat via the
      // same allocateSeat() path the roster's overage flow already uses,
      // rather than disappearing from the storefront the moment the org
      // owns one. Once a registration gated by requires_ownership_of
      // becomes visible (the org now owns the prerequisite, per
      // listConferenceOffers), it belongs here regardless.
      // Booths are bought on the floor plan, except one held for this org by
      // name: the plan draws a held booth as unavailable, so this page is the
      // only place its buyer (or staff shopping as them) can reach it.
      buyableExtras = (offersResult.success ? offersResult.data : []).filter(
        (o) => o.eligible && o.kind !== "membership_renewal" && (o.kind !== "booth" || o.heldForBuyer)
      );

      /**
       * An org with nothing at this conference sees only what was deliberately
       * made buyable on its own — no prerequisite AND a declared audience.
       *
       * The ownership gate already hides most of the catalog from them (both
       * staff registrations need a booth, both socials need a registration), so
       * today this changes nothing. That is the point: it must keep being true
       * when somebody marks the next offer for sale without thinking about a
       * profile page they have never seen.
       */
      // An offer held for this org by name passes too: naming the buyer is
      // the deliberate act this guard is waiting for.
      if (!participatesInCurrent) {
        buyableExtras = buyableExtras.filter((o) => o.standalone || o.heldForBuyer);
      }
    }
  }

  // Fetch RFPs — for member orgs fetch their own; for partner orgs fetch matching
  let orgRFPs: RFPWithContext[] = [];
  let partnerRFPs: RFPWithContext[] = [];
  let partnerMarket: MarketData | null = null;
  let canRateMarket = false;
  let marketRatings: RatingRow[] = [];
  let canNudge = false;
  let nudgeAvailableAt: string | null = null;
  let memberSuppliers: SupplierData | null = null;

  if (organization.type === "Member") {
    const rfpResult = await listRFPsForOrg(organization.id);
    orgRFPs = rfpResult.rfps ?? [];

    // Fetch supplier data for any member of this org — a member-tier perk,
    // withheld while the org's own access isn't active.
    if (viewer.viewerOrgIds.includes(organization.id) && orgAccessActive) {
      const supplierResult = await getMemberSupplierData(viewer.userEmail, organization.id);
      memberSuppliers = supplierResult.data ?? { matches: [], topMatches: [], totalMatches: 0, hasAssignments: false };
    }
  } else if (organization.type === "Partner" || organization.type === "Vendor" || organization.type === "Vendor Partner") {
    const orgExtra2 = organization as Record<string, unknown>;
    const rawCategoryValue = (orgExtra2.primary_category as string | null) ?? "";
    const partnerCategories = rawCategoryValue
      .split(",").map((s: string) => s.trim()).filter(Boolean);
    const viewerOrgType = (organization.type as "Partner" | "Vendor") ?? null;
    if (partnerCategories.length) {
      const rfpResult = await listRFPsForPartner(partnerCategories, viewerOrgType);
      partnerRFPs = rfpResult.rfps ?? [];
    }

    // Fetch market data for any member of this partner org (or global
    // admins) — a partner-tier perk, withheld while the org's own access
    // isn't active.
    const isOrgMember = viewer.viewerOrgIds.includes(organization.id) && orgAccessActive;
    const isGlobalAdminViewer =
      viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";

    if (isOrgMember || isGlobalAdminViewer) {
      const marketResult = await getPartnerMarketData(
        organization.id,
        (orgExtra2.primary_category as string | null) ?? null
      );
      partnerMarket = marketResult.data ?? { runId: null, matches: [], topMatches: [], totalMatches: 0, withoutProcurementCount: 0 };

      /**
       * ⛔ Rating is an ORG ADMIN act, while reading the market is org-level.
       * `is_customer` is this vendor's customer list, and publishing it should
       * not be open to every member of their staff.
       *
       * ⚠️ `loadMarketRatings` re-checks the caller itself — this only decides
       * whether to render the controls. A UI flag is not an authorization.
       */
      canRateMarket = viewer.viewerOrgAdminIds?.includes(organization.id) === true
        || viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";
      if (canRateMarket) {
        const r = await loadMarketRatings(organization.id);
        marketRatings = r.rows;
      }
      const cooldown = await checkNudgeCooldown();
      canNudge = cooldown.canSend;
      nudgeAvailableAt = cooldown.availableAt ?? null;
    }
  }

  // Resolve partner links (filter by viewer, sign storage URLs server-side)
  const orgExtra = organization as Record<string, unknown>;
  // effectiveViewer already has the elevated level when viewing own org.
  const effectiveViewerLevel = effectiveViewer.viewerLevel;

  const rawPartnerLinks = parsePartnerLinks(orgExtra.partner_links ?? []);
  const { visible: visibleLinks, hasGated, gatedVisibility } =
    await resolvePartnerLinksForViewer(rawPartnerLinks, effectiveViewerLevel);

  // Org admins and super/admins can edit links — raw links needed for the
  // editor. A lapsed org's own admin loses this too (same rule as the
  // Toolkit edit-mode gate) — CSC staff can still edit regardless.
  const canEditLinks =
    viewer.viewerLevel === "super_admin" ||
    viewer.viewerLevel === "admin" ||
    (viewer.viewerOrgAdminIds.includes(organization.id) && orgAccessActive);
  const editorRawLinks = canEditLinks ? rawPartnerLinks : undefined;

  // Self-serve renewal ("Renew Now") is surfaced to CSC staff and the org's
  // own admin, within the same admin-configured reminder window
  // (renewal.reminder_days, in Policy Settings → Renewals) the automated
  // reminder cron uses — so "how many days before renewal this becomes
  // relevant" stays one shared, admin-editable setting instead of a second
  // one drifting out of sync with it. Skipped entirely for viewers who
  // couldn't see the card anyway, to avoid the extra policy lookup on every
  // ordinary org-page view. A lapsed org's own admin also needs graceDays
  // for an accurate GracePeriodBanner countdown, so both are captured here.
  const isCscAdminViewer = viewer.viewerLevel === "admin" || viewer.viewerLevel === "super_admin";
  const isOwnOrgAdmin = viewer.viewerOrgAdminIds.includes(organization.id);
  let renewalWindowOpen = false;
  let graceDays = 30;
  if (isCscAdminViewer || isOwnOrgAdmin) {
    const renewalConfig = await getRenewalConfig();
    graceDays = renewalConfig.grace_days;
    // The banner counts grace_days from the start, but grace holds until the
    // dues they owe fall due when CSC agreed later terms (Kivuto: Jan 1), so
    // it would have warned "30 days" for a lockout two months away. Hand it
    // the length the lockout job itself uses (graceLocksAt).
    if (organization.membership_status === "grace" && organization.grace_period_started_at) {
      const started = new Date(organization.grace_period_started_at);
      const locks = await graceLocksAt(createAdminClient(), organization.id, started, graceDays);
      graceDays = Math.round((locks.getTime() - started.getTime()) / 86_400_000);
    }
    renewalWindowOpen = isRenewalWindowOpen(organization.membership_expires_at ?? null, renewalConfig);
  }

  // Admin handover state. Loaded here rather than on a dedicated admin page —
  // the standalone /admin/transfer page was retired and the flow now lives
  // inline on the profile, next to the per-contact Admin toggles.
  let pendingTransfer: PendingTransferInfo | null = null;
  let transferCandidates: TransferCandidate[] = [];
  const viewerUserId = viewer.userId ?? null;

  if (viewerUserId && orgAssignableUsers.length > 0) {
    const adminClient = createAdminClient();
    const { data: pending } = await adminClient
      .from("admin_transfer_requests")
      .select("id, from_user_id, to_user_id, timeout_at, reason")
      .eq("organization_id", organization.id)
      .eq("status", "pending")
      .maybeSingle();

    const nameFor = (userId: string | null) =>
      userId
        ? (orgAssignableUsers.find((u) => u.userId === userId)?.displayName ??
           orgAssignableUsers.find((u) => u.userId === userId)?.email ??
           null)
        : null;

    if (pending) {
      pendingTransfer = {
        id: pending.id as string,
        fromUserId: pending.from_user_id as string,
        fromUserName: nameFor(pending.from_user_id as string),
        toUserId: (pending.to_user_id as string | null) ?? null,
        toUserName: nameFor((pending.to_user_id as string | null) ?? null),
        timeoutAt: pending.timeout_at as string,
        reason: (pending.reason as string | null) ?? null,
      };
    }

    // Eligible successors: every other active member of the org.
    transferCandidates = orgAssignableUsers
      .filter((u) => u.userId !== viewerUserId)
      .map((u) => ({ userId: u.userId, displayName: u.displayName, email: u.email }));
  }

  // Render different layouts based on organization type. A prospective
  // member is a store, so it gets the store's page.
  if (organization.type === "Member" || organization.type === ORG_TYPE.prospectiveMember) {
    return (
      <>
        <OrgOnboardingCallout orgSlug={slug} />
        <MemberProfile
        organization={organization}
        contacts={contacts}
        brandColors={brandColors}
        benchmarking={benchmarking}
        allBenchmarking={allBenchmarking}
        benchmarkingFigures={benchmarkingFigures}
        benchmarkingWithheldReason={benchmarkingWithheldReason}
        benchmarkingManualEdits={benchmarkingManualEdits}
        benchmarkingYearIsPublished={benchmarkingYearIsPublished}
        benchmarkingIsUnreleased={benchmarkingIsUnreleased ?? false}
        benchmarkingYears={benchmarkingYears ?? []}
        viewerLevel={effectiveViewerLevel}
        conferenceAttendance={conferenceAttendance}
        orgAssignableUsers={orgAssignableUsers}
        assignableEntities={assignableEntities}
        buyableExtras={buyableExtras}
        currentConferenceId={currentConferenceId}
        currentConferenceIsPublic={currentConferenceIsPublic}
        bursaryRecipientPersonId={bursaryRecipientPersonId}
        sponsorTier={sponsorTier}
        initialRFPs={orgRFPs}
        memberSuppliers={memberSuppliers}
        renewalWindowOpen={renewalWindowOpen}
        graceDays={graceDays}
        viewerUserId={viewerUserId}
        pendingTransfer={pendingTransfer}
        transferCandidates={transferCandidates}
      />
      <ConferenceChecklistSection
        orgId={organization.id}
        slug={slug}
        conferenceId={currentConferenceId}
      />
      {/* The meeting lists now render inside their own checklist task —
          see ConferenceChecklistSection. A second copy down here was the
          split that made the task a description with no controls. */}
      </>
    );
  }

  // Partner/Vendor layout
  return (
    <>
      <OrgOnboardingCallout orgSlug={slug} />
      <PartnerProfile
      organization={organization}
      contacts={contacts}
      brandColors={brandColors}
      viewerLevel={viewer.viewerLevel}
      conferenceAttendance={conferenceAttendance}
      orgAssignableUsers={orgAssignableUsers}
      assignableEntities={assignableEntities}
      buyableExtras={buyableExtras}
      currentConferenceId={currentConferenceId}
      exhibitorStatus={exhibitorStatus}
      bigIdeasDayConference={bigIdeasDayConference}
      newPartnerJoinedOn={newPartnerJoinedOn}
      sponsorTier={sponsorTier}
      visibleLinks={visibleLinks}
      hasGatedLinks={hasGated}
      rawLinks={editorRawLinks}
      canEditLinks={canEditLinks}
      partnerRFPs={partnerRFPs}
      partnerMarket={partnerMarket}
      canRateMarket={canRateMarket}
      marketRatings={marketRatings}
      canNudge={canNudge}
      nudgeAvailableAt={nudgeAvailableAt}
      renewalWindowOpen={renewalWindowOpen}
      graceDays={graceDays}
      viewerUserId={viewerUserId}
      pendingTransfer={pendingTransfer}
      transferCandidates={transferCandidates}
    />
    <ConferenceChecklistSection
      orgId={organization.id}
      slug={slug}
      conferenceId={currentConferenceId}
    />
    {/* Meeting lists live in the checklist task above. */}
    </>
  );
}
