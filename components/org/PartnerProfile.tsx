"use client";

import { useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import type { BrandColor } from "@/lib/types/db";
import type { VisibleOrganization, VisibleContact } from "@/lib/visibility/data";
import type { ViewerLevel } from "@/lib/visibility/defaults";
import ColorizedImage from "@/components/ui/ColorizedImage";
import { ProtectedSection, PageOwnerProvider } from "@/components/ui/GreyBlur";
import BlurredField from "@/components/ui/BlurredField";
import Link from "next/link";
import { useAuth } from "@/components/providers/AuthProvider";
import { useToolkit } from "@/components/ui/Toolkit";
import { allocateSeat, deallocateSeat, addConferenceAttendee, setEntityUsageIntent } from "@/lib/actions/conference-entity-commerce";
import { addOfferToCart } from "@/lib/actions/conference-commerce";
import { dispatchConferenceCartUpdated } from "@/lib/conference/cart-events";
import { formatCents } from "@/lib/utils";
import OfferCard from "@/components/conference/OfferCard";
import HeldOfferCard from "@/components/conference/HeldOfferCard";
import type { AssignableEntityColumn } from "@/app/org/[slug]/page";
import type { ConferenceOffer } from "@/lib/actions/conference-entities";
import { TierIconPreview } from "@/components/sponsorship/SponsorTierBadge";
import ExhibitorBoothLine from "@/components/conference/ExhibitorBoothLine";
import type { ExhibitorStatus } from "@/lib/conference/exhibitor-status";
import type { TierIcon } from "@/lib/sponsorship/types";
import RenewMembershipCard from "@/components/org/RenewMembershipCard";
import GracePeriodBanner from "@/components/membership/GracePeriodBanner";
import { isOrgAccessActive, isOrgInGrace } from "@/lib/membership/status";
import CategoryEditor from "@/components/org/CategoryEditor";
import { VENDOR_CATEGORIES, CATEGORY_SUBCATEGORIES } from "@/lib/types/procurement";
import PartnerLinksSection from "@/components/org/PartnerLinksSection";
import type { ResolvedPartnerLink, PartnerLink } from "@/lib/partner-links";
import { CertificationBadges } from "@/components/ui/CertificationBadges";
import { CERTIFICATIONS, CANCOLL_CERT, bigIdeasDayCertification, exhibitorCertification, newPartnerCertification } from "@/lib/certifications";
import { updateCertifications, updateCancollStatus } from "@/lib/actions/update-certifications";
import { setContactHidden } from "@/lib/actions/user-management";
import ContactEditModal from "@/components/org/ContactEditModal";
import {
  ContactAdminToggle,
  AdminHandoverSection,
} from "@/components/org/OrgAdminAssignment";
import type {
  PendingTransferInfo,
  TransferCandidate,
} from "@/components/org/admin/AdminTransferFlow";
import { fieldProps } from "@/lib/editable-fields";
import type { RFPWithContext } from "@/lib/types/rfp";
import PartnerRFPFeed from "@/components/rfps/PartnerRFPFeed";
import type { MarketData } from "@/lib/actions/partner-market";
import PartnerMarketPanel from "@/components/org/PartnerMarketPanel";
import type { RatingRow } from "@/lib/match/rating-standing";

// ── Category grouping ─────────────────────────────────────────────────────────
// primary_category is a flat comma-separated string of parent categories and
// subcategories mixed together. This groups them so subcategories nest under
// their parent for display.

const PARENT_SET = new Set<string>(VENDOR_CATEGORIES as readonly string[]);
const SUB_TO_PARENT = new Map<string, string>();
for (const [parent, subs] of Object.entries(CATEGORY_SUBCATEGORIES)) {
  for (const sub of subs ?? []) {
    SUB_TO_PARENT.set(sub, parent);
  }
}

function groupCategories(flat: string[]): Array<{ parent: string; subs: string[] }> {
  const groups = new Map<string, string[]>();
  for (const item of flat) {
    if (PARENT_SET.has(item)) {
      if (!groups.has(item)) groups.set(item, []);
    } else {
      const parent = SUB_TO_PARENT.get(item);
      if (parent) {
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent)!.push(item);
      } else {
        // Unknown item — show as standalone parent
        if (!groups.has(item)) groups.set(item, []);
      }
    }
  }
  return [...groups.entries()].map(([parent, subs]) => ({ parent, subs }));
}
// ─────────────────────────────────────────────────────────────────────────────

/** An empty field in edit mode: a dashed box, so there is something to click. */
const EMPTY_SLOT_CLASS =
  "text-gray-400 italic leading-relaxed cursor-pointer border border-dashed border-gray-300 rounded-lg px-3 py-2 hover:border-gray-500 hover:text-gray-600 transition-colors";

interface SponsorTierInfo {
  name: string; slug: string; color: string; icon: TierIcon | null;
}

type OrgConferencePersonInfo = {
  personId: string;
  badgeStatus: string;
  checkedInAt: string | null;
};

interface PartnerProfileProps {
  organization: VisibleOrganization;
  sponsorTier?: SponsorTierInfo | null;
  contacts: VisibleContact[];
  brandColors: BrandColor[];
  viewerLevel: ViewerLevel;
  /** Pre-resolved visible links (signed URLs generated server-side) */
  visibleLinks: ResolvedPartnerLink[];
  hasGatedLinks: boolean;
  /** Raw links passed only when viewer can edit */
  rawLinks?: PartnerLink[];
  canEditLinks: boolean;
  partnerRFPs?: RFPWithContext[];
  partnerMarket?: MarketData | null;
  /** ⛔ Org admins only — rating is an admin act, reading the market is not. */
  canRateMarket?: boolean;
  marketRatings?: RatingRow[];
  canNudge?: boolean;
  nudgeAvailableAt?: string | null;
  conferenceAttendance: Array<{
    id: string;
    conferenceId: string;
    conferenceName: string;
    conferenceYear: number;
    conferenceEditionCode: string;
    conferenceStartDate: string | null;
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
  }>;
  orgAssignableUsers: Array<{
    userId: string;
    displayName: string | null;
    email: string | null;
    role: string;
  }>;
  assignableEntities: AssignableEntityColumn[];
  /** Viewer's auth user id — drives the inline admin handover flow. */
  viewerUserId?: string | null;
  pendingTransfer?: PendingTransferInfo | null;
  transferCandidates?: TransferCandidate[];
  buyableExtras: ConferenceOffer[];
  currentConferenceId: string | null;
  /** Booth(s) held for the current publicly-visible conference — drives the Exhibitor badge and the booth line under the logo. Public. */
  exhibitorStatus?: ExhibitorStatus | null;
  /** The conference's name when this partner is taking part in its Big Ideas Day (getBigIdeasDayPartners) — drives the Big Ideas Day mark. Public. */
  bigIdeasDayConference?: string | null;
  /** YYYY-MM-DD of first activation, when inside the 90-day new-partner window. */
  newPartnerJoinedOn?: string | null;
  /** Whether this org is within its admin-configured renewal window (renewal.reminder_days) — computed server-side, gates the Renew Now card. */
  renewalWindowOpen?: boolean;
  /** renewal.grace_days policy value — feeds the GracePeriodBanner countdown. */
  graceDays?: number;
}

/**
 * "How many of these will you actually use?" — separate from how many were
 * purchased. Without this, an org that buys 4 exhibitor registrations but
 * only sends 1 person keeps getting nagged to assign the other 3 forever;
 * declaring intent here is what lets the checklist reminder system tell
 * "not done yet" apart from "done, just not using all of them." Debounced
 * on change (not saved on every keystroke, and not solely reliant on blur
 * firing, which is inconsistent across input methods/assistive tech).
 */
