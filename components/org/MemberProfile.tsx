"use client";

import { useMemo, useState, useTransition } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import type { BrandColor, Benchmarking } from "@/lib/types/db";
import type { ProcurementInfo } from "@/lib/types/procurement";
import type { RFPWithContext } from "@/lib/types/rfp";
import RFPsSection from "@/components/rfps/RFPsSection";
import type { SupplierData } from "@/lib/actions/member-suppliers";
import MemberSupplierPanel from "@/components/org/MemberSupplierPanel";
import type { PeerRow } from "@/lib/benchmarking/org-page-visibility";
import type { OrgPageFigures } from "@/lib/benchmarking/org-page-figures";
import type { VisibleOrganization, VisibleContact } from "@/lib/visibility/data";
import type { ViewerLevel } from "@/lib/visibility/defaults";
import ColorizedImage from "@/components/ui/ColorizedImage";
import { ProtectedSection } from "@/components/ui/GreyBlur";
import BlurredField from "@/components/ui/BlurredField";
import BenchmarkingDetails from "./BenchmarkingDetails";
import BenchmarkingYearSwitcher from "./BenchmarkingYearSwitcher";
import type { ManualEditMark } from "@/lib/benchmarking/manual-edit";
import BenchmarkingComparison from "./BenchmarkingComparison";
import PartnerViewOfMember from "./PartnerViewOfMember";
import EditableProcurementSection from "./EditableProcurementSection";
import ContactEditModal from "./ContactEditModal";
import {
  ContactAdminToggle,
  AdminHandoverSection,
} from "@/components/org/OrgAdminAssignment";
import type {
  PendingTransferInfo,
  TransferCandidate,
} from "@/components/org/admin/AdminTransferFlow";
import Link from "next/link";
import { useAuth } from "@/components/providers/AuthProvider";
import { useToolkit } from "@/components/ui/Toolkit";
import { allocateSeat, deallocateSeat, addConferenceAttendee } from "@/lib/actions/conference-entity-commerce";
import { addOfferToCart } from "@/lib/actions/conference-commerce";
import { dispatchConferenceCartUpdated } from "@/lib/conference/cart-events";
import { formatCents } from "@/lib/utils";
import OfferCard from "@/components/conference/OfferCard";
import HeldOfferCard from "@/components/conference/HeldOfferCard";
import type { AssignableEntityColumn } from "@/app/org/[slug]/page";
import type { ConferenceOffer } from "@/lib/actions/conference-entities";
import { updateOrgProfileVisibilitySettings, setContactHidden } from "@/lib/actions/user-management";
import { fieldProps } from "@/lib/editable-fields";
import { TierIconPreview } from "@/components/sponsorship/SponsorTierBadge";
import type { TierIcon } from "@/lib/sponsorship/types";
import RenewMembershipCard from "@/components/org/RenewMembershipCard";
import { CANCOLL_CERT } from "@/lib/certifications";
import { updateCancollStatus } from "@/lib/actions/update-certifications";
import GracePeriodBanner from "@/components/membership/GracePeriodBanner";
import { isOrgAccessActive, isOrgInGrace } from "@/lib/membership/status";

interface SponsorTierInfo {
  name: string; slug: string; color: string; icon: TierIcon | null;
}

type OrgConferencePersonInfo = {
  personId: string;
  badgeStatus: string;
  checkedInAt: string | null;
};