function UsageIntentInput({
  organizationId,
  entityId,
  conferenceId,
  totalSeats,
  initialValue,
}: {
  organizationId: string;
  entityId: string;
  conferenceId: string;
  totalSeats: number;
  initialValue: number;
}) {
  const [value, setValue] = useState(String(initialValue));
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const lastSavedRef = useRef(initialValue);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function commit(raw: string) {
    const parsed = Math.max(0, Math.min(totalSeats, Math.round(Number(raw)) || 0));
    if (parsed === lastSavedRef.current) return;
    lastSavedRef.current = parsed;
    setSaving(true);
    const result = await setEntityUsageIntent(organizationId, entityId, conferenceId, parsed);
    setSaving(false);
    // The staffing banner reads this number server-side; without a refresh it
    // keeps asking for names until the next page load.
    if (result.success) router.refresh();
  }

  function handleChange(raw: string) {
    setValue(raw);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => commit(raw), 600);
  }

  return (
    <div className="mt-1 flex items-center gap-1 font-normal normal-case text-[10px] text-gray-400">
      <span>Using</span>
      <input
        type="number"
        min={0}
        max={totalSeats}
        value={value}
        onChange={(e) => handleChange(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        disabled={saving}
        className="w-10 rounded border border-gray-300 px-1 py-0.5 text-center text-xs text-gray-700 disabled:opacity-50"
      />
      <span>of {totalSeats}</span>
    </div>
  );
}

export default function PartnerProfile({
  organization,
  contacts,
  brandColors,
  viewerLevel,
  conferenceAttendance,
  orgAssignableUsers,
  assignableEntities,
  viewerUserId = null,
  pendingTransfer = null,
  transferCandidates = [],
  buyableExtras,
  currentConferenceId,
  exhibitorStatus = null,
  bigIdeasDayConference = null,
  newPartnerJoinedOn = null,
  sponsorTier,
  visibleLinks,
  hasGatedLinks,
  rawLinks,
  canEditLinks,
  partnerRFPs = [],
  partnerMarket = null,
  canRateMarket = false,
  marketRatings = [],
  canNudge = false,
  nudgeAvailableAt = null,
  renewalWindowOpen = false,
  graceDays = 30,
}: PartnerProfileProps) {
  // buyableExtras now includes offers the org already holds seats of (see
  // app/org/[slug]/page.tsx) — this looks up which ones, so those render as
  // HeldOfferCard (holdings-aware) instead of the plain buy-only OfferCard.
  // Offer id and entity id are the same id, confirmed against real data.
  const heldEntityById = new Map(assignableEntities.map((e) => [e.entityId, e]));
  const normalize = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
  const router = useRouter();
  const { permissionState, organizations, user } = useAuth();
  const userEmail = user?.email?.toLowerCase() ?? null;
  function isOwnContact(contact: VisibleContact): boolean {
    if (!userEmail) return false;
    const contactEmail = ((contact.work_email || contact.email) as string | null)?.toLowerCase();
    return !!contactEmail && contactEmail === userEmail;
  }
  const { editMode, canEditOrg } = useToolkit();
  // Badge/check-in status is a CSC staff concern, not something an org admin manages or needs to see.
  const isCscAdmin = viewerLevel === "admin" || viewerLevel === "super_admin";
  const [savingContactId, setSavingContactId] = useState<string | null>(null);
  const [attendanceError, setAttendanceError] = useState<string | null>(null);
  const [showCategoryEditor, setShowCategoryEditor] = useState(false);
  // Optimistic category value — updated immediately on save without a page reload
  const [categoryValue, setCategoryValue] = useState<string | null>(
    organization.primary_category ?? null
  );

  // Certifications — optimistic local state
  const [certifications, setCertifications] = useState<string[]>(
    Array.isArray(organization.certifications) ? (organization.certifications as string[]) : []
  );
  const [certSaving, setCertSaving] = useState(false);
  const [certError, setCertError] = useState<string | null>(null);

  // Exhibitor is DERIVED from booth ownership, never stored in
  // organizations.certifications — so it's passed to CertificationBadges as an
  // extra badge and is deliberately absent from the edit-mode toggle grid.
  // Nothing here can be turned on or off by hand; releasing the booth clears it.
  // "New Partner" is derived the same way — from the activation date, expiring
  // on its own after 90 days with nothing to clean up.
  const derivedBadges = [
    ...(newPartnerJoinedOn ? [newPartnerCertification(newPartnerJoinedOn)] : []),
    ...(exhibitorStatus
      ? [exhibitorCertification(exhibitorStatus.boothNumbers, exhibitorStatus.conferenceName)]
      : []),
    // Big Ideas Day follows the same list the Big Ideas Day page shows.
    ...(bigIdeasDayConference ? [bigIdeasDayCertification(bigIdeasDayConference)] : []),
  ];

  // CANCOLL — optimistic local state (admin only)
  const [cancollMember, setCancollMember] = useState<boolean>(
    organization.is_cancoll_member ?? false
  );
  const [cancollSaving, setCancollSaving] = useState(false);

  // Per-contact hidden state — keyed by contact.id. Overrides the DB value optimistically.
  const [contactHiddenOverrides, setContactHiddenOverrides] = useState<Record<string, boolean>>({});
  // Contact being edited in the edit modal (null = closed)
  const [editingContact, setEditingContact] = useState<VisibleContact | null>(null);
  const isContactHidden = (contact: VisibleContact) =>
    contact.id in contactHiddenOverrides ? contactHiddenOverrides[contact.id] : (contact.hidden ?? false);

  async function handleToggleContactHidden(contact: VisibleContact) {
    const current = isContactHidden(contact);
    const next = !current;
    setContactHiddenOverrides((prev) => ({ ...prev, [contact.id]: next }));
    const result = await setContactHidden(organization.id, contact.id, next);
    if (!result.success) {
      setContactHiddenOverrides((prev) => ({ ...prev, [contact.id]: current }));
    } else {
      window.dispatchEvent(new CustomEvent("csc:field-updated", {
        detail: { table: "contacts", column: "hidden", entityId: contact.id },
      }));
    }
  }

  // Check if current user can edit THIS organization
  const canEditThisOrg = canEditOrg(organization.id);
  const canEditConferenceAttendance =
    editMode &&
    (canEditThisOrg || permissionState === "admin" || permissionState === "super_admin");
  const isAdmin = permissionState === "admin" || permissionState === "super_admin";

  // Check if user is org_admin for THIS specific organization
  // True if the viewer belongs to this org in any capacity (admin or member).
  // Members of an org see their own page in full — no ProtectedSection gates.
  const isOrgAdminForThisOrg = organizations.some(
    (uo) => uo.organization.id === organization.id && uo.role === "org_admin"
  );
  const isOwnOrgPage = organizations.some(
    (uo) => uo.organization.id === organization.id
  );

  const handleToggleCertification = async (name: string) => {
    const previous = certifications;
    const next = certifications.includes(name)
      ? certifications.filter((c) => c !== name)
      : [...certifications, name];
    setCertifications(next);
    setCertSaving(true);
    setCertError(null);
    const result = await updateCertifications(organization.id, next);
    setCertSaving(false);

    // The result used to be discarded. A rejected save therefore left the chip
    // showing the state the user clicked while the database still held the old
    // one — indistinguishable from a save that worked until the next reload,
    // which is exactly how "it doesn't seem to be saving" gets reported. Roll
    // the optimistic flip back and say what happened.
    if (!result.success) {
      setCertifications(previous);
      setCertError(result.error ?? "Couldn't save that badge — try again.");
    }
  };

  const handleCancollSave = async () => {
    setCancollSaving(true);
    await updateCancollStatus(organization.id, cancollMember);
    setCancollSaving(false);
  };

  // Debug log
  console.log("[PartnerProfile] permissionState:", permissionState, "isOrgAdmin:", isOrgAdminForThisOrg);

  // ---------------------------------------------------------------------------
  // Helpers for rendering pre-masked contact fields
  // ---------------------------------------------------------------------------

  /** Check if a string looks like a masked teaser (initials, domain-only, etc.) */
  const isMaskedValue = (value: string): boolean => {
    if (/^[A-Z]\.\s[A-Z]\.$/.test(value)) return true;
    if (/^([A-Z]\.\s?)+$/.test(value.trim())) return true;
    if (value.startsWith("@")) return true;
    if (value.includes("•")) return true;
    return false;
  };

  /** Render a contact field (email or phone) that may be masked, null, or full */
  const renderContactField = (
    primary: string | null | undefined,
    fallback: string | null | undefined,
    type: "email" | "phone"
  ) => {
    const value = (primary || fallback) as string | null;
    if (!value) return <BlurredField placeholderWidth={type === "email" ? 20 : 12} />;
    if (isMaskedValue(value)) return <BlurredField maskedValue={value} />;
    // In edit mode the row itself is the control (opens the contact editor), so a
    // mailto:/tel: link here would swallow the click. Render plain text instead.
    if (editMode) return value;
    if (type === "email") {
      return (
        <a href={`mailto:${value}`} className="hover:text-[#1A1A1A] transition-colors">
          {value}
        </a>
      );
    }
    return (
      <a href={`tel:${value}`} className="hover:text-[#1A1A1A] transition-colors">
        {value}
      </a>
    );
  };

  // Which conference_people row (if any) represents each contact, scoped to
  // the current conference — reused for both "are they seated" lookups and
  // rendering their already-fetched badge/check-in status.
  const personIndex = useMemo(() => {
    const rows = conferenceAttendance.filter(
      (row) => row.conferenceId === currentConferenceId && row.assignmentStatus !== "canceled"
    );
    const byUserId = new Map<string, OrgConferencePersonInfo>();
    const byEmail = new Map<string, OrgConferencePersonInfo>();
    const byName = new Map<string, OrgConferencePersonInfo>();
    for (const row of rows) {
      const entry: OrgConferencePersonInfo = {
        personId: row.id,
        badgeStatus: row.badgeStatus,
        checkedInAt: row.checkedInAt,
      };
      if (row.userId) byUserId.set(row.userId, entry);
      const email = normalize(row.contactEmail);
      if (email && !byEmail.has(email)) byEmail.set(email, entry);
      const name = normalize(row.displayName);
      if (name && !byName.has(name)) byName.set(name, entry);
    }
    return { byUserId, byEmail, byName };
  }, [conferenceAttendance, currentConferenceId]);

  const resolveOrgUserForContact = (contact: VisibleContact) => {
    const directUserId = ((contact as unknown as { user_id?: string | null }).user_id ?? "").trim();
    if (directUserId) return { userId: directUserId };

    const contactEmail = normalize((contact.work_email ?? contact.email ?? "").toString());
    if (contactEmail) {
      const matched = orgAssignableUsers.find(
        (orgUser) => normalize(orgUser.email) === contactEmail
      );
      if (matched) return { userId: matched.userId };
    }

    const contactName = normalize((contact.name ?? "").toString());
    if (!contactName) return null;
    const matchedByName = orgAssignableUsers.find(
      (orgUser) => normalize(orgUser.displayName) === contactName
    );
    return matchedByName ? { userId: matchedByName.userId } : null;
  };

  /** Find this contact's conference_people row for the current conference, if one exists. */
  const findPersonForContact = (contact: VisibleContact): OrgConferencePersonInfo | null => {
    const orgUser = resolveOrgUserForContact(contact);
    const contactEmail = normalize((contact.work_email ?? contact.email ?? "").toString());
    const contactName = normalize((contact.name ?? "").toString());
    return (
      (orgUser ? personIndex.byUserId.get(orgUser.userId) : undefined) ||
      (contactEmail ? personIndex.byEmail.get(contactEmail) : undefined) ||
      (contactName ? personIndex.byName.get(contactName) : undefined) ||
      null
    );
  };

  const handleEntityToggle = async (
    contact: VisibleContact,
    entity: AssignableEntityColumn,
    checked: boolean
  ) => {
    if (!canEditConferenceAttendance || !currentConferenceId) return;
    const busyKey = `${contact.id}:${entity.entityId}`;
    setSavingContactId(busyKey);
    setAttendanceError(null);
    try {
      const person = findPersonForContact(contact);
      const existingSeat = person ? entity.seats.find((s) => s.holderPersonId === person.personId) : undefined;

      if (checked) {
        if (existingSeat) return;

        const freeSeat = entity.seats.find((s) => !s.holderPersonId);
        if (!freeSeat) {
          if (!entity.overageOffer || entity.overageOffer.soldOut || !entity.overageOffer.eligible) {
            setAttendanceError(`No additional ${entity.name} is available to purchase right now.`);
            return;
          }
          const confirmed = window.confirm(
            `This will add 1 more ${entity.name} to your cart for ${formatCents(entity.overageOffer.unitPriceCents)} — continue?`
          );
          if (!confirmed) return;
          const attendeeName = (contact.name ?? "").toString().trim() || undefined;
          const attendeeEmail =
            ((contact.work_email ?? contact.email ?? "") as string).toString().trim() || null;
          const cartResult = await addOfferToCart({
            conferenceId: currentConferenceId,
            organizationId: organization.id,
            offerEntityId: entity.entityId,
            quantity: 1,
            attendees: attendeeName ? [{ name: attendeeName, email: attendeeEmail }] : undefined,
          });
          if (!cartResult.success) {
            setAttendanceError(cartResult.error ?? "Failed to add to cart.");
            return;
          }
          dispatchConferenceCartUpdated(organization.id);
          setAttendanceError(
            attendeeName
              ? `Added ${entity.name} to your cart for ${contact.name} — check out to finish assigning it.`
              : `Added ${entity.name} to your cart — check out, then come back to assign it.`
          );
          return;
        }

        let personId = person?.personId ?? null;
        if (!personId) {
          const name = (contact.name ?? "").toString().trim();
          if (!name) {
            setAttendanceError("This contact needs a name before they can be assigned.");
            return;
          }
          const email = ((contact.work_email ?? contact.email ?? "") as string).toString().trim() || null;
          const added = await addConferenceAttendee(currentConferenceId, organization.id, {
            displayName: name,
            contactEmail: email,
          });
          if (!added.success) {
            setAttendanceError(added.error ?? "Failed to add attendee.");
            return;
          }
          personId = added.data.id;
        }

        const result = await allocateSeat(freeSeat.id, personId);
        if (!result.success) {
          setAttendanceError(result.error ?? "Failed to assign seat.");
          return;
        }
        if (result.data.warning) setAttendanceError(result.data.warning);
      } else {
        if (!existingSeat) return;
        const result = await deallocateSeat(existingSeat.id);
        if (!result.success) {
          setAttendanceError(result.error ?? "Failed to remove assignment.");
          return;
        }
      }
      router.refresh();
    } finally {
      setSavingContactId(null);
    }
  };

  // ── Org admin assignment ────────────────────────────────────────────────
  // Same shape as the conference columns: a checkbox per contact, editable
  // only in edit mode by someone who can manage this org.
  const canEditOrgAdmins =
    editMode &&
    (canEditThisOrg || permissionState === "admin" || permissionState === "super_admin");
  const showAdminColumn =
    canEditThisOrg || permissionState === "admin" || permissionState === "super_admin";
  const adminUserIds = new Set(
    orgAssignableUsers.filter((u) => u.role === "org_admin").map((u) => u.userId)
  );

  const getContactAdminState = (contact: VisibleContact) => {
    const orgUser = resolveOrgUserForContact(contact);
    return {
      isOrgAdmin: Boolean(orgUser && adminUserIds.has(orgUser.userId)),
      hasLogin: Boolean(orgUser),
    };
  };

  const getEntityAttendanceCell = (contact: VisibleContact, entity: AssignableEntityColumn) => {
    const person = findPersonForContact(contact);
    const checked = Boolean(person && entity.seats.some((s) => s.holderPersonId === person.personId));
    const busyKey = `${contact.id}:${entity.entityId}`;
    const disabled = !canEditConferenceAttendance || !currentConferenceId || savingContactId === busyKey;
    return { checked, disabled };
  };

  // Get primary color (first brand color, or fallback to partner blue)
  const rawPrimaryColor = brandColors[0]?.hex || "#1E3A5F";
  const primaryColor = rawPrimaryColor.startsWith("#") ? rawPrimaryColor : `#${rawPrimaryColor}`;

  const heroImage = organization.hero_image_url ?? null;
  const backgroundImage = organization.banner_url ?? null;

  // Get primary contact (first contact in list)
  const primaryContact = contacts[0] || null;

  // Parse categories from optimistic state (updates immediately after editor save)
  const categories = categoryValue
    ? categoryValue.split(",").map((c) => c.trim()).filter(Boolean)
    : [];
  const groupedCategories = groupCategories(categories);

  // Partner-specific marketing fields (typed) + NACS taxonomy (cast — added via migration)
  const highlightProductName = organization.highlight_product_name ?? null;
  const highlightProductDescription = organization.highlight_product_description ?? null;
  const highlightTheDeal = organization.highlight_the_deal ?? null;
  const orgExtra = organization as Record<string, unknown>;
  const nacsDepartment = (orgExtra.nacs_department as string | null) ?? null;
  const nacsClasses = (orgExtra.nacs_classes as string[] | null) ?? null;

  return (
    <div className="min-h-screen bg-[#EEEEF0] font-[family-name:var(--font-raleway)]" data-org-id={organization.id}>
      {/* Desktop Layout */}
      <div className="hidden lg:flex min-h-screen">

        {/* Left visual panel — sticky, exactly viewport height */}
        <div
          className="sticky top-0 h-screen flex-shrink-0 relative overflow-hidden"
          style={{ width: '51.61vw' }}
        >
          {/* Background image layer — behind hero strip and product overlay */}
          <div
            className="absolute inset-0 overflow-hidden group"
            data-onboarding="profile_background"
            data-flaggable
            data-field="organizations.banner_url"
            data-entity-id={organization.id}
          >
            {backgroundImage ? (
              <Image
                src={backgroundImage}
                alt=""
                fill
                className="object-cover object-center"
                unoptimized
              />
            ) : (
              <div className="w-full h-full bg-[#EEEEF0]" />
            )}
            {editMode && canEditThisOrg && (
              <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100 cursor-pointer">
                <div className="bg-white/90 rounded-full p-3 shadow-lg">
                  <svg className="w-6 h-6 text-emerald-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z" />
                  </svg>
                </div>
                <span className="absolute bottom-4 text-white text-sm font-medium drop-shadow">
                  {backgroundImage ? "Change background" : "Add background image"}
                </span>
              </div>
            )}
          </div>

          {/* Colorized Hero Strip — vw units so position is always relative to viewport */}
          <div
            className="absolute top-0 bottom-0 overflow-hidden group"
            style={{ left: '14.71vw', width: '23.79vw' }}
            data-onboarding="profile_hero"
            data-flaggable
            data-field="organizations.hero_image_url"
            data-entity-id={organization.id}
          >
            {heroImage ? (
              <ColorizedImage
                src={heroImage}
                color={primaryColor}
                alt={`${organization.name} product`}
                className="w-full h-full"
                intensity={0.6}
              />
            ) : (
              <div className="w-full h-full" style={{ backgroundColor: primaryColor }} />
            )}
            {editMode && canEditThisOrg && (
              <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100 cursor-pointer">
                <div className="bg-white/90 rounded-full p-4 shadow-lg">
                  <svg className="w-8 h-8 text-emerald-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z" />
                  </svg>
                </div>
                <span className="absolute bottom-4 text-white text-sm font-medium">
                  {heroImage ? "Change hero strip" : "Add hero strip image"}
                </span>
              </div>
            )}
          </div>

          {/* Product Overlay — anchored to bottom of the viewport panel */}
          {(organization.product_overlay_url || (editMode && canEditThisOrg)) && (
            <div
              className="absolute z-20 pointer-events-auto flex items-center justify-center group"
              style={{ left: '5.64vw', bottom: '0', width: '42.09vw', height: '42.09vw' }}
              data-flaggable
              data-field="organizations.product_overlay_url"
              data-entity-id={organization.id}
            >
              {organization.product_overlay_url ? (
                <Image
                  src={organization.product_overlay_url}
                  alt="Featured product"
                  width={2301}
                  height={2301}
                  className="max-w-full max-h-full object-contain"
                  style={{ filter: "drop-shadow(0 25px 50px rgba(0,0,0,0.4))" }}
                  unoptimized
                />
              ) : null}
              {editMode && canEditThisOrg && (
                <div className={`absolute inset-0 ${organization.product_overlay_url ? 'bg-black/0 group-hover:bg-black/40' : 'bg-gray-200/50'} transition-colors flex items-center justify-center ${organization.product_overlay_url ? 'opacity-0 group-hover:opacity-100' : 'opacity-100'} cursor-pointer rounded-lg`}>
                  <div className="bg-white/90 rounded-full p-3 shadow-lg">
                    <svg className="w-6 h-6 text-emerald-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                      <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z" />
                    </svg>
                  </div>
                  <span className="absolute bottom-8 text-white text-sm font-medium bg-black/50 px-3 py-1 rounded-full">
                    {organization.product_overlay_url ? 'Change' : 'Add'} product overlay
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Content Area — scrolls while left panel stays fixed */}
        <div
          className="relative z-10 flex-1 min-w-0"
          style={{
            paddingRight: '8.78vw',
            paddingTop: '108px',
            paddingBottom: '64px',
          }}
        >
          {/* Logo — 560x155px area */}
          <div style={{ width: '560px', height: '155px', marginBottom: '62px' }} data-onboarding="profile_logo" {...fieldProps("organizations", "logo_horizontal_url", organization.id, organization.id)}>
            {(organization.logo_horizontal_url || organization.logo_url) ? (
              <Image
                src={(organization.logo_horizontal_url || organization.logo_url) as string}
                alt={organization.name}
                width={560}
                height={155}
                className="w-full h-full object-contain object-left"
                unoptimized
              />
            ) : (
              <h1 className="text-4xl lg:text-6xl font-bold tracking-tight leading-[0.9] text-[#1A1A1A]">
                {organization.name.toUpperCase()}
              </h1>
            )}
          </div>

          {/* Booth number, stated plainly right under the logo. The matching
              circular mark rides in the Certifications & Standing row below. */}
          {exhibitorStatus && (
            <div className="-mt-[46px] mb-10">
              <ExhibitorBoothLine status={exhibitorStatus} />
            </div>
          )}

          {/* Directory Mark — separate SQUARE logo used on the map & directory cards.
              Edit-mode only so the public profile stays focused on the horizontal logo above. */}
          {editMode && canEditThisOrg && (
            <div className="mb-10">
              <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">Directory Mark</h3>
              <div className="flex items-start gap-4">
                <div
                  className="w-20 h-20 rounded-full border border-gray-200 bg-white flex items-center justify-center overflow-hidden cursor-pointer flex-shrink-0"
                  {...fieldProps("organizations", "logo_url", organization.id, organization.id)}
                >
                  {organization.logo_url ? (
                    <Image
                      src={organization.logo_url}
                      alt={`${organization.name} directory mark`}
                      width={80}
                      height={80}
                      className="w-full h-full object-contain"
                      unoptimized
                    />
                  ) : (
                    <span className="text-[11px] text-gray-400 text-center leading-tight px-1">Add mark</span>
                  )}
                </div>
                <p className="text-xs text-gray-400 max-w-xs leading-relaxed">
                  Square mark shown on the map and in directory cards. Your full horizontal logo at the top of this page is set separately.
                </p>
              </div>
            </div>
          )}

          {/* Categories — primary prominent, secondaries below */}
          {(categories.length > 0 || (editMode && canEditThisOrg)) && (
            <div className="mb-10 space-y-3" data-onboarding="profile_categories">
              {groupedCategories.map((group, i) => (
                <div key={group.parent}>
                  {/* Parent badge */}
                  <div className="flex items-center gap-3 mb-2">
                    {i === 0 ? (
                      <span
                        className="px-5 py-1.5 rounded-full text-sm font-semibold uppercase tracking-wider bg-transparent"
                        style={{ color: primaryColor, boxShadow: `0 0 0 2px white, 0 0 0 4px ${primaryColor}` }}
                      >
                        {group.parent}
                      </span>
                    ) : (
                      <span className="px-3 py-1 rounded-full text-xs font-medium text-gray-500 border border-gray-300 bg-white/60">
                        {group.parent}
                      </span>
                    )}
                    {i === 0 && editMode && canEditThisOrg && (
                      <button
                        onClick={() => setShowCategoryEditor(true)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border border-dashed border-gray-300 text-gray-400 hover:border-gray-500 hover:text-gray-600 transition-colors bg-transparent"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                        </svg>
                        Edit
                      </button>
                    )}
                  </div>
                  {/* Subcategory chips */}
                  {group.subs.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 ml-1">
                      {group.subs.map((sub) => (
                        <span
                          key={sub}
                          className="px-2.5 py-0.5 rounded-full text-xs text-gray-500 bg-gray-100 border border-gray-200"
                        >
                          {sub}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {/* Empty state edit button */}
              {categories.length === 0 && editMode && canEditThisOrg && (
                <button
                  onClick={() => setShowCategoryEditor(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border border-dashed border-gray-300 text-gray-400 hover:border-gray-500 hover:text-gray-600 transition-colors"
                >
                  Add categories
                </button>
              )}
            </div>
          )}

          {(isCscAdmin || isOrgAdminForThisOrg) &&
            isOrgInGrace(organization.membership_status ?? null) && (
              <GracePeriodBanner
                status={organization.membership_status ?? null}
                gracePeriodStartedAt={organization.grace_period_started_at ?? null}
                graceDays={graceDays}
                renewalHref={`/org/${organization.slug}`}
              />
            )}

          {(isCscAdmin || isOrgAdminForThisOrg) &&
            (renewalWindowOpen || !isOrgAccessActive(organization.membership_status ?? null)) && (
              <RenewMembershipCard
                organizationId={organization.id}
                membershipStatus={organization.membership_status ?? null}
                membershipExpiresAt={organization.membership_expires_at ?? null}
              />
            )}

          {/* Sponsor tier badge */}
          {sponsorTier && (
            <div className="flex items-center gap-2 mb-8">
              <TierIconPreview icon={sponsorTier.icon ?? "shield"} color={sponsorTier.color} size={20} />
              <span className="text-sm font-semibold" style={{ color: sponsorTier.color }}>
                {sponsorTier.name} Sponsor
              </span>
            </div>
          )}

          {/* Vendor Contact — Members and above can see — partners and public are gated */}
          {primaryContact && (
            <ProtectedSection
              bypass={isOwnOrgPage}
              requiredPermission="member"
            >
              <div className="mb-10">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                  Vendor Contact
                </h3>
                <div className="flex flex-wrap gap-8 text-gray-500">
                  <span data-flaggable data-field="contacts.work_email" data-entity-id={primaryContact.id}>
                    {renderContactField(primaryContact.work_email as string | null, primaryContact.email as string | null, "email")}
                  </span>
                  <span data-flaggable data-field="contacts.work_phone_number" data-entity-id={primaryContact.id}>
                    {renderContactField(primaryContact.work_phone_number as string | null, primaryContact.phone as string | null, "phone")}
                  </span>
                  <span data-flaggable data-field="organizations.website" data-entity-id={organization.id}>
                    {organization.website ? (
                      <a
                        href={(organization.website as string).startsWith('http') ? (organization.website as string) : `https://${organization.website}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:text-[#1A1A1A] transition-colors"
                      >
                        {organization.website as string}
                      </a>
                    ) : "—"}
                  </span>
                </div>
              </div>
            </ProtectedSection>
          )}

          {/* Description
              Shows for an editor even when empty. The Toolkit's inline editor
              binds to the [data-field][data-entity-id] anchor below, so with
              the old value-only gate there was nothing in the DOM to click and
              a blank description could never be filled in from this page —
              only onboarding and the partner application form could write it,
              which left every partner who skipped onboarding stuck without
              one. Same shape as the categories and certifications blocks. */}
          {(organization.company_description || (editMode && canEditThisOrg)) && (
            <div className="mb-10" data-onboarding="profile_description">
              <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                Description
              </h3>
              <p
                className={
                  organization.company_description
                    ? "text-gray-600 leading-relaxed"
                    : EMPTY_SLOT_CLASS
                }
                data-flaggable
                data-field="organizations.company_description"
                data-entity-id={organization.id}
                // Seed the editor from the stored value, not the rendered text.
                // The Toolkit reads data-raw-value first and falls back to
                // textContent, so without this an empty slot opens the textarea
                // pre-filled with the placeholder and a straight Save writes
                // "Add a company description" in as the real description.
                data-raw-value={organization.company_description ? undefined : ""}
              >
                {organization.company_description || "Add a company description"}
              </p>
            </div>
          )}

          {/* Certifications & Standing — self-declared certs, CANCOLL (member-gated),
              and the derived Exhibitor badge. Not all certifications, hence the name. */}
          {(certifications.length > 0 || cancollMember || derivedBadges.length > 0 || (editMode && (isOrgAdminForThisOrg || isAdmin))) && (
            <div className="mb-10">
              <div className="flex items-center gap-3 mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">
                  Certifications &amp; Standing
                </h3>
                {(certSaving || cancollSaving) && (
                  <span className="text-[10px] text-gray-400">Saving…</span>
                )}
                {certError && !certSaving && (
                  <span className="text-[10px] text-red-600" role="alert">{certError}</span>
                )}
              </div>

              {editMode && (isOrgAdminForThisOrg || isAdmin) ? (
                <div className="flex flex-wrap gap-3">
                  {/* Self-declared certifications */}
                  {CERTIFICATIONS.map((cert) => {
                    const active = certifications.includes(cert.name);
                    return (
                      <button
                        key={cert.slug}
                        type="button"
                        onClick={() => handleToggleCertification(cert.name)}
                        disabled={certSaving}
                        className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium border transition-all ${
                          active
                            ? "bg-gray-900 text-white border-gray-900"
                            : "bg-white text-gray-500 border-gray-300 hover:border-gray-500"
                        }`}
                      >
                        <img src={`/certifications/${cert.filename ?? cert.slug + ".svg"}`} alt="" className="w-5 h-5 rounded-full" />
                        {cert.name}
                        {active && <span className="text-white/70">✓</span>}
                      </button>
                    );
                  })}
                  {/* CANCOLL — admin-only toggle */}
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={async () => {
                        const next = !cancollMember;
                        setCancollMember(next);
                        setCancollSaving(true);
                        await updateCancollStatus(organization.id, next);
                        setCancollSaving(false);
                      }}
                      disabled={cancollSaving}
                      className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium border transition-all ${
                        cancollMember
                          ? "bg-gray-900 text-white border-gray-900"
                          : "bg-white text-gray-500 border-gray-300 hover:border-gray-500"
                      }`}
                    >
                      <img src="/certifications/CANCOLL.jpeg" alt="" className="w-5 h-5 rounded-full object-cover" />
                      CANCOLL
                      {cancollMember && <span className="text-white/70">✓</span>}
                    </button>
                  )}
                  {/* Exhibitor — shown so the edit view matches the public one,
                      but not a toggle: it follows the booth, not a choice. */}
                  {exhibitorStatus && (
                    <span
                      title="Automatic — granted by holding a booth. Not editable."
                      className="flex items-center gap-2 rounded-full border border-dashed border-[#16345a]/40 bg-white px-3 py-1.5 text-xs font-medium text-[#16345a]"
                    >
                      <img src="/certifications/exhibitor-2027.svg" alt="" className="w-5 h-5 rounded-full" />
                      Exhibitor
                      <span className="text-gray-400">auto</span>
                    </span>
                  )}
                  {/* Big Ideas Day — same: it follows taking part, not a choice. */}
                  {bigIdeasDayConference && (
                    <span
                      title="Automatic. Granted by taking part in Big Ideas Day. Not editable."
                      className="flex items-center gap-2 rounded-full border border-dashed border-[#16345a]/40 bg-white px-3 py-1.5 text-xs font-medium text-[#16345a]"
                    >
                      <img src="/certifications/big-ideas-day-2027.svg" alt="" className="w-5 h-5 rounded-full" />
                      Big Ideas Day Contributor
                      <span className="text-gray-400">auto</span>
                    </span>
                  )}
                </div>
              ) : (
                /* View mode.
                   showCancoll: the server already applied the reciprocal CANCOLL
                   rule (lib/visibility/cancoll.ts) and stripped the name for
                   anyone who doesn't qualify, so its presence in the array IS
                   the permission. This used to re-decide it from viewerLevel,
                   which asked "is a CSC member" rather than "is in the
                   purchasing group". */
                <CertificationBadges
                  certifications={certifications}
                  size="md"
                  showCancoll={certifications.includes(CANCOLL_CERT.name)}
                  extraBadges={derivedBadges}
                />
              )}
            </div>
          )}

          {/* Featured Product
              Shows for an editor even when empty, name and description both:
              same shape as Description above, and for the same reason (the
              Toolkit can only edit an anchor that is in the DOM). */}
          {(highlightProductName || (editMode && canEditThisOrg)) && (
            <div className="mb-10" data-onboarding="profile_featured_product">
              <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                Featured Product
              </h3>
              <p
                className={
                  highlightProductName
                    ? "text-base font-semibold mb-1"
                    : `${EMPTY_SLOT_CLASS} mb-2`
                }
                style={highlightProductName ? { color: primaryColor } : undefined}
                data-flaggable
                data-field="organizations.highlight_product_name"
                data-entity-id={organization.id}
                data-raw-value={highlightProductName ? undefined : ""}
              >
                {highlightProductName || "Add a featured product"}
              </p>
              {(highlightProductDescription || (editMode && canEditThisOrg)) && (
                <p
                  className={
                    highlightProductDescription
                      ? "text-gray-600 leading-relaxed"
                      : EMPTY_SLOT_CLASS
                  }
                  data-flaggable
                  data-field="organizations.highlight_product_description"
                  data-entity-id={organization.id}
                  data-raw-value={highlightProductDescription ? undefined : ""}
                >
                  {highlightProductDescription || "Add a line about your featured product"}
                </p>
              )}
            </div>
          )}

          {/* Current Offer: shows for an editor even when empty, as above. */}
          {(highlightTheDeal || (editMode && canEditThisOrg)) && (
            <div
              className="mb-10 px-5 py-4 rounded-xl border"
              style={{ borderColor: primaryColor + "40", backgroundColor: primaryColor + "0D" }}
            >
              <p className="text-xs uppercase tracking-wider font-semibold mb-1" style={{ color: primaryColor }}>
                Current Offer
              </p>
              <p
                className={
                  highlightTheDeal
                    ? "text-gray-700 text-sm leading-relaxed"
                    : `${EMPTY_SLOT_CLASS} text-sm`
                }
                data-flaggable
                data-field="organizations.highlight_the_deal"
                data-entity-id={organization.id}
                data-raw-value={highlightTheDeal ? undefined : ""}
              >
                {highlightTheDeal || "Add a current offer"}
              </p>
            </div>
          )}

          {/* Links & Documents */}
          <div className="mb-12" data-onboarding="partner_links">
            <PartnerLinksSection
              orgId={organization.id}
              orgName={organization.name}
              primaryColor={primaryColor}
              viewerLevel={viewerLevel}
              visibleLinks={visibleLinks}
              hasGated={hasGatedLinks}
              rawLinks={rawLinks}
              canEdit={canEditLinks}
            />
          </div>

          {/* Your Market — inline top 10, org members only */}
          {partnerMarket && partnerMarket.topMatches.length > 0 && (
            <div className="mb-12">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Your Market</h3>
                <span className="text-xs text-gray-400">{partnerMarket.totalMatches} stores</span>
              </div>
              <div className="space-y-1.5">
                {partnerMarket.topMatches.map((match) => {
                  const contact = match.buyer ?? match.primaryContact;
                  return (
                    <div key={match.orgId} className="flex items-start gap-2.5 rounded-lg border border-gray-100 px-3 py-2.5 hover:border-gray-200 hover:bg-gray-50/50 transition-all">
                      <span className={`mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0 ${match.confidence === "high" ? "bg-green-500" : match.confidence === "medium" ? "bg-amber-400" : "bg-gray-300"}`} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-baseline gap-1.5 flex-wrap">
                          <a href={`/org/${match.orgSlug}`} className="text-xs font-semibold text-[#1A1A1A] hover:text-[#EE2A2E] transition-colors">{match.orgName}</a>
                          {match.province && <span className="text-[10px] text-gray-400">{match.province}</span>}
                        </div>
                        {contact && (
                          <p className="text-[10px] text-gray-500 mt-0.5 truncate">
                            {contact.name ?? ""}
                            {contact.email && <span className="text-gray-400"> · {contact.email}</span>}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Staffing/Contacts Table — Members and above can see — partners and public are gated */}
          {(contacts.length > 0 || (editMode && canEditThisOrg)) && (
            <ProtectedSection
              bypass={isOwnOrgPage}
              requiredPermission="member"
            >
              <div id="team" className="scroll-mt-20">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-4">
                  Staffing
                </h3>
                {/*
                  The one thing this table never said.

                  A reminder sends an org admin straight here to name the
                  people on their seats. With edit mode off the table lists
                  whoever is already a contact and offers no way to add
                  anyone, so an admin whose attendee is not yet listed meets
                  a grid, a count of open seats, and no door. Walking it as a
                  partner persona, that reads as broken rather than as
                  "switch something on".

                  Shown only when it is actually the answer: they can edit,
                  they are not already editing, and a seat is genuinely
                  waiting. Not a fifth callout component — ToolkitCallout,
                  OrgOnboardingCallout, DirectoryOnboardingCallout and
                  SurveyFlagCallout already exist, and none of them fires on
                  this state. This is one line in the section that has the
                  problem.
                */}
                {/*
                  "Still need names" means short of what the org said it will
                  use (intendedQuantity, from declaredSeatsToFill), not short
                  of what it bought. Rains bought 4, set "using 1 of 4", and
                  this kept asking for three more people.

                  The "Using" control sits here as well as in the Edit-mode
                  header, because a person who is only sending one never needs
                  Edit and never found it there.
                */}
                {(() => {
                  const short = assignableEntities.filter(
                    (e) =>
                      e.seats.filter((s) => s.holderPersonId).length <
                      (e.intendedQuantity ?? e.seats.length)
                  );
                  if (!canEditThisOrg || editMode || short.length === 0) return null;
                  const declarable = currentConferenceId ? short.filter((e) => e.seats.length > 1) : [];
                  return (
                    <div className="-mt-2 mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      <p>
                        Seats here still need names. Open the toolkit (bottom right) and choose{" "}
                        <strong>Edit</strong> to add someone, then tick the column for what they are
                        getting.
                      </p>
                      {declarable.length > 0 ? (
                        <div className="mt-2">
                          <p>Not sending everyone? Tell us how many you will use and we will stop asking.</p>
                          {declarable.map((entity) => (
                            <div key={entity.entityId} className="mt-1 flex items-center gap-2">
                              <span className="font-medium">{entity.name}:</span>
                              <UsageIntentInput
                                organizationId={organization.id}
                                entityId={entity.entityId}
                                conferenceId={currentConferenceId!}
                                totalSeats={entity.seats.length}
                                initialValue={entity.intendedQuantity ?? entity.seats.length}
                              />
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })()}
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wider text-gray-500">
                      <th className="pb-2 pr-4 font-semibold">Name</th>
                      <th className="pb-2 pr-4 font-semibold">Email</th>
                      <th className="pb-2 pr-4 font-semibold">Role</th>
                      <th className="pb-2 pr-4 font-semibold">Phone</th>
                      {assignableEntities.map((entity) => (
                        <th key={entity.entityId} className="pb-2 pl-3 font-semibold align-bottom">
                          <div>{entity.name}</div>
                          {editMode && canEditThisOrg && currentConferenceId && entity.seats.length > 1 && (
                            <UsageIntentInput
                              organizationId={organization.id}
                              entityId={entity.entityId}
                              conferenceId={currentConferenceId}
                              totalSeats={entity.seats.length}
                              initialValue={entity.intendedQuantity ?? entity.seats.length}
                            />
                          )}
                        </th>
                      ))}
                      {showAdminColumn && <th className="pb-2 pl-3 font-semibold">Admin</th>}
                      {isCscAdmin && <th className="pb-2 pl-3 font-semibold">Badge</th>}
                      {isCscAdmin && <th className="pb-2 pl-3 font-semibold">Check-in</th>}
                      {editMode && canEditThisOrg ? <th className="pb-2 pl-4 font-semibold">Actions</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {contacts.map((contact) => (
                      (() => {
                        const person = findPersonForContact(contact);
                        return (
                      <tr
                        key={contact.id}
                        className={`border-b border-gray-200 ${isContactHidden(contact) ? "opacity-50" : ""} ${(editMode && canEditThisOrg) || isOwnContact(contact) ? "cursor-pointer hover:bg-gray-50" : ""}${isOwnContact(contact) && !editMode ? " ring-1 ring-inset ring-[#EE2A2E]/20" : ""}`}
                        data-flaggable
                        onClick={(editMode && canEditThisOrg) || isOwnContact(contact) ? (e) => {
                          if ((e.target as HTMLElement).closest('[data-deletable]')) return;
                          setEditingContact(contact);
                        } : undefined}
                      >
                        <td className="py-2 pr-4 text-[#1A1A1A]" {...(!editMode ? fieldProps("contacts", "name", contact.id, organization.id) : {})}>
                          {contact.name ? (
                            isMaskedValue(contact.name as string) ? <BlurredField maskedValue={contact.name as string} /> : (contact.name as string)
                          ) : "—"}
                        </td>
                        <td className="py-2 pr-4 text-gray-400" {...(!editMode ? fieldProps("contacts", "work_email", contact.id, organization.id) : {})}>
                          {renderContactField(contact.work_email as string | null, contact.email as string | null, "email")}
                        </td>
                        <td className="py-2 pr-4 text-gray-400" {...(!editMode ? fieldProps("contacts", "role_title", contact.id, organization.id) : {})}>
                          {contact.role_title ? (contact.role_title as string) : "—"}
                        </td>
                        <td className="py-2 text-gray-400" {...(!editMode ? fieldProps("contacts", "work_phone_number", contact.id, organization.id) : {})}>
                          {renderContactField(contact.work_phone_number as string | null, contact.phone as string | null, "phone")}
                        </td>
                        {assignableEntities.map((entity) => {
                          const cell = getEntityAttendanceCell(contact, entity);
                          return (
                            <td key={entity.entityId} className="py-2 pl-3 text-xs" onClick={(e) => e.stopPropagation()} /* conference checkbox — intentional */>
                              <input
                                type="checkbox"
                                aria-label={`${entity.name} for ${contact.name ?? "contact"}`}
                                checked={cell.checked}
                                disabled={cell.disabled}
                                onChange={(event) => void handleEntityToggle(contact, entity, event.target.checked)}
                                className="h-4 w-4"
                              />
                            </td>
                          );
                        })}
                        {showAdminColumn && (() => {
                          const adminState = getContactAdminState(contact);
                          return (
                            <td className="py-2 pl-3 text-xs" onClick={(e) => e.stopPropagation()} /* admin checkbox — intentional */>
                              <ContactAdminToggle
                                organizationId={organization.id}
                                contactId={contact.id}
                                contactName={(contact.name as string | null) ?? null}
                                isAdmin={adminState.isOrgAdmin}
                                hasLogin={adminState.hasLogin}
                                disabled={!canEditOrgAdmins}
                                onError={setAttendanceError}
                              />
                            </td>
                          );
                        })()}
                        {isCscAdmin && <td className="py-2 pl-3 text-gray-400">{person?.badgeStatus ?? "—"}</td>}
                        {isCscAdmin && <td className="py-2 pl-3 text-gray-400">{person?.checkedInAt ? "Checked in" : "—"}</td>}
                        {/* Delete button - only visible in edit mode */}
                        {editMode && canEditThisOrg && (
                          <td className="py-2 pl-4 w-10">
                            <div
                              className="p-1 text-red-400 hover:text-red-600 hover:bg-red-50 cursor-pointer rounded transition-colors"
                              data-entity-id={contact.id}
                              data-deletable
                            >
                              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                              </svg>
                            </div>
                          </td>
                        )}
                      </tr>
                        );
                      })()
                    ))}
                    {/* Add Contact row - only visible in edit mode for admins */}
                    {editMode && canEditThisOrg && (
                      <tr
                        className="border-b border-gray-200 hover:bg-emerald-50 cursor-pointer transition-colors"
                        data-add-contact
                        data-organization-id={organization.id}
                      >
                        <td colSpan={4 + assignableEntities.length + (showAdminColumn ? 1 : 0) + (isCscAdmin ? 2 : 0)} className="py-3 text-center text-emerald-600 font-medium">
                          <span className="flex items-center justify-center gap-2">
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                            </svg>
                            Add a new contact
                          </span>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
                {attendanceError ? (
                  <p className="mt-2 text-xs text-red-600">{attendanceError}</p>
                ) : null}
                {showAdminColumn && (
                  <AdminHandoverSection
                    organizationId={organization.id}
                    orgSlug={organization.slug ?? ""}
                    viewerUserId={viewerUserId}
                    candidates={transferCandidates}
                    pendingTransfer={pendingTransfer}
                  />
                )}
                {/* Add-ons are secondary to the roster above — nice to have, not required, so they sit below the names. */}
                {buyableExtras.length > 0 ? (
                  <div className="mt-4 grid gap-3 sm:grid-cols-2">
                    {buyableExtras.map((offer) => {
                      const heldEntity = heldEntityById.get(offer.id);
                      return heldEntity ? (
                        <HeldOfferCard
                          key={offer.id}
                          offer={offer}
                          entity={heldEntity}
                          conferenceId={currentConferenceId ?? ""}
                          organizationId={organization.id}
                          contacts={contacts}
                        />
                      ) : (
                        <OfferCard
                          key={offer.id}
                          offer={offer}
                          conferenceId={currentConferenceId ?? ""}
                          organizationId={organization.id}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </ProtectedSection>
          )}

        </div>
        {/* end content area */}
      </div>
      {/* end desktop flex */}

      {/* Mobile Layout */}
      <div className="lg:hidden">
        <div className="h-64 relative overflow-hidden">
          {heroImage ? (
            <ColorizedImage
              src={heroImage}
              color={primaryColor}
              alt={`${organization.name} product`}
              className="w-full h-full"
              intensity={0.6}
            />
          ) : (
            <div className="w-full h-full" style={{ backgroundColor: primaryColor }} />
          )}
          {organization.product_overlay_url && (
            <div className="absolute bottom-0 left-4 translate-y-1/3">
              <Image
                src={organization.product_overlay_url}
                alt="Featured product"
                width={160}
                height={200}
                className="object-contain"
                style={{ filter: "drop-shadow(0 15px 30px rgba(0,0,0,0.4))" }}
                unoptimized
              />
            </div>
          )}
        </div>

        <div className="p-8">
          {/* Logo */}
          <div className="mb-6">
            {(organization.logo_horizontal_url || organization.logo_url) ? (
              <Image
                src={(organization.logo_horizontal_url || organization.logo_url) as string}
                alt={organization.name}
                width={300}
                height={80}
                className="h-16 w-auto object-contain"
                unoptimized
              />
            ) : (
              <h1 className="text-3xl font-bold text-[#1A1A1A]">
                {organization.name.toUpperCase()}
              </h1>
            )}
            {exhibitorStatus && (
              <div className="mt-2">
                <ExhibitorBoothLine status={exhibitorStatus} />
              </div>
            )}
          </div>

          {(isCscAdmin || isOrgAdminForThisOrg) &&
            isOrgInGrace(organization.membership_status ?? null) && (
              <GracePeriodBanner
                status={organization.membership_status ?? null}
                gracePeriodStartedAt={organization.grace_period_started_at ?? null}
                graceDays={graceDays}
                renewalHref={`/org/${organization.slug}`}
              />
            )}

          {(isCscAdmin || isOrgAdminForThisOrg) &&
            (renewalWindowOpen || !isOrgAccessActive(organization.membership_status ?? null)) && (
              <RenewMembershipCard
                organizationId={organization.id}
                membershipStatus={organization.membership_status ?? null}
                membershipExpiresAt={organization.membership_expires_at ?? null}
              />
            )}

          {/* Categories — grouped with subcategories */}
          {(categories.length > 0 || (editMode && canEditThisOrg)) && (
            <div className="mb-6 space-y-2">
              {groupedCategories.map((group, i) => (
                <div key={group.parent}>
                  <div className="flex items-center gap-2 mb-1.5">
                    {i === 0 ? (
                      <span
                        className="px-4 py-1.5 rounded-full text-xs font-semibold uppercase tracking-wider bg-transparent"
                        style={{ color: primaryColor, boxShadow: `0 0 0 2px white, 0 0 0 3px ${primaryColor}` }}
                      >
                        {group.parent}
                      </span>
                    ) : (
                      <span className="px-3 py-1 rounded-full text-xs font-medium text-gray-500 border border-gray-300 bg-white/60">
                        {group.parent}
                      </span>
                    )}
                    {i === 0 && editMode && canEditThisOrg && (
                      <button
                        onClick={() => setShowCategoryEditor(true)}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border border-dashed border-gray-300 text-gray-400 hover:border-gray-500 hover:text-gray-600 transition-colors"
                      >
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                        </svg>
                        Edit
                      </button>
                    )}
                  </div>
                  {group.subs.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 ml-1">
                      {group.subs.map((sub) => (
                        <span key={sub} className="px-2 py-0.5 rounded-full text-xs text-gray-500 bg-gray-100 border border-gray-200">
                          {sub}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {categories.length === 0 && editMode && canEditThisOrg && (
                <button onClick={() => setShowCategoryEditor(true)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border border-dashed border-gray-300 text-gray-400 hover:border-gray-500 hover:text-gray-600 transition-colors">
                  Add categories
                </button>
              )}
            </div>
          )}

          {/* Vendor Contact — Members and above can see */}
          {primaryContact && (
            <ProtectedSection
              bypass={isOwnOrgPage}
              requiredPermission="member"
            >
              <div className="mb-8">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                  Vendor Contact
                </h3>
                <div className="flex flex-wrap gap-4 text-gray-500 text-sm">
                  <span data-flaggable data-field="contacts.work_email" data-entity-id={primaryContact.id}>
                    {renderContactField(primaryContact.work_email as string | null, primaryContact.email as string | null, "email")}
                  </span>
                  <span data-flaggable data-field="contacts.work_phone_number" data-entity-id={primaryContact.id}>
                    {renderContactField(primaryContact.work_phone_number as string | null, primaryContact.phone as string | null, "phone")}
                  </span>
                  <span data-flaggable data-field="organizations.website" data-entity-id={organization.id}>
                    {organization.website ? (
                      <a href={(organization.website as string).startsWith('http') ? (organization.website as string) : `https://${organization.website}`} target="_blank" rel="noopener noreferrer" className="hover:text-[#1A1A1A] transition-colors">{organization.website as string}</a>
                    ) : "—"}
                  </span>
                </div>
              </div>
            </ProtectedSection>
          )}

          {/* Description — see the note on the other layout's copy above. */}
          {(organization.company_description || (editMode && canEditThisOrg)) && (
            <div className="mb-8">
              <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                Description
              </h3>
              <p
                className={
                  organization.company_description
                    ? "text-gray-600 text-sm leading-relaxed"
                    : "text-gray-400 text-sm italic leading-relaxed cursor-pointer border border-dashed border-gray-300 rounded-lg px-3 py-2 hover:border-gray-500 hover:text-gray-600 transition-colors"
                }
                data-flaggable
                data-field="organizations.company_description"
                data-entity-id={organization.id}
                // See the note on the other layout's copy — keeps the
                // placeholder out of the editor, and out of the database.
                data-raw-value={organization.company_description ? undefined : ""}
              >
                {organization.company_description || "Add a company description"}
              </p>
            </div>
          )}

          {/* Featured Product */}
          {highlightProductName && (
            <div className="mb-6">
              <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-3">
                Featured Product
              </h3>
              <p className="text-sm font-semibold mb-1" style={{ color: primaryColor }}>
                {highlightProductName}
              </p>
              {highlightProductDescription && (
                <p className="text-gray-600 text-sm leading-relaxed">{highlightProductDescription}</p>
              )}
            </div>
          )}

          {/* Current Offer */}
          {highlightTheDeal && (
            <div
              className="mb-6 px-4 py-3 rounded-xl border"
              style={{ borderColor: primaryColor + "40", backgroundColor: primaryColor + "0D" }}
            >
              <p className="text-xs uppercase tracking-wider font-semibold mb-1" style={{ color: primaryColor }}>
                Current Offer
              </p>
              <p className="text-gray-700 text-sm leading-relaxed">{highlightTheDeal}</p>
            </div>
          )}

          {/* Links & Documents */}
          <div className="mb-8">
            <PartnerLinksSection
              orgId={organization.id}
              orgName={organization.name}
              primaryColor={primaryColor}
              viewerLevel={viewerLevel}
              visibleLinks={visibleLinks}
              hasGated={hasGatedLinks}
              rawLinks={rawLinks}
              canEdit={canEditLinks}
            />
          </div>

          {/* Staffing — Names visible, contact details blurred for public */}
          {(contacts.length > 0 || (editMode && canEditThisOrg)) && (
            <ProtectedSection
              bypass={isOwnOrgPage}
              requiredPermission="member"
            >
              <div>
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold mb-4">
                  Staffing
                </h3>
                <div className="space-y-3">
                  {contacts.map((contact) => (
                    (() => {
                      const person = findPersonForContact(contact);
                      return (
                    <div
                      key={contact.id}
                      className={`border-b border-gray-200 pb-3 flex justify-between items-start ${isContactHidden(contact) ? "opacity-50" : ""}`}
                      data-flaggable
                    >
                      <div className={(editMode && canEditThisOrg) || isOwnContact(contact) ? "flex-1 cursor-pointer" : "flex-1"} onClick={(editMode && canEditThisOrg) || isOwnContact(contact) ? () => setEditingContact(contact) : undefined}>
                        <div className="font-medium text-[#1A1A1A]" {...fieldProps("contacts", "name", contact.id, organization.id)}>
                          {contact.name ? (
                            isMaskedValue(contact.name as string) ? <BlurredField maskedValue={contact.name as string} /> : (contact.name as string)
                          ) : "—"}
                        </div>
                        <div className="text-sm text-gray-400" {...fieldProps("contacts", "role_title", contact.id, organization.id)}>
                          {contact.role_title ? (contact.role_title as string) : "—"}
                        </div>
                        <div className="text-sm text-gray-400" {...fieldProps("contacts", "work_email", contact.id, organization.id)}>
                          {renderContactField(contact.work_email as string | null, contact.email as string | null, "email")}
                        </div>
                        {assignableEntities.map((entity) => {
                          const cell = getEntityAttendanceCell(contact, entity);
                          return (
                            <div key={entity.entityId} className="text-xs mt-1 font-medium">
                              <label className="inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                                <span>{entity.name}</span>
                                <input
                                  type="checkbox"
                                  aria-label={`${entity.name} for ${contact.name ?? "contact"}`}
                                  checked={cell.checked}
                                  disabled={cell.disabled}
                                  onChange={(event) => void handleEntityToggle(contact, entity, event.target.checked)}
                                  className="h-4 w-4"
                                />
                              </label>
                            </div>
                          );
                        })}
                        {showAdminColumn && (() => {
                          const adminState = getContactAdminState(contact);
                          return (
                            <div className="text-xs mt-1 font-medium">
                              <label className="inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                                <span>Admin</span>
                                <ContactAdminToggle
                                  organizationId={organization.id}
                                  contactId={contact.id}
                                  contactName={(contact.name as string | null) ?? null}
                                  isAdmin={adminState.isOrgAdmin}
                                  hasLogin={adminState.hasLogin}
                                  disabled={!canEditOrgAdmins}
                                  onError={setAttendanceError}
                                />
                              </label>
                            </div>
                          );
                        })()}
                        {isCscAdmin && person ? (
                          <div className="text-[11px] text-gray-400 mt-1">
                            Badge: {person.badgeStatus} · {person.checkedInAt ? "Checked in" : "Not checked in"}
                          </div>
                        ) : null}
                      </div>
                      {/* Actions — eye toggle + delete, only in edit mode */}
                      {editMode && canEditThisOrg && (
                        <div className="ml-2 flex flex-col gap-1 items-center">
                          {/* Visibility toggle */}
                          <button
                            onClick={() => void handleToggleContactHidden(contact)}
                            title={isContactHidden(contact) ? "Hidden from the community — click to show" : "Visible to the community — click to hide"}
                            className={`p-1.5 rounded border transition-colors ${isContactHidden(contact) ? "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100" : "border-gray-300 text-gray-400 hover:bg-gray-50"}`}
                          >
                            {isContactHidden(contact) ? (
                              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                            ) : (
                              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                            )}
                          </button>
                          {/* Delete */}
                          <div
                            className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded cursor-pointer transition-colors"
                            data-entity-id={contact.id}
                            data-deletable
                          >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                            </svg>
                          </div>
                        </div>
                      )}
                    </div>
                      );
                    })()
                  ))}
                  {/* Add Contact row - only visible in edit mode for admins */}
                  {editMode && canEditThisOrg && (
                    <div
                      className="border-b border-gray-200 pb-3 pt-2 hover:bg-emerald-50 cursor-pointer transition-colors text-center"
                      data-add-contact
                      data-organization-id={organization.id}
                    >
                      <span className="flex items-center justify-center gap-2 text-emerald-600 font-medium">
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                        </svg>
                        Add a new contact
                      </span>
                    </div>
                  )}
                </div>
                {attendanceError ? (
                  <p className="mt-2 text-xs text-red-600">{attendanceError}</p>
                ) : null}
                {showAdminColumn && (
                  <AdminHandoverSection
                    organizationId={organization.id}
                    orgSlug={organization.slug ?? ""}
                    viewerUserId={viewerUserId}
                    candidates={transferCandidates}
                    pendingTransfer={pendingTransfer}
                  />
                )}
                {/* Add-ons are secondary to the roster above — nice to have, not required, so they sit below the names. */}
                {buyableExtras.length > 0 ? (
                  <div className="mt-4 space-y-3">
                    {buyableExtras.map((offer) => {
                      const heldEntity = heldEntityById.get(offer.id);
                      return heldEntity ? (
                        <HeldOfferCard
                          key={offer.id}
                          offer={offer}
                          entity={heldEntity}
                          conferenceId={currentConferenceId ?? ""}
                          organizationId={organization.id}
                          contacts={contacts}
                        />
                      ) : (
                        <OfferCard
                          key={offer.id}
                          offer={offer}
                          conferenceId={currentConferenceId ?? ""}
                          organizationId={organization.id}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </ProtectedSection>
          )}

        </div>
      </div>

      {/* Back Link */}
      <div className="fixed bottom-8 left-8 z-50">
        <Link
          href="/"
          className="flex items-center gap-2 px-4 py-2 bg-white/80 backdrop-blur-sm rounded-full shadow-lg text-gray-600 hover:text-[#1A1A1A] transition-colors"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to Network
        </Link>
      </div>

      {/* Market intelligence — org admin only */}
      {partnerMarket && (
        <PartnerMarketPanel
          market={partnerMarket}
          canNudge={canNudge}
          nudgeAvailableAt={nudgeAvailableAt}
          canRate={canRateMarket}
          ratings={marketRatings}
          partnerOrgId={organization.id}
        />
      )}

      {/* Open RFPs in this partner's categories */}
      {partnerRFPs.length > 0 && (
        <div className="bg-white border-t border-gray-200">
          <div className="max-w-7xl mx-auto px-8 py-12">
            <PartnerRFPFeed rfps={partnerRFPs} />
          </div>
        </div>
      )}

      {/* Contact edit modal */}
      {editingContact && (
        <ContactEditModal
          contact={editingContact}
          organizationId={organization.id}
          isHidden={isContactHidden(editingContact)}
          onToggleHidden={() => void handleToggleContactHidden(editingContact)}
          onClose={() => setEditingContact(null)}
        />
      )}

      {/* Category editor modal */}
      {showCategoryEditor && (
        <CategoryEditor
          orgId={organization.id}
          orgName={organization.name}
          currentValue={categoryValue}
          primaryColor={primaryColor}
          nacsDepartment={nacsDepartment}
          nacsClasses={nacsClasses}
          onClose={() => setShowCategoryEditor(false)}
          onSaved={(newValue) => {
            setCategoryValue(newValue || null);
            setShowCategoryEditor(false);
          }}
        />
      )}
    </div>
  );

}