interface MemberProfileProps {
  organization: VisibleOrganization;
  sponsorTier?: SponsorTierInfo | null;
  contacts: VisibleContact[];
  brandColors: BrandColor[];
  benchmarking: Benchmarking | null;
  allBenchmarking: PeerRow[];
  /** The money on `benchmarking`, worked out the way the report does. */
  benchmarkingFigures?: OrgPageFigures | null;
  /** Set when detail is withheld — reciprocity or the store's disclosure choice. */
  benchmarkingWithheldReason?: string | null;
  benchmarkingManualEdits?: Record<string, ManualEditMark>;
  benchmarkingYearIsPublished?: boolean;
  /** Showing the store's own filing for a year the committee has not released. */
  benchmarkingIsUnreleased?: boolean;
  benchmarkingYears?: { fiscalYear: number; released: boolean }[];
  viewerLevel: ViewerLevel;
  conferenceAttendance: Array<{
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
  /** Whether currentConferenceId is actually public-facing (not a draft) — computed
   *  server-side from the conference itself, not from conferenceAttendance (which can be
   *  empty for an org that holds seats but hasn't assigned anyone yet). */
  currentConferenceIsPublic: boolean;
  /** The holder of this school's supported registration: its travel bursary recipient. */
  bursaryRecipientPersonId?: string | null;
  initialRFPs?: RFPWithContext[];
  memberSuppliers?: SupplierData | null;
  /** Whether this org is within its admin-configured renewal window (renewal.reminder_days) — computed server-side, gates the Renew Now card. */
  renewalWindowOpen?: boolean;
  /** renewal.grace_days policy value — feeds the GracePeriodBanner countdown. */
  graceDays?: number;
}

export default function MemberProfile({
  organization,
  contacts,
  brandColors,
  benchmarking,
  allBenchmarking,
  benchmarkingFigures = null,
  benchmarkingWithheldReason,
  benchmarkingManualEdits = {},
  benchmarkingYearIsPublished = false,
  benchmarkingIsUnreleased = false,
  benchmarkingYears = [],
  viewerLevel,
  conferenceAttendance,
  orgAssignableUsers,
  assignableEntities,
  viewerUserId = null,
  pendingTransfer = null,
  transferCandidates = [],
  buyableExtras,
  currentConferenceId,
  currentConferenceIsPublic,
  bursaryRecipientPersonId = null,
  sponsorTier,
  initialRFPs = [],
  memberSuppliers = null,
  renewalWindowOpen = false,
  graceDays = 30,
}: MemberProfileProps) {
  // buyableExtras now includes offers the org already holds seats of (see
  // app/org/[slug]/page.tsx) — this looks up which ones, so those render as
  // HeldOfferCard (holdings-aware) instead of the plain buy-only OfferCard.
  // Offer id and entity id are the same id, confirmed against real data.
  const heldEntityById = new Map(assignableEntities.map((e) => [e.entityId, e]));
  const normalize = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
  const router = useRouter();
  const { permissionState, organizations, user, presentationMode } = useAuth();
  const userEmail = user?.email?.toLowerCase() ?? null;
  // Members can click their own contact entry to edit visibility
  function isOwnContact(contact: VisibleContact): boolean {
    if (!userEmail) return false;
    const contactEmail = ((contact.work_email || contact.email) as string | null)?.toLowerCase();
    return !!contactEmail && contactEmail === userEmail;
  }
  const { editMode, canEditOrg } = useToolkit();
  const [savingContactId, setSavingContactId] = useState<string | null>(null);
  const [attendanceError, setAttendanceError] = useState<string | null>(null);
  const rawPrimaryColor = brandColors[0]?.hex || "#EE2A2E";
  const primaryColor = rawPrimaryColor.startsWith("#") ? rawPrimaryColor : `#${rawPrimaryColor}`;
  const heroImage = organization.hero_image_url ?? null;
  const backgroundImage = organization.banner_url ?? null;

  // Check if current user can edit THIS organization
  const canEditThisOrg = canEditOrg(organization.id);

  // Visibility flag local state (optimistic — synced to DB on toggle)
  const [showContacts, setShowContacts] = useState(organization.show_contacts ?? true);
  const [showBrandColors, setShowBrandColors] = useState(organization.show_brand_colors ?? true);
  const [showInBenchmarking, setShowInBenchmarking] = useState(organization.show_in_benchmarking ?? true);
  const [showPrimaryContact, setShowPrimaryContact] = useState(organization.show_primary_contact ?? true);
  const [showStoreInfo, setShowStoreInfo] = useState(organization.show_store_information ?? true);
  const [, startVisibilityTransition] = useTransition();

  // Per-contact hidden state — keyed by contact.id. Overrides the DB value optimistically.
  const [contactHiddenOverrides, setContactHiddenOverrides] = useState<Record<string, boolean>>({});
  // Contact being edited in the edit modal (null = closed)
  const [editingContact, setEditingContact] = useState<VisibleContact | null>(null);
  // Lifted procurement state — shared between EditableProcurementSection and ContactEditModal
  const [procurementInfo, setProcurementInfo] = useState<ProcurementInfo | undefined>(
    (organization as any).procurement_info ?? undefined
  );
  const isContactHidden = (contact: VisibleContact) =>
    contact.id in contactHiddenOverrides ? contactHiddenOverrides[contact.id] : (contact.hidden ?? false);

  async function handleToggleContactHidden(contact: VisibleContact) {
    const current = isContactHidden(contact);
    const next = !current;
    // Optimistic update
    setContactHiddenOverrides((prev) => ({ ...prev, [contact.id]: next }));
    const result = await setContactHidden(organization.id, contact.id, next);
    if (!result.success) {
      // Revert
      setContactHiddenOverrides((prev) => ({ ...prev, [contact.id]: current }));
    } else {
      window.dispatchEvent(new CustomEvent("csc:field-updated", {
        detail: { table: "contacts", column: "hidden", entityId: contact.id },
      }));
    }
  }

  // Viewer is privileged if they can edit this org (they always see everything)
  const isPrivilegedViewer = canEditThisOrg ||
    viewerLevel === "org_admin" || viewerLevel === "admin" || viewerLevel === "super_admin";

  type VisibilityFlag = "contacts" | "brandColors" | "benchmarking" | "primaryContact" | "storeInfo";

  async function toggleVisibility(flag: VisibilityFlag) {
    const next = {
      contacts: showContacts,
      brandColors: showBrandColors,
      benchmarking: showInBenchmarking,
      primaryContact: showPrimaryContact,
      storeInfo: showStoreInfo,
    };
    next[flag] = !next[flag];

    // Optimistic update
    if (flag === "contacts") setShowContacts(next.contacts);
    if (flag === "brandColors") setShowBrandColors(next.brandColors);
    if (flag === "benchmarking") setShowInBenchmarking(next.benchmarking);
    if (flag === "primaryContact") setShowPrimaryContact(next.primaryContact);
    if (flag === "storeInfo") setShowStoreInfo(next.storeInfo);

    const result = await updateOrgProfileVisibilitySettings(organization.id, {
      showContacts: next.contacts,
      showBrandColors: next.brandColors,
      showInBenchmarking: next.benchmarking,
      showPrimaryContact: next.primaryContact,
      showStoreInformation: next.storeInfo,
    });

    if (!result.success) {
      // Revert on failure
      if (flag === "contacts") setShowContacts(!next.contacts);
      if (flag === "brandColors") setShowBrandColors(!next.brandColors);
      if (flag === "benchmarking") setShowInBenchmarking(!next.benchmarking);
      if (flag === "primaryContact") setShowPrimaryContact(!next.primaryContact);
      if (flag === "storeInfo") setShowStoreInfo(!next.storeInfo);
    } else {
      startVisibilityTransition(() => router.refresh());
    }
  }

  // Helper: inline pill toggle button shown in edit mode
  function VisEye({ flag, value, label }: { flag: VisibilityFlag; value: boolean; label: string }) {
    return (
      <button
        onClick={() => toggleVisibility(flag)}
        title={value ? `Visible to the community — click to hide` : `Hidden from the community — click to show`}
        className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${value ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
      >
        {value ? (
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
        ) : (
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
        )}
        {label}
      </button>
    );
  }
  const canEditConferenceAttendance =
    editMode &&
    (canEditThisOrg || permissionState === "admin" || permissionState === "super_admin");

  // Partners see procurement info instead of benchmarking.
  //
  // Presentation mode counts here, and `permissionState` deliberately does not
  // move: a real partner has no choice of view, so a staff account presenting
  // AS a partner must land on the partner view rather than be offered a toggle
  // into it. Showing the toggle at all misrepresents the thing being
  // demonstrated — it is a control the audience does not have.
  const isPartner = permissionState === "partner" || presentationMode === "partner";

  // Check if user is org_admin for THIS specific organization (can edit procurement info)
  const isOrgAdminForThisOrg = organizations.some(
    (uo) => uo.organization.id === organization.id && uo.role === "org_admin"
  );
  // Any member of this org sees their own page in full
  const isOwnOrgPage = organizations.some(
    (uo) => uo.organization.id === organization.id
  );

  // "View as Partner" toggle — org admins, admins, and super admins.
  //
  // Hidden entirely while presenting, at every audience: neither a partner nor
  // a member nor a visitor has this control, so leaving it on screen would put
  // a staff affordance in the middle of the view being shown. Capability is
  // untouched — turning presentation mode off brings the toggle straight back.
  const isAdmin = permissionState === "admin" || permissionState === "super_admin";
  const canViewAsPartner = (isOrgAdminForThisOrg || isAdmin) && presentationMode === null;

  // CANCOLL — purchasing-group standing, admin-managed. Optimistic local state,
  // same as PartnerProfile's copy of this toggle.
  //
  // On a member store this control is the flag's ONLY surface: the badge array
  // that carries CANCOLL on a partner profile is deliberately not written for
  // members (updateCancollStatus explains why), so there is no chip grid here
  // to hang it off — and the eight self-declared certifications that fill that
  // grid are a vendor's claims about itself, which a member store has no
  // business declaring. Before this, the 51 member holders were settable only
  // by raw SQL.
  const [cancollMember, setCancollMember] = useState<boolean>(
    organization.is_cancoll_member ?? false
  );
  const [cancollSaving, setCancollSaving] = useState(false);
  const [cancollError, setCancollError] = useState<string | null>(null);

  // CSC staff only, and hidden in presentation mode for the same reason
  // canViewAsPartner is: neither a member nor a visitor has this control, so
  // leaving it on screen would put a staff affordance in the middle of the view
  // being shown.
  const canEditCancoll = isAdmin && presentationMode === null;

  // Rendered in BOTH the desktop and the mobile layout — those are two separate
  // trees in this file, so a section added to one is simply invisible at the
  // other width.
  //
  // Shown outside edit mode too, as a read-only line: on a member store this is
  // the only place CANCOLL standing is legible at all, so staff shouldn't have
  // to enter edit mode to answer "are they in the purchasing group?".
  function CancollSection({ spacing }: { spacing: string }) {
    return (
      <div className={spacing}>
        <div className="flex items-center gap-3 mb-3">
          <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Purchasing Group</h3>
          {cancollSaving && <span className="text-[10px] text-gray-400">Saving…</span>}
          {cancollError && !cancollSaving && (
            <span className="text-[10px] text-red-600" role="alert">{cancollError}</span>
          )}
        </div>
        {editMode ? (
          <button
            type="button"
            onClick={handleToggleCancoll}
            disabled={cancollSaving}
            aria-pressed={cancollMember}
            className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium border transition-all ${
              cancollMember
                ? "bg-gray-900 text-white border-gray-900"
                : "bg-white text-gray-500 border-gray-300 hover:border-gray-500"
            }`}
          >
            <img
              src={`/certifications/${CANCOLL_CERT.filename ?? `${CANCOLL_CERT.slug}.svg`}`}
              alt=""
              className="w-5 h-5 rounded-full object-cover"
            />
            {CANCOLL_CERT.name}
            {cancollMember && <span className="text-white/70">✓</span>}
          </button>
        ) : (
          <p className="text-sm text-[#1A1A1A]">
            {cancollMember ? `${CANCOLL_CERT.name} member` : `Not in ${CANCOLL_CERT.name}`}
            <span className="ml-2 text-xs text-gray-400">Turn on Edit to change</span>
          </p>
        )}
      </div>
    );
  }

  const handleToggleCancoll = async () => {
    const previous = cancollMember;
    setCancollMember(!previous);
    setCancollSaving(true);
    setCancollError(null);
    const result = await updateCancollStatus(organization.id, !previous);
    setCancollSaving(false);
    // Roll the optimistic flip back on refusal rather than leaving the chip
    // asserting standing the database doesn't hold — indistinguishable from a
    // save that worked until the next reload, which is exactly how the
    // certification chips next door got reported as "not saving".
    if (!result.success) {
      setCancollMember(previous);
      setCancollError(result.error ?? "Couldn't save CANCOLL standing — try again.");
    }
  };
  const [partnerViewMode, setPartnerViewMode] = useState(false);

  // ---------------------------------------------------------------------------
  // Helpers for rendering pre-masked contact fields
  // ---------------------------------------------------------------------------

  /** Check if a string looks like a masked teaser (initials, domain-only, etc.) */
  const isMaskedValue = (value: string): boolean => {
    // Masked initials: "J. D." pattern
    if (/^[A-Z]\.\s[A-Z]\.$/.test(value)) return true;
    if (/^([A-Z]\.\s?)+$/.test(value.trim())) return true;
    // Masked email domain: starts with @
    if (value.startsWith("@")) return true;
    // Masked phone: contains bullet chars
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
    // Full value — render as clickable link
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

  /** Render an org-level field (email/phone) that may be masked or null */
  const renderOrgField = (
    value: string | null | undefined,
    type: "email" | "phone"
  ) => {
    const v = value as string | null;
    if (!v) return "—";
    if (isMaskedValue(v)) return <BlurredField maskedValue={v} />;
    if (type === "email") {
      return (
        <a href={`mailto:${v}`} className="hover:text-[#1A1A1A] transition-colors">{v}</a>
      );
    }
    return (
      <a href={`tel:${v}`} className="hover:text-[#1A1A1A] transition-colors">{v}</a>
    );
  };

  // Only show conference columns when there's a public-facing conference.
  // Draft conferences are internal-only and shouldn't surface to org admins.
  // Computed server-side from currentConferenceId itself — deriving this from
  // conferenceAttendance would stay false forever for an org that holds seats
  // but hasn't assigned anyone yet (conferenceAttendance is empty until then).
  // CSC admins/super_admins can still see it while in draft — they're the
  // ones testing a conference before it goes public, and need to be able to
  // assign seats bought against it (e.g. via dev-checkout) to verify the flow.
  const isCscAdmin = viewerLevel === "admin" || viewerLevel === "super_admin";
  // Gates the STOREFRONT only — what is on sale really does depend on sales
  // being open. It no longer gates the attendance columns: who is going is not
  // a secret from the org's own people, and hiding the column from a member
  // who cannot edit it anyway just made the roster look empty. Editing is
  // gated on canEditConferenceAttendance (this org's admins, CSC admins,
  // super admins).
  const hasPublicConference = currentConferenceIsPublic || isCscAdmin;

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

  /*
    How many of a column's seats are named to someone. Counted from the seats,
    not the ticked boxes: a holder who isn't on this contact list still holds
    the seat, so ticks alone undercount. An open seat is otherwise invisible —
    a column nobody is ticked in looks the same as one with nothing to fill.
  */
  const renderSeatFill = (entity: AssignableEntityColumn) => {
    const total = entity.seats.length;
    const assigned = entity.seats.filter((s) => s.holderPersonId).length;
    // Amber only while short of what they plan to use: a store that said
    // "using 1 of 4" is done at 1 (declaredSeatsToFill, same as the partner page).
    const open = (entity.intendedQuantity ?? total) - assigned;
    return (
      <span className={`block text-[11px] normal-case tracking-normal font-medium ${open > 0 ? "text-amber-600" : "text-gray-400"}`}>
        {assigned} of {total} assigned
      </span>
    );
  };

  return (
    <div className="min-h-screen bg-[#EEEEF0] font-[family-name:var(--font-raleway)]" data-org-id={organization.id}>
      {/* Desktop Layout — flex row; hero panel sticky until contacts end */}
      <div className="hidden lg:flex">

        {/* Left visual panel — sticky, viewport height, releases naturally after Zone 1 */}
        <div className="sticky top-0 h-screen flex-shrink-0 relative overflow-hidden" style={{ width: '51.61vw' }}>

        {/* Background image layer — fills the left panel behind everything */}
        <div
          className="absolute inset-0 overflow-hidden group"
          data-onboarding="profile_background"
          {...fieldProps("organizations", "banner_url", organization.id, organization.id)}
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

        {/* Colorized Hero Strip — vw units, sits over background */}
        <div
          className="absolute top-0 bottom-0 overflow-hidden group"
          style={{ left: '14.71vw', width: '23.79vw' }}
          data-onboarding="profile_hero"
          {...fieldProps("organizations", "hero_image_url", organization.id, organization.id)}
        >
          {heroImage ? (
            <ColorizedImage
              src={heroImage}
              color={primaryColor}
              alt={`${organization.name} campus`}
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

        {/* Product Overlay — anchored to bottom of sticky panel */}
        {(organization.product_overlay_url || (editMode && canEditThisOrg)) && (
          <div
            className="absolute z-20 pointer-events-auto flex items-center justify-center group"
            style={{ left: '5.64vw', bottom: '0', width: '42.09vw', height: '42.09vw' }}
            data-onboarding="profile_featured_product"
            {...fieldProps("organizations", "product_overlay_url", organization.id, organization.id)}
          >
            {organization.product_overlay_url ? (
              <Image
                src={organization.product_overlay_url}
                alt="Featured product"
                width={2301}
                height={2301}
                className="max-w-full max-h-full object-contain"
                style={{
                  filter: "drop-shadow(0 25px 50px rgba(0,0,0,0.4))",
                }}
                unoptimized
              />
            ) : null}
            {/* Edit mode overlay - shows upload hint */}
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

        </div>{/* end sticky left panel */}

        {/* Right content panel — Zone 1: logo through contacts */}
        <div
          className="flex-1 relative z-10"
          style={{
            paddingRight: '8.78%',
            paddingTop: '108px',
            paddingBottom: '64px',
          }}
        >
          {/* Logo — 560x155px area, 62px gap to color swatches */}
          <div style={{ width: '560px', height: '155px', marginBottom: '62px' }} data-onboarding="profile_logo" {...fieldProps("organizations", "logo_horizontal_url", organization.id, organization.id)}>
            {organization.logo_horizontal_url ? (
              <Image
                src={organization.logo_horizontal_url}
                alt={organization.name}
                width={560}
                height={155}
                className="w-full h-full object-contain object-left"
                unoptimized
              />
            ) : organization.logo_url ? (
              <Image
                src={organization.logo_url}
                alt={organization.name}
                width={560}
                height={155}
                className="w-full h-full object-contain object-left"
                unoptimized
              />
            ) : (
              <h1 className="text-4xl lg:text-6xl font-bold tracking-tight leading-[0.9] text-[#1A1A1A]">
                {formatSchoolName(organization.name)}
              </h1>
            )}
          </div>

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

          {/* Brand Color Swatches — grouped by Primary/Secondary */}
          {(brandColors.length > 0 || (editMode && canEditThisOrg)) && (() => {
            const primaryColors = brandColors.filter(c => c.name?.toLowerCase().includes('primary') || (c.sort_order && c.sort_order <= 5));
            const secondaryColors = brandColors.filter(c => c.name?.toLowerCase().includes('secondary') || (c.sort_order && c.sort_order > 5));
            // If no categorization, show all as primary
            const hasCategories = primaryColors.length > 0 && secondaryColors.length > 0;

            return (
              <div className="mb-10 space-y-4">
                {/* Brand Colors section header with visibility toggle */}
                <div className="flex items-center gap-2">
                  <span className="text-xs uppercase tracking-wider text-gray-400 font-medium">Brand Colours</span>
                  {editMode && canEditThisOrg && (
                    <button
                      onClick={() => toggleVisibility("brandColors")}
                      title={showBrandColors ? "Visible to the community — click to hide" : "Hidden from the community — click to show"}
                      className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${showBrandColors ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
                    >
                      {showBrandColors ? (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                      ) : (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                      )}
                      {showBrandColors ? "Visible" : "Hidden"}
                    </button>
                  )}
                </div>
                {/* Primary Colors — larger, more prominent */}
                <div>
                  {hasCategories && (
                    <span className="text-xs uppercase tracking-wider text-gray-400 font-medium mb-2 block">Primary</span>
                  )}
                  <div className="flex flex-wrap items-center" style={{ gap: '12px' }}>
                    {(hasCategories ? primaryColors : brandColors).map((color) => {
                      const hexColor = normalizeHex(color.hex);
                      return (
                        <div key={color.id} className="relative group">
                          <div
                            className="rounded-full flex items-center justify-center text-sm font-semibold shadow-sm"
                            style={{
                              width: '130px',
                              height: '40px',
                              backgroundColor: hexColor,
                              color: isLightColor(color.hex) ? "#000" : "#fff",
                            }}
                            {...fieldProps("brand_colors", "hex", color.id, organization.id)}
                          >
                            {hexColor.toUpperCase()}
                          </div>
                          {/* Delete button - only in edit mode */}
                          {editMode && canEditThisOrg && (
                            <div
                              className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 hover:bg-red-600 rounded-full flex items-center justify-center cursor-pointer opacity-0 group-hover:opacity-100 transition-opacity"
                              data-delete-color
                              data-entity-id={color.id}
                            >
                              <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                              </svg>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {/* Add primary color button */}
                    {editMode && canEditThisOrg && (
                      <div
                        className="rounded-full flex items-center justify-center text-gray-400 hover:text-emerald-600 hover:border-emerald-400 border-2 border-dashed border-gray-300 cursor-pointer transition-colors"
                        style={{ width: '130px', height: '40px' }}
                        data-add-color
                        data-organization-id={organization.id}
                        data-color-type="primary"
                      >
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                        </svg>
                      </div>
                    )}
                  </div>
                </div>
                {/* Secondary Colors — smaller, subtler */}
                {(hasCategories || (editMode && canEditThisOrg)) && (
                  <div>
                    <span className="text-xs uppercase tracking-wider text-gray-400 font-medium mb-2 block">Secondary</span>
                    <div className="flex flex-wrap items-center" style={{ gap: '8px' }}>
                      {secondaryColors.map((color) => {
                        const hexColor = normalizeHex(color.hex);
                        return (
                          <div key={color.id} className="relative group">
                            <div
                              className="rounded-full flex items-center justify-center text-xs font-medium"
                              style={{
                                width: '90px',
                                height: '28px',
                                backgroundColor: hexColor,
                                color: isLightColor(color.hex) ? "#000" : "#fff",
                              }}
                              {...fieldProps("brand_colors", "hex", color.id, organization.id)}
                            >
                              {hexColor.toUpperCase()}
                            </div>
                            {/* Delete button - only in edit mode */}
                            {editMode && canEditThisOrg && (
                              <div
                                className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 hover:bg-red-600 rounded-full flex items-center justify-center cursor-pointer opacity-0 group-hover:opacity-100 transition-opacity"
                                data-delete-color
                                data-entity-id={color.id}
                              >
                                <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                                </svg>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {/* Add secondary color button */}
                      {editMode && canEditThisOrg && (
                        <div
                          className="rounded-full flex items-center justify-center text-gray-400 hover:text-emerald-600 hover:border-emerald-400 border-2 border-dashed border-gray-300 cursor-pointer transition-colors"
                          style={{ width: '90px', height: '28px' }}
                          data-add-color
                          data-organization-id={organization.id}
                          data-color-type="secondary"
                        >
                          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                          </svg>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Store Contact — hidden when show_primary_contact is off for non-admins */}
          {(isPrivilegedViewer || showPrimaryContact) && (
            <div className="mb-10">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Store Contact</h3>
                {editMode && canEditThisOrg && VisEye({ flag: "primaryContact", value: showPrimaryContact, label: showPrimaryContact ? "Visible" : "Hidden" })}
              </div>
              <div className="flex flex-wrap gap-8 text-gray-500">
                <span data-onboarding="public_contact_email" {...fieldProps("organizations", "email", organization.id, organization.id)}>
                  {editMode && canEditThisOrg
                    ? <span className="flex flex-col gap-0.5">
                        <span>{organization.email || "—"}</span>
                        <span className="text-xs text-gray-400">Public record — printed in the directory. Use a shared inbox, never a personal address</span>
                      </span>
                    : renderOrgField(organization.email, "email")}
                </span>
                <span {...fieldProps("organizations", "phone", organization.id, organization.id)}>
                  {editMode && canEditThisOrg
                    ? (organization.phone || "—")
                    : renderOrgField(organization.phone, "phone")}
                </span>
                <span {...fieldProps("organizations", "website", organization.id, organization.id)}>
                  {editMode && canEditThisOrg
                    ? (organization.website || "—")
                    : organization.website
                      ? <a href={organization.website.startsWith('http') ? organization.website : `https://${organization.website}`} target="_blank" rel="noopener noreferrer" className="hover:text-[#1A1A1A] transition-colors">{organization.website}</a>
                      : "—"}
                </span>
              </div>
            </div>
          )}

          {/* Store Information — hidden when show_store_information is off for non-admins */}
          {(isPrivilegedViewer || showStoreInfo) && (
            <div className="mb-10">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Store Information</h3>
                {editMode && canEditThisOrg && VisEye({ flag: "storeInfo", value: showStoreInfo, label: showStoreInfo ? "Visible" : "Hidden" })}
              </div>
              <ProtectedSection
                bypass={isOwnOrgPage}
              requiredPermission="member"
                bannerMessage="Sign in as a member or partner to view store details."
                ctaText="Sign In"
                ctaLink="/login"
              >
                <div className="grid grid-cols-2 gap-x-12 gap-y-2 text-sm">
                  {(organization.square_footage || benchmarking?.total_square_footage || (editMode && canEditThisOrg)) && (
                    <>
                      <span className="text-gray-500">Square Footage</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("organizations", "square_footage", organization.id, organization.id)}>
                        {organization.square_footage || benchmarking?.total_square_footage
                          ? `${formatNumber(organization.square_footage || benchmarking?.total_square_footage)} sq ft`
                          : "—"}
                      </span>
                    </>
                  )}
                  {(organization.fte || (editMode && canEditThisOrg)) && (
                    <>
                      <span className="text-gray-500">Student FTE</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("organizations", "fte", organization.id, organization.id)}>
                        {organization.fte || "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.enrollment_fte || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">Student FTE</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "enrollment_fte", benchmarking!.id, organization.id)}>
                        {benchmarking?.enrollment_fte ? formatNumber(benchmarking.enrollment_fte) : "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.num_store_locations || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">Store Locations</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "num_store_locations", benchmarking!.id, organization.id)}>
                        {benchmarking?.num_store_locations || "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.institution_type || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">Institution Type</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "institution_type", benchmarking!.id, organization.id)}>
                        {benchmarking?.institution_type || "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.pos_system?.length || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">POS System</span>
                      {/* pos_system is text[]. Rendering the array bare let React
                          concatenate two values with no separator, and an empty
                          array is truthy so it showed a blank instead of "—". */}
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "pos_system", benchmarking!.id, organization.id)}>
                        {benchmarking?.pos_system?.length ? benchmarking.pos_system.join(", ") : "—"}
                      </span>
                    </>
                  )}
                  {!organization.square_footage && !organization.fte && !benchmarking && !editMode && (
                    <span className="text-gray-400 col-span-2 italic">Store information not yet available</span>
                  )}
                </div>
              </ProtectedSection>
            </div>
          )}

          {canEditCancoll && CancollSection({ spacing: "mb-10" })}

          {/* Staffing — Names visible to all, contact details blurred for public */}
          {(contacts.length > 0 || (editMode && canEditThisOrg)) && (
            <ProtectedSection
              requiredPermission="partner"
              bannerMessage="Sign in to view full contact details"
              ctaText="Sign In"
              ctaLink="/login"
            >
              <div id="team" data-onboarding="contacts_section" className="scroll-mt-20">
                <div className="flex items-center gap-2 mb-4">
                  <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Staffing</h3>
                  {editMode && canEditThisOrg && (
                    <button
                      onClick={() => toggleVisibility("contacts")}
                      title={showContacts ? "Visible to the community — click to hide" : "Hidden from the community — click to show"}
                      className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${showContacts ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
                    >
                      {showContacts ? (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                      ) : (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                      )}
                      {showContacts ? "Visible" : "Hidden"}
                    </button>
                  )}
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wider text-gray-500">
                      <th className="pb-2 pr-4 font-semibold">Name</th>
                      <th className="pb-2 pr-4 font-semibold">Email</th>
                      <th className="pb-2 pr-4 font-semibold">Role</th>
                      <th className="pb-2 pr-4 font-semibold">Phone</th>
                      {assignableEntities.map((entity) => (
                        <th key={entity.entityId} className="pb-2 pl-3 font-semibold align-bottom">
                          {entity.name}
                          {renderSeatFill(entity)}
                        </th>
                      ))}
                      {/* Badge/check-in status is a CSC staff concern, not something an org admin manages or needs to see. */}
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
                            isMaskedValue(contact.name as string) ? <BlurredField maskedValue={contact.name as string} /> : (
                              contact.circle_id && !editMode ? (
                                <a href={`/api/circle/profile/${contact.id}`} className="hover:text-[#EE2A2E] transition-colors">{contact.name as string}</a>
                              ) : (contact.name as string)
                            )
                          ) : "—"}
                          {person && person.personId === bursaryRecipientPersonId && (
                            <span className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                              Travel Bursary Recipient
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-4 text-gray-400" {...(!editMode ? fieldProps("contacts", "work_email", contact.id, organization.id) : {})}>
                          {renderContactField(contact.work_email as string | null, contact.email as string | null, "email")}
                        </td>
                        <td className="py-2 pr-4 text-gray-400" {...(!editMode ? fieldProps("contacts", "role_title", contact.id, organization.id) : {})}>
                          {contact.role_title ? (contact.role_title as string) : <BlurredField placeholderWidth={10} />}
                        </td>
                        <td className="py-2 text-gray-400" {...(!editMode ? fieldProps("contacts", "work_phone_number", contact.id, organization.id) : {})}>
                          {renderContactField(contact.work_phone_number as string | null, contact.phone as string | null, "phone")}
                        </td>
                        {assignableEntities.map((entity) => {
                          const cell = getEntityAttendanceCell(contact, entity);
                          return (
                            <td key={entity.entityId} className="py-2 pl-3 text-xs" onClick={(e) => e.stopPropagation()}>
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
                        {/* Actions — delete only in edit mode; eye moved to contact edit modal */}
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
                        <td colSpan={4 + assignableEntities.length + (isCscAdmin ? 2 : 0)} className="py-3 text-center text-emerald-600 font-medium">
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
                {hasPublicConference && buyableExtras.length > 0 ? (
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
      </div>

      {/* "View as Partner" toggle bar — hidden while in toolkit edit mode */}
      {canViewAsPartner && !isPartner && !editMode && (
        <div data-onboarding="view_as_partner" className="bg-gray-50 border-t border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-8 py-2.5 flex items-center justify-between">
            <p className="text-xs text-gray-500">
              {partnerViewMode
                ? "Viewing as a vendor partner — this is exactly what they see."
                : "Switch to see what vendor partners see about your institution."}
            </p>
            <button
              onClick={() => {
                setPartnerViewMode((v) => !v);
                window.dispatchEvent(new CustomEvent("csc:field-updated", {
                  detail: { table: "organizations", column: "_partner_view_toggled" },
                }));
              }}
              className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                partnerViewMode
                  ? "bg-[#1A1A1A] text-white hover:bg-gray-700"
                  : "bg-white border border-gray-300 text-gray-700 hover:border-gray-400"
              }`}
            >
              {partnerViewMode ? (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
                  </svg>
                  Back to my view
                </>
              ) : (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  View as Partner
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Conditional Section: edit mode takes over entirely; otherwise partner/normal view */}
      {!editMode && (isPartner || partnerViewMode) ? (
        <PartnerViewOfMember
          organization={organization}
          contacts={contacts}
        />
      ) : !editMode && benchmarkingWithheldReason && allBenchmarking.length > 0 ? (
        <div className="bg-white border-t border-gray-200">
          <div className="max-w-7xl mx-auto px-8 py-12">
            <p className="max-w-2xl rounded-lg bg-gray-50 p-4 text-sm text-gray-700">
              {benchmarkingWithheldReason}
            </p>
            <div className="mt-8">
              <BenchmarkingComparison
                allBenchmarking={allBenchmarking}
                currentOrgId={organization.id}
                reasonShownAbove
              />
            </div>
          </div>
        </div>
      ) : (
        // Edit mode used to drop this whole section — the wrapper was
        // `!editMode &&`, so the moment a store turned the Toolkit on, its own
        // figures left the page. That, not a missing input, is why there was no
        // way to correct them: you cannot click what is not rendered. Same
        // shape of fault as the opt-out toggle noted below, one level further
        // out. In edit mode it now renders for whoever may actually edit it.
        benchmarking && benchmarkingFigures && (!editMode || canEditThisOrg) && (
          <div className="bg-white border-t border-gray-200">
            <div className="max-w-7xl mx-auto px-8 py-12">
              {/*
                Was `editMode && canEditThisOrg` — but this whole block only renders
                when !editMode, so the toggle could never appear and every member
                org still reads show_in_benchmarking = true. Nobody could click it.
              */}
              {canEditThisOrg && (
                <div className="flex items-center gap-2 mb-6">
                  <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Benchmarking</h3>
                  <button
                    onClick={() => toggleVisibility("benchmarking")}
                    title={showInBenchmarking ? "Included in comparisons — click to opt out" : "Opted out of comparisons — click to include"}
                    className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${showInBenchmarking ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
                  >
                    {showInBenchmarking ? (
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                    ) : (
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                    )}
                    {showInBenchmarking ? "Included" : "Opted out"}
                  </button>
                </div>
              )}
              {benchmarkingYears.length > 1 && (
                <div className="mb-4">
                  <BenchmarkingYearSwitcher
                    years={benchmarkingYears}
                    current={benchmarking.fiscal_year ?? null}
                  />
                </div>
              )}
              {/*
                Said plainly, because the figures on screen are real but not yet
                the community's. Between submitting and the committee's release
                a store can read back exactly what it filed, and should be in no
                doubt that nobody else can.
              */}
              {benchmarkingIsUnreleased && (
                <div className="mb-4 rounded-lg border-l-4 border-[#163D6D] bg-[#163D6D]/5 p-3">
                  <p className="text-sm font-semibold text-[#163D6D]">
                    Your FY{benchmarking.fiscal_year} filing, not yet released
                  </p>
                  <p className="mt-1 text-xs text-gray-700">
                    These are the figures you filed. Only your store and CSC staff can see
                    them. Nobody else sees this year at all until the committee releases
                    its findings, and until then the rest of the association still sees
                    your last released year. Use the year buttons above to read that back.
                  </p>
                </div>
              )}
              <BenchmarkingDetails
                benchmarking={benchmarking}
                figures={benchmarkingFigures}
                organizationName={organization.name}
                editable={editMode && canEditThisOrg}
                organizationId={organization.id}
                manualEdits={benchmarkingManualEdits}
                yearIsPublished={benchmarkingYearIsPublished}
              />
              {/* A store that has not filed reads its own figures, not its peers'. */}
              {allBenchmarking.length > 0 && (
                <div className="mt-12 pt-8 border-t border-gray-200">
                  <BenchmarkingComparison
                    allBenchmarking={allBenchmarking}
                    currentOrgId={organization.id}
                  />
                </div>
              )}
            </div>
          </div>
        )
      )}

      {/* Procurement edit form — toolkit edit mode active, not an actual partner */}
      <div data-onboarding="procurement_section">
      {editMode && canEditThisOrg && !isPartner && (
        <EditableProcurementSection
          organization={organization}
          contacts={contacts}
          autoEdit
          externalData={procurementInfo}
          onExternalSave={setProcurementInfo}
        />
      )}

      {/* My Suppliers — full panel for org members */}
      {memberSuppliers && (
        <MemberSupplierPanel data={memberSuppliers} />
      )}

      </div>{/* end procurement_section */}

      {/* RFPs — visible to all viewers with appropriate access; org admins can manage */}
      {!isPartner && (
        <div data-onboarding="rfps_section" className="bg-white border-t border-gray-200">
          <div className="max-w-7xl mx-auto px-8 py-12">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-xl font-semibold text-[#1A1A1A]">Open RFPs</h2>
            </div>
            <RFPsSection
              organizationId={organization.id}
              contacts={contacts}
              initialRFPs={initialRFPs}
              canEdit={canEditThisOrg}
            />
          </div>
        </div>
      )}

      {/* Mobile Layout — no hero strip, clean content focus */}
      <div className="lg:hidden">
        {/* Slim colour accent bar in place of the hero */}
        <div className="h-1.5 w-full" style={{ backgroundColor: primaryColor }} />

        <div className="p-8">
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
                {formatSchoolName(organization.name)}
              </h1>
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

          {/* Sponsor tier badge (mobile) */}
          {sponsorTier && (
            <div className="flex items-center gap-2 mb-6">
              <TierIconPreview icon={sponsorTier.icon ?? "shield"} color={sponsorTier.color} size={18} />
              <span className="text-sm font-semibold" style={{ color: sponsorTier.color }}>
                {sponsorTier.name} Sponsor
              </span>
            </div>
          )}

          {/* Brand Color Swatches — grouped by Primary/Secondary (mobile) */}
          {(brandColors.length > 0 || (editMode && canEditThisOrg)) && (() => {
            const primaryColors = brandColors.filter(c => c.name?.toLowerCase().includes('primary') || (c.sort_order && c.sort_order <= 5));
            const secondaryColors = brandColors.filter(c => c.name?.toLowerCase().includes('secondary') || (c.sort_order && c.sort_order > 5));
            const hasCategories = primaryColors.length > 0 && secondaryColors.length > 0;

            return (
              <div className="mb-8 space-y-3">
                {/* Brand Colors section header with visibility toggle */}
                <div className="flex items-center gap-2">
                  <span className="text-xs uppercase tracking-wider text-gray-400 font-medium">Brand Colours</span>
                  {editMode && canEditThisOrg && (
                    <button
                      onClick={() => toggleVisibility("brandColors")}
                      title={showBrandColors ? "Visible to the community — click to hide" : "Hidden from the community — click to show"}
                      className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${showBrandColors ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
                    >
                      {showBrandColors ? (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                      ) : (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                      )}
                      {showBrandColors ? "Visible" : "Hidden"}
                    </button>
                  )}
                </div>
                {/* Primary Colors — larger, more prominent */}
                <div>
                  {hasCategories && (
                    <span className="text-xs uppercase tracking-wider text-gray-400 font-medium mb-2 block">Primary</span>
                  )}
                  <div className="flex gap-3 flex-wrap items-center">
                    {(hasCategories ? primaryColors : brandColors).map((color) => {
                      const hexColor = normalizeHex(color.hex);
                      return (
                        <div key={color.id} className="relative group">
                          <div
                            className="rounded-full flex items-center justify-center text-xs font-semibold shadow-sm"
                            style={{
                              width: '110px',
                              height: '34px',
                              backgroundColor: hexColor,
                              color: isLightColor(color.hex) ? "#000" : "#fff",
                            }}
                          >
                            {hexColor.toUpperCase()}
                          </div>
                          {/* Delete button - only in edit mode */}
                          {editMode && canEditThisOrg && (
                            <div
                              className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 hover:bg-red-600 rounded-full flex items-center justify-center cursor-pointer"
                              data-delete-color
                              data-entity-id={color.id}
                            >
                              <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                              </svg>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {/* Add primary color button */}
                    {editMode && canEditThisOrg && (
                      <div
                        className="rounded-full flex items-center justify-center text-gray-400 hover:text-emerald-600 hover:border-emerald-400 border-2 border-dashed border-gray-300 cursor-pointer transition-colors"
                        style={{ width: '110px', height: '34px' }}
                        data-add-color
                        data-organization-id={organization.id}
                        data-color-type="primary"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                        </svg>
                      </div>
                    )}
                  </div>
                </div>
                {/* Secondary Colors — smaller, subtler */}
                {(hasCategories || (editMode && canEditThisOrg)) && (
                  <div>
                    <span className="text-xs uppercase tracking-wider text-gray-400 font-medium mb-2 block">Secondary</span>
                    <div className="flex gap-2 flex-wrap items-center">
                      {secondaryColors.map((color) => {
                        const hexColor = normalizeHex(color.hex);
                        return (
                          <div key={color.id} className="relative group">
                            <div
                              className="rounded-full flex items-center justify-center font-medium"
                              style={{
                                width: '76px',
                                height: '24px',
                                fontSize: '10px',
                                backgroundColor: hexColor,
                                color: isLightColor(color.hex) ? "#000" : "#fff",
                              }}
                            >
                              {hexColor.toUpperCase()}
                            </div>
                            {/* Delete button - only in edit mode */}
                            {editMode && canEditThisOrg && (
                              <div
                                className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 hover:bg-red-600 rounded-full flex items-center justify-center cursor-pointer"
                                data-delete-color
                                data-entity-id={color.id}
                              >
                                <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                                </svg>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {/* Add secondary color button */}
                      {editMode && canEditThisOrg && (
                        <div
                          className="rounded-full flex items-center justify-center text-gray-400 hover:text-emerald-600 hover:border-emerald-400 border-2 border-dashed border-gray-300 cursor-pointer transition-colors"
                          style={{ width: '76px', height: '24px' }}
                          data-add-color
                          data-organization-id={organization.id}
                          data-color-type="secondary"
                        >
                          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                          </svg>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Store Contact */}
          {(isPrivilegedViewer || showPrimaryContact) && (
            <div className="mb-8">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Store Contact</h3>
                {editMode && canEditThisOrg && VisEye({ flag: "primaryContact", value: showPrimaryContact, label: showPrimaryContact ? "Visible" : "Hidden" })}
              </div>
              <div className="flex flex-wrap gap-4 text-gray-500 text-sm">
                <span data-onboarding="public_contact_email" {...fieldProps("organizations", "email", organization.id, organization.id)}>
                  {editMode && canEditThisOrg
                    ? <span className="flex flex-col gap-0.5">
                        <span>{organization.email || "—"}</span>
                        <span className="text-xs text-gray-400">Public record — printed in the directory. Use a shared inbox, never a personal address</span>
                      </span>
                    : renderOrgField(organization.email, "email")}
                </span>
                <span {...fieldProps("organizations", "phone", organization.id, organization.id)}>
                  {editMode && canEditThisOrg ? (organization.phone || "—") : renderOrgField(organization.phone, "phone")}
                </span>
                <span {...fieldProps("organizations", "website", organization.id, organization.id)}>
                  {editMode && canEditThisOrg
                    ? (organization.website || "—")
                    : organization.website
                      ? <a href={organization.website.startsWith('http') ? organization.website : `https://${organization.website}`} target="_blank" rel="noopener noreferrer" className="hover:text-[#1A1A1A] transition-colors">{organization.website}</a>
                      : "—"}
                </span>
              </div>
            </div>
          )}

          {/* Store Information */}
          {(isPrivilegedViewer || showStoreInfo) && (
            <div className="mb-8">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Store Information</h3>
                {editMode && canEditThisOrg && VisEye({ flag: "storeInfo", value: showStoreInfo, label: showStoreInfo ? "Visible" : "Hidden" })}
              </div>
              <ProtectedSection
                bypass={isOwnOrgPage}
              requiredPermission="member"
                bannerMessage="Sign in as a member or partner to view store details."
                ctaText="Sign In"
                ctaLink="/login"
              >
                <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-sm">
                  {(organization.square_footage || benchmarking?.total_square_footage || (editMode && canEditThisOrg)) && (
                    <>
                      <span className="text-gray-500">Square Footage</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("organizations", "square_footage", organization.id, organization.id)}>
                        {organization.square_footage || benchmarking?.total_square_footage
                          ? `${formatNumber(organization.square_footage || benchmarking?.total_square_footage)} sq ft`
                          : "—"}
                      </span>
                    </>
                  )}
                  {(organization.fte || (editMode && canEditThisOrg)) && (
                    <>
                      <span className="text-gray-500">Student FTE</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("organizations", "fte", organization.id, organization.id)}>
                        {organization.fte || "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.enrollment_fte || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">Student FTE</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "enrollment_fte", benchmarking!.id, organization.id)}>
                        {benchmarking?.enrollment_fte ? formatNumber(benchmarking.enrollment_fte) : "—"}
                      </span>
                    </>
                  )}
                  {(benchmarking?.institution_type || (editMode && canEditThisOrg && benchmarking)) && (
                    <>
                      <span className="text-gray-500">Institution Type</span>
                      <span className="text-[#1A1A1A] font-medium" {...fieldProps("benchmarking", "institution_type", benchmarking!.id, organization.id)}>
                        {benchmarking?.institution_type || "—"}
                      </span>
                    </>
                  )}
                  {!organization.square_footage && !organization.fte && !benchmarking && !editMode && (
                    <span className="text-gray-400 col-span-2 italic">Store information not yet available</span>
                  )}
                </div>
              </ProtectedSection>
            </div>
          )}

          {canEditCancoll && CancollSection({ spacing: "mb-8" })}

          {/* Staffing — Names visible, contact details blurred for public */}
          {(contacts.length > 0 || (editMode && canEditThisOrg)) && (
            <ProtectedSection
              requiredPermission="partner"
              bannerMessage="Sign in to view full contact details"
              ctaText="Sign In"
              ctaLink="/login"
            >
              <div>
                <div className="flex items-center gap-2 mb-4">
                  <h3 className="text-xs uppercase tracking-wider text-gray-500 font-semibold">Staffing</h3>
                  {editMode && canEditThisOrg && (
                    <button
                      onClick={() => toggleVisibility("contacts")}
                      title={showContacts ? "Visible to the community — click to hide" : "Hidden from the community — click to show"}
                      className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border transition-colors ${showContacts ? "border-emerald-300 text-emerald-600 hover:bg-emerald-50" : "border-amber-300 text-amber-600 bg-amber-50 hover:bg-amber-100"}`}
                    >
                      {showContacts ? (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                      ) : (
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" /></svg>
                      )}
                      {showContacts ? "Visible" : "Hidden"}
                    </button>
                  )}
                </div>
                {assignableEntities.length > 0 && (
                  <div className="mb-4 space-y-1">
                    {assignableEntities.map((entity) => (
                      <div key={entity.entityId} className="flex items-baseline justify-between gap-3 text-xs">
                        <span className="text-gray-600">{entity.name}</span>
                        <span className="shrink-0">{renderSeatFill(entity)}</span>
                      </div>
                    ))}
                  </div>
                )}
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
                      <div className="flex-1">
                        <div className="font-medium text-[#1A1A1A]" {...fieldProps("contacts", "name", contact.id, organization.id)}>
                          {contact.name ? (
                            isMaskedValue(contact.name as string) ? <BlurredField maskedValue={contact.name as string} /> : (
                              contact.circle_id && !editMode ? (
                                <a href={`/api/circle/profile/${contact.id}`} className="hover:text-[#EE2A2E] transition-colors">{contact.name as string}</a>
                              ) : (contact.name as string)
                            )
                          ) : "—"}
                          {person && person.personId === bursaryRecipientPersonId && (
                            <span className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                              Travel Bursary Recipient
                            </span>
                          )}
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
                              <label className="inline-flex items-center gap-2">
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
                {hasPublicConference && buyableExtras.length > 0 ? (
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

      {/* Contact edit modal */}
      {editingContact && (
        <ContactEditModal
          contact={editingContact}
          organizationId={organization.id}
          isHidden={isContactHidden(editingContact)}
          onToggleHidden={() => void handleToggleContactHidden(editingContact)}
          onClose={() => setEditingContact(null)}
          procurementInfo={
            // Always show Procurement tab for own contacts — even if org has no procurement
            // data yet, so the member can set their buying categories from scratch.
            isOwnOrgPage || isOwnContact(editingContact)
              ? (procurementInfo ?? {})
              : procurementInfo
          }
          onProcurementSave={setProcurementInfo}
        />
      )}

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
    </div>
  );
}

function formatSchoolName(name: string): React.ReactNode {
  if (name.toLowerCase().startsWith("university of ")) {
    return (<>UNIVERSITY OF<br />{name.slice(14).toUpperCase()}</>);
  }
  if (name.toLowerCase().endsWith(" university")) {
    return (<>{name.slice(0, -11).toUpperCase()}<br />UNIVERSITY</>);
  }
  if (name.toLowerCase().endsWith(" college")) {
    return (<>{name.slice(0, -8).toUpperCase()}<br />COLLEGE</>);
  }
  return name.toUpperCase();
}

function isLightColor(hex: string | null): boolean {
  if (!hex) return false;
  const c = hex.replace("#", "");
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5;
}

function normalizeHex(hex: string | null): string {
  if (!hex) return "#888888";
  // Ensure hex has # prefix
  return hex.startsWith("#") ? hex : `#${hex}`;
}

function formatNumber(num: number | null | undefined): string {
  if (num == null) return "";
  return num.toLocaleString();
}
