"use client";

import { useEffect, useState } from "react";
import { updateField } from "@/lib/actions/update-field";
import { addContact } from "@/lib/actions/add-contact";
import { updateContactTags } from "@/lib/actions/update-contact-tags";
import { updateProcurementInfo } from "@/lib/actions/procurement";
import { loadContactConferenceObligations } from "@/lib/actions/conference-access";
import {
  getContactLoginStatus,
  inviteExistingContact,
  type ContactLoginStatus,
} from "@/lib/actions/user-management";
import type { VisibleContact } from "@/lib/visibility/data";
import { isPersonalObligation } from "@/lib/conference/access";
import type { ProcurementInfo } from "@/lib/types/procurement";
import { VENDOR_CATEGORIES, CATEGORY_SUBCATEGORIES } from "@/lib/types/procurement";
import { CONTACT_TAGS, hasNonMemberTag } from "@/lib/contacts/tags";
import { LOGIN_SKIP_MESSAGES } from "@/lib/contacts/login-policy";
import { badgeNames } from "@/lib/conference/badges/arrangement";

interface ContactEditModalProps {
  /** null = create-mode: same form, empty defaults, inserts instead of updating. */
  contact: VisibleContact | null;
  organizationId: string;
  isHidden?: boolean;
  onToggleHidden?: () => void;
  onClose: () => void;
  /** Pass for Member orgs to enable the Procurement tab. Ignored in create-mode. */
  procurementInfo?: ProcurementInfo;
  onProcurementSave?: (data: ProcurementInfo) => void;
  /** Create-mode only: fires with the new contact once it's saved. */
  onCreated?: (contact: { id: string; name: string; email: string | null }) => void;
}

/**
 * The conference details this person owes — loaded by the modal on open.
 *
 * The fields are the ones they OWE, derived from what they hold: a badge seat
 * owes a badge name, a social ticket owes a dietary answer. Not a fixed form —
 * asking everyone for everything is how a form teaches people to skip it.
 */
export interface ConferenceObligationInfo {
  personId: string;
  conferenceId: string;
  /** Ordered as they should be shown; label is already reader-facing. */
  fields: { key: string; label: string }[];
  values: Record<string, string | null>;
  /** False for an org admin — they get answered-or-not, never the answer. */
  canSeeValues: boolean;
}

interface FieldState {
  first_name: string;
  last_name: string;
  work_email: string;
  role_title: string;
  work_phone_number: string;
}

type Tab = "details" | "procurement" | "conference";

/**
 * The name as their badge prints it: first and last, edited as two fields.
 *
 * ⛔ Not the one `name` field. A contact's name lives twice, `name` (directory,
 * Circle) and first/last (the badge), and a contact whose two had drifted could
 * not be fixed here: Danielle at Randmar read "Danielle Armand" in this box
 * while her badge printed "DANIELLE" alone, so there was nothing to change and
 * nothing saved (2026-12-07). updateField keeps `name` in step with these.
 */
function nameFields(contact: VisibleContact | null): Pick<FieldState, "first_name" | "last_name"> {
  const names = badgeNames(
    {
      first_name: contact?.first_name ?? null,
      last_name: contact?.last_name ?? null,
      display_name: contact?.name ?? null,
    },
    null
  );
  return { first_name: names.firstName ?? "", last_name: names.lastName ?? "" };
}

export default function ContactEditModal({
  contact,
  organizationId,
  isHidden,
  onToggleHidden,
  onClose,
  procurementInfo,
  onProcurementSave,
  onCreated,
}: ContactEditModalProps) {
  const isCreate = contact === null;
  const showProcurement = !isCreate && procurementInfo !== undefined;
  const [tab, setTab] = useState<Tab>("details");

  // ── Details tab state ──────────────────────────────────────────────────────
  const [fields, setFields] = useState<FieldState>({
    ...nameFields(contact),
    work_email: (contact?.work_email as string | null) ?? (contact?.email as string | null) ?? "",
    role_title: (contact?.role_title as string | null) ?? "",
    work_phone_number: (contact?.work_phone_number as string | null) ?? (contact?.phone as string | null) ?? "",
  });

  // ── Conference tab — resolved on open, absent for anyone not attending ────
  const [conferenceObligations, setConferenceObligations] =
    useState<ConferenceObligationInfo | null>(null);

  useEffect(() => {
    if (isCreate || !contact?.id) return;
    let cancelled = false;
    void loadContactConferenceObligations(contact.id as string, organizationId).then((result) => {
      // A failure here means no tab, never a broken modal: editing someone's
      // name must not depend on the conference lookup succeeding.
      if (cancelled || !result.success || !result.data) return;
      setConferenceObligations(result.data);
    });
    return () => { cancelled = true; };
  }, [isCreate, contact?.id, organizationId]);

  const contactEmailForNudge =
    ((contact?.work_email as string | null) ?? (contact?.email as string | null) ?? "").trim() || null;

  const showConference = conferenceObligations !== null && conferenceObligations.fields.length > 0;

  // Segmentation tags — lapsed/prospect/conference-only/board/external
  // vendor. contact_type also carries unrelated values (e.g. "Staff",
  // "directory") which this UI leaves untouched.
  const VALID_TAG_VALUES = new Set<string>(CONTACT_TAGS.map((t) => t.value));
  const initialTags = new Set<string>(
    ((contact?.contact_type as string[] | null) ?? []).filter((t) => VALID_TAG_VALUES.has(t))
  );
  const [selectedTags, setSelectedTags] = useState<Set<string>>(initialTags);

  // ── Procurement tab state (edit-mode only — a new contact has no assignments yet) ──
  // Which categories is this contact already a buyer for?
  const [buyerCategories, setBuyerCategories] = useState<Set<string>>(() => {
    const set = new Set<string>();
    if (!contact) return set;
    for (const entry of procurementInfo?.category_buyers ?? []) {
      if (entry.contact_ids.includes(contact.id)) set.add(entry.category);
    }
    return set;
  });
  // Which subcategories has THIS contact selected per category?
  const [subcategoryMap, setSubcategoryMap] = useState<Record<string, Set<string>>>(() => {
    const map: Record<string, Set<string>> = {};
    if (!contact) return map;
    for (const entry of procurementInfo?.category_buyers ?? []) {
      if (entry.contact_ids.includes(contact.id)) {
        const mySubs = entry.contact_subcategories?.[contact.id];
        if (mySubs?.length) map[entry.category] = new Set(mySubs);
      }
    }
    return map;
  });

  // ── Login state ────────────────────────────────────────────────────────────
  // Adding a person and giving them a login are one action, not two. Create-
  // mode invites by default; the checkbox is for the exceptions.
  const [sendInvite, setSendInvite] = useState(true);
  const [inviteRole, setInviteRole] = useState<"member" | "org_admin">("member");
  const [loginStatus, setLoginStatus] = useState<ContactLoginStatus | null>(null);
  const [loginLoading, setLoginLoading] = useState(!isCreate);
  const [inviting, setInviting] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  const trimmedEmail = fields.work_email.trim();
  // Mirrors the server-side gate in lib/contacts/login-policy.ts. The org's
  // membership status is only known server-side, so that case comes back in
  // the result rather than being predicted here.
  const tagsBlockLogin = hasNonMemberTag([...selectedTags]);
  const canInvite = trimmedEmail.length > 0 && !tagsBlockLogin;

  useEffect(() => {
    if (isCreate || !contact) return;
    let cancelled = false;
    void getContactLoginStatus(organizationId, contact.id).then((result) => {
      if (cancelled) return;
      setLoginStatus(result.status ?? null);
      setLoginLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isCreate, contact, organizationId]);

  async function handleSendInvite() {
    if (!contact || !loginStatus?.email) return;
    setInviting(true);
    setInviteNotice(null);

    const result = await inviteExistingContact(organizationId, contact.id, inviteRole);

    if (!result.success && result.outcome !== "already_member") {
      setInviteNotice(result.error ?? "Failed to send the invite.");
      setInviting(false);
      return;
    }

    const refreshed = await getContactLoginStatus(organizationId, contact.id);
    setLoginStatus(refreshed.status ?? null);
    setInviteNotice(
      result.outcome === "already_member"
        ? "They already had access to this organization."
        : `Invite sent to ${loginStatus.email}.`
    );
    setInviting(false);
  }

  // ── Shared state ───────────────────────────────────────────────────────────
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The email belongs to someone else here already: who is this? (Stephen's
  // rules, project_shared_email_walkup_rules — a human chooses, never a guess.)
  const [sharedWith, setSharedWith] = useState<Array<{ contactId: string; name: string }> | null>(null);

  // ── Details save ───────────────────────────────────────────────────────────
  async function handleDetailsSave(sharedAddress?: { contactId: string } | "new") {
    setSaving(true);
    setError(null);

    if (!contact) {
      const name = `${fields.first_name.trim()} ${fields.last_name.trim()}`.trim();
      if (!name) {
        setError("Name is required.");
        setSaving(false);
        return;
      }
      const result = await addContact({
        organizationId,
        name,
        workEmail: fields.work_email.trim() || undefined,
        roleTitle: fields.role_title.trim() || undefined,
        workPhoneNumber: fields.work_phone_number.trim() || undefined,
        tags: selectedTags.size > 0 ? [...selectedTags] : undefined,
        invite: sendInvite && canInvite,
        inviteRole,
        sharedAddress,
      });
      setSaving(false);
      if (result.code === "SHARED_EMAIL" && result.sharedWith) {
        setSharedWith(result.sharedWith);
        return;
      }
      setSharedWith(null);
      if (!result.success || !result.contactId) {
        setError(result.error ?? "Failed to add contact.");
        return;
      }
      window.dispatchEvent(
        new CustomEvent("csc:field-updated", { detail: { table: "contacts", column: "name", entityId: result.contactId } })
      );

      // The contact exists either way. If we asked for a login and didn't get
      // one, stay open and say so — silently closing is how this went unnoticed
      // in the first place.
      // On a shared address the login stays with whoever holds it — expected,
      // not a failure to report.
      const loginBelongsToSomeoneElse =
        result.invite.reason === "shared_address" || result.invite.reason === "existing_person";
      if (sendInvite && canInvite && result.invite.status !== "sent" && !loginBelongsToSomeoneElse) {
        if (result.invite.status === "failed") {
          setError(`Contact added, but the invite failed: ${result.invite.reason}`);
          return;
        }
        if (result.invite.status === "skipped") {
          const why =
            result.invite.reason && result.invite.reason in LOGIN_SKIP_MESSAGES
              ? LOGIN_SKIP_MESSAGES[result.invite.reason as keyof typeof LOGIN_SKIP_MESSAGES]
              : result.invite.reason;
          setError(`Contact added, but no login was created — ${why}.`);
          return;
        }
      }

      onCreated?.({ id: result.contactId, name: result.name ?? name, email: fields.work_email.trim() || null });
      onClose();
      return;
    }

    const original: FieldState = {
      ...nameFields(contact),
      work_email: (contact.work_email as string | null) ?? (contact.email as string | null) ?? "",
      role_title: (contact.role_title as string | null) ?? "",
      work_phone_number: (contact.work_phone_number as string | null) ?? (contact.phone as string | null) ?? "",
    };

    const changed = (Object.keys(fields) as (keyof FieldState)[]).filter(
      (key) => fields[key].trim() !== original[key].trim()
    );

    for (const column of changed) {
      const result = await updateField({
        table: "contacts",
        column,
        entityId: contact.id,
        newValue: fields[column].trim() || null,
        orgId: organizationId,
      });
      if (!result.success) {
        setError("Something went wrong saving your changes.");
        setSaving(false);
        return;
      }
      window.dispatchEvent(new CustomEvent("csc:field-updated", {
        detail: { table: "contacts", column, entityId: contact.id },
      }));
    }
    // updateField moved `name` with them; say so, for whatever waits on a name edit.
    if (changed.includes("first_name") || changed.includes("last_name")) {
      window.dispatchEvent(new CustomEvent("csc:field-updated", {
        detail: { table: "contacts", column: "name", entityId: contact.id },
      }));
    }

    const tagsChanged =
      selectedTags.size !== initialTags.size || [...selectedTags].some((t) => !initialTags.has(t));
    if (tagsChanged) {
      const tagResult = await updateContactTags(contact.id, organizationId, [...selectedTags]);
      if (!tagResult.success) {
        setError(tagResult.error ?? "Failed to save tags.");
        setSaving(false);
        return;
      }
      window.dispatchEvent(new CustomEvent("csc:field-updated", {
        detail: { table: "contacts", column: "contact_type", entityId: contact.id },
      }));
    }

    // An email just added to someone with none (e.g. a walk-up named at the
    // conference desk without one): stay open, because the login section
    // below can now offer the invite. Closing here made the admin reopen the
    // contact to find the button.
    if (changed.includes("work_email") && !original.work_email.trim() && fields.work_email.trim()) {
      const refreshed = await getContactLoginStatus(organizationId, contact.id);
      setLoginStatus(refreshed.status ?? null);
      setSaving(false);
      if (refreshed.status && !refreshed.status.hasAccount && !refreshed.status.skipReason && !refreshed.status.loginHeldBy) {
        setInviteNotice("Saved. Send the invite to give them a login.");
        return;
      }
      onClose();
      return;
    }

    setSaving(false);
    onClose();
  }

  // ── Procurement save (unreachable in create-mode — tab isn't rendered) ─────
  async function handleProcurementSave() {
    if (!contact) return;
    setSaving(true);
    setError(null);

    const existingBuyers = procurementInfo?.category_buyers ?? [];
    const updatedBuyers = [];
    const processedCategories = new Set<string>();

    // Update existing category entries — preserve other buyers' subcategories, update this contact's
    for (const entry of existingBuyers) {
      const isChecked = buyerCategories.has(entry.category);
      const ids = new Set(entry.contact_ids);
      isChecked ? ids.add(contact.id) : ids.delete(contact.id);

      // Update contact_subcategories: touch only this contact's entry
      const contactSubs = { ...(entry.contact_subcategories ?? {}) };
      if (isChecked && subcategoryMap[entry.category]?.size) {
        contactSubs[contact.id] = [...subcategoryMap[entry.category]];
      } else {
        delete contactSubs[contact.id];
      }

      updatedBuyers.push({
        category: entry.category,
        contact_ids: [...ids],
        contact_subcategories: Object.keys(contactSubs).length > 0 ? contactSubs : undefined,
      });
      processedCategories.add(entry.category);
    }

    // Add new categories this contact checked that weren't in the org's setup yet
    for (const cat of buyerCategories) {
      if (!processedCategories.has(cat)) {
        const mySubs = subcategoryMap[cat] ? [...subcategoryMap[cat]] : [];
        updatedBuyers.push({
          category: cat,
          contact_ids: [contact.id],
          contact_subcategories: mySubs.length > 0 ? { [contact.id]: mySubs } : undefined,
        });
      }
    }

    const updatedData: ProcurementInfo = {
      ...(procurementInfo ?? {}),
      category_buyers: updatedBuyers.length > 0 ? updatedBuyers : undefined,
    };

    const result = await updateProcurementInfo(organizationId, updatedData);
    setSaving(false);

    if (result.success) {
      onProcurementSave?.(updatedData);
      onClose();
    } else {
      setError("Failed to save procurement changes.");
    }
  }

  function handleSave() {
    if (tab === "details") return handleDetailsSave();
    return handleProcurementSave();
  }

  const saveLabel = saving ? "Saving…" : isCreate ? "Add contact" : "Save";
  // The Conference tab is a read-out with a chase link; there is nothing on it
  // this viewer is permitted to write, so it gets no Save.
  const showSaveButton = tab !== "conference";

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-[200] bg-black/40 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <div className="fixed inset-0 z-[201] flex items-center justify-center p-4 pointer-events-none">
        <div className="pointer-events-auto w-full max-w-md bg-white rounded-2xl shadow-2xl animate-in fade-in slide-in-from-bottom-4 duration-200 flex flex-col max-h-[90vh]">

          {/* Header */}
          <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100 shrink-0">
            <h2 className="text-base font-semibold text-[#1A1A1A]">{isCreate ? "Add contact" : "Edit contact"}</h2>
            <button
              onClick={onClose}
              className="text-gray-400 hover:text-gray-600 transition-colors"
              aria-label="Close"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Tabs — shown when this contact has anything beyond details. */}
          {(showProcurement || showConference) && (
            <div className="flex border-b border-gray-100 shrink-0">
              <button
                onClick={() => { setTab("details"); setError(null); }}
                className={`flex-1 py-2.5 text-xs font-semibold uppercase tracking-wider transition-colors ${
                  tab === "details"
                    ? "border-b-2 border-[#EE2A2E] text-[#EE2A2E]"
                    : "text-gray-400 hover:text-gray-600"
                }`}
              >
                Details
              </button>
              {showProcurement && (
                <button
                  onClick={() => { setTab("procurement"); setError(null); }}
                  className={`flex-1 py-2.5 text-xs font-semibold uppercase tracking-wider transition-colors ${
                    tab === "procurement"
                      ? "border-b-2 border-[#EE2A2E] text-[#EE2A2E]"
                      : "text-gray-400 hover:text-gray-600"
                  }`}
                >
                  Procurement
                </button>
              )}
              {showConference && (
                <button
                  onClick={() => { setTab("conference"); setError(null); }}
                  className={`flex-1 py-2.5 text-xs font-semibold uppercase tracking-wider transition-colors ${
                    tab === "conference"
                      ? "border-b-2 border-[#EE2A2E] text-[#EE2A2E]"
                      : "text-gray-400 hover:text-gray-600"
                  }`}
                >
                  Conference
                </button>
              )}
            </div>
          )}

          {/* Body — scrollable */}
          <div className="overflow-y-auto flex-1">
            {/* ── Details tab ── */}
            {tab === "details" && (
              <div className="px-6 py-5 space-y-4">
                <div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">First name</label>
                      <input
                        type="text"
                        value={fields.first_name}
                        onChange={(e) => setFields((f) => ({ ...f, first_name: e.target.value }))}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                        placeholder="First name"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">Last name</label>
                      <input
                        type="text"
                        value={fields.last_name}
                        onChange={(e) => setFields((f) => ({ ...f, last_name: e.target.value }))}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                        placeholder="Last name"
                      />
                    </div>
                  </div>
                  <p className="mt-1.5 text-xs text-gray-500">Their conference badge prints these.</p>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">Email</label>
                  <input
                    type="email"
                    value={fields.work_email}
                    onChange={(e) => setFields((f) => ({ ...f, work_email: e.target.value }))}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                    placeholder="work@example.com"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">Role / Title</label>
                  <input
                    type="text"
                    value={fields.role_title}
                    onChange={(e) => setFields((f) => ({ ...f, role_title: e.target.value }))}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                    placeholder="e.g. Store Manager"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">Phone</label>
                  <input
                    type="tel"
                    value={fields.work_phone_number}
                    onChange={(e) => setFields((f) => ({ ...f, work_phone_number: e.target.value }))}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                    placeholder="+1 (555) 000-0000"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">
                    Tags
                  </label>
                  <p className="text-[11px] text-gray-400 mb-2">
                    People we stay in touch with who aren&apos;t a current member/partner login. Tagged contacts never get a portal login or Circle account.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {CONTACT_TAGS.map((tag) => {
                      const checked = selectedTags.has(tag.value);
                      return (
                        <button
                          key={tag.value}
                          type="button"
                          onClick={() => {
                            setSelectedTags((prev) => {
                              const next = new Set(prev);
                              checked ? next.delete(tag.value) : next.add(tag.value);
                              return next;
                            });
                          }}
                          className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                            checked
                              ? "bg-[#EE2A2E] text-white"
                              : "bg-white border border-gray-300 text-gray-600 hover:border-gray-400"
                          }`}
                        >
                          {tag.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* ── Login ── */}
                {isCreate ? (
                  <div className="pt-1 border-t border-gray-100">
                    <label
                      className={`flex items-start gap-3 px-3 py-2.5 rounded-lg border transition-colors ${
                        canInvite
                          ? "border-gray-200 bg-gray-50 cursor-pointer hover:bg-gray-100"
                          : "border-gray-100 bg-gray-50/60 cursor-not-allowed"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-[#EE2A2E] focus:ring-[#EE2A2E] disabled:cursor-not-allowed"
                        checked={sendInvite && canInvite}
                        disabled={!canInvite}
                        onChange={(e) => setSendInvite(e.target.checked)}
                      />
                      <span className="min-w-0">
                        <span
                          className={`block text-sm font-medium ${
                            canInvite ? "text-[#1A1A1A]" : "text-gray-400"
                          }`}
                        >
                          Give them a login
                        </span>
                        <span className="block text-[11px] text-gray-500 mt-0.5">
                          {!trimmedEmail
                            ? "Add an email address above to invite them."
                            : tagsBlockLogin
                              ? "Tagged contacts don't get a login or Circle account."
                              : "Creates their account and emails them an invite to set a password."}
                        </span>
                      </span>
                    </label>

                    {sendInvite && canInvite && (
                      <div className="mt-2 pl-3">
                        <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">
                          Access level
                        </label>
                        <select
                          value={inviteRole}
                          onChange={(e) => setInviteRole(e.target.value as "member" | "org_admin")}
                          className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30 focus:border-[#EE2A2E]"
                        >
                          <option value="member">Member — can view and edit their own profile</option>
                          <option value="org_admin">Admin — can manage this organization</option>
                        </select>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="pt-1 border-t border-gray-100">
                    <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">
                      Login
                    </label>
                    {loginLoading ? (
                      <p className="text-xs text-gray-400 px-3 py-2.5">Checking…</p>
                    ) : !loginStatus ? (
                      <p className="text-xs text-gray-400 px-3 py-2.5">Couldn&apos;t check login status.</p>
                    ) : loginStatus.hasAccount && loginStatus.membership?.status === "active" ? (
                      <p className="text-xs text-gray-600 px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200">
                        {loginStatus.hasSignedIn
                          ? `Has a login (${loginStatus.membership.role === "org_admin" ? "Admin" : "Member"}).`
                          : `Invited as ${loginStatus.membership.role === "org_admin" ? "Admin" : "Member"} — hasn't signed in yet.`}
                      </p>
                    ) : loginStatus.loginHeldBy ? (
                      <p className="text-xs text-gray-500 px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200">
                        No login of their own. This address&apos;s login belongs to {loginStatus.loginHeldBy}, who shares it.
                      </p>
                    ) : loginStatus.skipReason ? (
                      <p className="text-xs text-gray-500 px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200">
                        No login — {LOGIN_SKIP_MESSAGES[loginStatus.skipReason]}.
                      </p>
                    ) : (
                      <div className="px-3 py-2.5 rounded-lg bg-amber-50 border border-amber-200">
                        <p className="text-xs text-amber-800 font-medium">
                          No login — they can&apos;t sign in.
                        </p>
                        <div className="mt-2 flex items-center gap-2">
                          <select
                            value={inviteRole}
                            onChange={(e) => setInviteRole(e.target.value as "member" | "org_admin")}
                            className="flex-1 min-w-0 px-2 py-1.5 text-xs border border-amber-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#EE2A2E]/30"
                          >
                            <option value="member">Member</option>
                            <option value="org_admin">Admin</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => void handleSendInvite()}
                            disabled={inviting}
                            className="px-3 py-1.5 bg-[#EE2A2E] hover:bg-[#D92327] text-white text-xs font-semibold rounded-lg transition-colors disabled:opacity-60 shrink-0"
                          >
                            {inviting ? "Sending…" : "Send invite"}
                          </button>
                        </div>
                      </div>
                    )}
                    {inviteNotice && (
                      <p className="text-[11px] text-gray-500 mt-1.5 px-3">{inviteNotice}</p>
                    )}
                  </div>
                )}

                {/* Visibility toggle — edit-mode only, nothing to toggle before a contact exists */}
                {!isCreate && (
                <div className="pt-1 border-t border-gray-100">
                  <button
                    onClick={onToggleHidden}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg border transition-colors text-sm ${
                      isHidden
                        ? "border-amber-200 bg-amber-50 text-amber-700"
                        : "border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100"
                    }`}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      {isHidden ? (
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" />
                        </svg>
                      ) : (
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                          <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        </svg>
                      )}
                      {isHidden ? "Hidden from the community" : "Visible to the community"}
                    </span>
                    <span className="text-xs text-gray-400">{isHidden ? "Click to show" : "Click to hide"}</span>
                  </button>
                </div>
                )}
              </div>
            )}

            {/* ── Conference tab ── */}
            {tab === "conference" && conferenceObligations && (
              <div className="px-6 py-5 space-y-4">
                <p className="text-xs text-gray-500">
                  What the organisers still need from this person, based on what
                  they&rsquo;re booked into. Every one of these is theirs to answer — the
                  badge name comes from the Details tab, and the rest only they can
                  give us.
                </p>
                {/* Theirs to answer, not yours. Listed so you know what is
                    holding the roster up and can chase the right person — but
                    with no input, because a colleague's guess at an allergy
                    reads as confirmed and is worse than a blank. The server
                    refuses these from anyone but the person themselves. */}
                {(() => {
                  const theirs = conferenceObligations.fields.filter((f) =>
                    isPersonalObligation(f.key)
                  );
                  if (theirs.length === 0) return null;
                  const outstanding = theirs.filter(
                    (f) => !(conferenceObligations.values[f.key] ?? "").trim()
                  );
                  const who = (contact?.name as string | null) ?? "This person";
                  const mailto = contactEmailForNudge
                    ? `mailto:${contactEmailForNudge}?subject=${encodeURIComponent(
                        "Your conference details"
                      )}&body=${encodeURIComponent(
                        `Hi,\n\nCould you add your conference details before the show? Sign in and open your profile, click Edit, and fill in: ${outstanding
                          .map((f) => f.label.toLowerCase())
                          .join(", ")}.\n\nThanks!`
                      )}`
                    : null;
                  return (
                    <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-3">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                        {who} adds these themselves
                      </p>
                      <ul className="mt-1.5 space-y-1">
                        {theirs.map((f) => {
                          const value = (conferenceObligations.values[f.key] ?? "").trim();
                          return (
                            <li key={f.key} className="text-sm text-gray-700">
                              {f.label}:{" "}
                              {!value ? (
                                <span className="text-amber-800">not answered yet</span>
                              ) : conferenceObligations.canSeeValues ? (
                                <span className="text-gray-900">{value}</span>
                              ) : (
                                // A manager needs to know whether to chase, not
                                // what the allergy is. The value never reaches
                                // this browser — the server sends a marker.
                                <span className="text-green-700">answered</span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      {outstanding.length > 0 && (
                        <p className="mt-2 text-xs text-gray-500">
                          They sign in, open their own profile and click Edit.{" "}
                          {mailto && (
                            <a href={mailto} className="font-medium text-[#EE2A2E] hover:underline">
                              Email them a reminder
                            </a>
                          )}
                        </p>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* ── Procurement tab ── */}
            {tab === "procurement" && (
              <div className="px-6 py-5">
                <p className="text-xs text-gray-500 mb-4">
                  Check the categories you buy for. All subcategories are selected by default — deselect any that don't apply to you.
                </p>
                <div className="space-y-2">
                  {VENDOR_CATEGORIES.map((cat) => {
                    const checked = buyerCategories.has(cat);
                    const subs = CATEGORY_SUBCATEGORIES[cat];
                    return (
                      <div key={cat} className="border border-gray-200 rounded-xl overflow-hidden">
                        <label className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-gray-50 transition-colors">
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded border-gray-300 text-[#EE2A2E] focus:ring-[#EE2A2E] cursor-pointer"
                            checked={checked}
                            onChange={() => {
                              setBuyerCategories((prev) => {
                                const next = new Set(prev);
                                if (next.has(cat)) {
                                  next.delete(cat);
                                  setSubcategoryMap((sm) => { const n = { ...sm }; delete n[cat]; return n; });
                                } else {
                                  next.add(cat);
                                  // Auto-select all subcategories — deselect individually to narrow
                                  const subs = CATEGORY_SUBCATEGORIES[cat];
                                  if (subs?.length) {
                                    setSubcategoryMap((sm) => ({ ...sm, [cat]: new Set(subs) }));
                                  }
                                }
                                return next;
                              });
                            }}
                          />
                          <span className="text-sm font-medium text-[#1A1A1A]">{cat}</span>
                        </label>

                        {checked && subs && subs.length > 0 && (
                          <div className="border-t border-gray-100 bg-gray-50 px-4 py-3">
                            <p className="text-[10px] uppercase tracking-wider text-gray-400 font-semibold mb-2">Your subcategories</p>
                            <div className="flex flex-wrap gap-2">
                              {subs.map((sub) => {
                                const selected = subcategoryMap[cat]?.has(sub) ?? false;
                                return (
                                  <button
                                    key={sub}
                                    type="button"
                                    onClick={() => {
                                      setSubcategoryMap((prev) => {
                                        const existing = new Set(prev[cat] ?? []);
                                        existing.has(sub) ? existing.delete(sub) : existing.add(sub);
                                        return { ...prev, [cat]: existing };
                                      });
                                    }}
                                    className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                      selected
                                        ? "bg-[#EE2A2E] text-white"
                                        : "bg-white border border-gray-300 text-gray-600 hover:border-gray-400"
                                    }`}
                                  >
                                    {sub}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {sharedWith ? (
            <div className="shrink-0 border-t border-amber-200 bg-amber-50 px-6 py-4">
              <p className="text-sm font-medium text-[#1A1A1A]">
                {fields.work_email.trim()} is already used by {sharedWith.map((m) => m.name).join(", ")}. Is this
                one of them, or someone else who shares that address?
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {sharedWith.map((m) => (
                  <button
                    key={m.contactId}
                    onClick={() => void handleDetailsSave({ contactId: m.contactId })}
                    disabled={saving}
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:border-gray-400 disabled:opacity-60"
                  >
                    It&apos;s {m.name}
                  </button>
                ))}
                <button
                  onClick={() => void handleDetailsSave("new")}
                  disabled={saving}
                  className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:border-gray-400 disabled:opacity-60"
                >
                  Someone else, sharing the address
                </button>
              </div>
              <p className="mt-2 text-xs text-gray-600">
                Someone else gets their own record. The login stays with whoever already has it.
              </p>
            </div>
          ) : null}

          {/* Footer */}
          <div className="shrink-0 flex items-center justify-end gap-3 px-6 py-4 border-t border-gray-100">
            {error && <p className="text-xs text-red-600 mr-auto">{error}</p>}
            <button
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800 transition-colors"
            >
              Cancel
            </button>
            {showSaveButton && (
              <button
                onClick={() => void handleSave()}
                disabled={saving}
                className="px-4 py-2 bg-[#EE2A2E] hover:bg-[#D92327] text-white text-sm font-semibold rounded-xl transition-colors disabled:opacity-60"
              >
                {saveLabel}
              </button>
            )}
          </div>

        </div>
      </div>
    </>
  );
}

/**
 * Concrete examples, because "Dietary restrictions" alone gets answered "none"
 * by people who do need a gluten-free plate. Kept here rather than on the
 * obligation definition: what someone owes is a fact worth a schema, how to
 * ask them is not.
 */
const CONFERENCE_PLACEHOLDERS: Record<string, string> = {
  display_name: "Name as it should read on the badge",
  contact_email: "Where their confirmation goes",
  dietary_restrictions: "Vegetarian, celiac, nut allergy…",
  accessibility_needs: "Step-free access, seating near the front…",
  emergency_contact_name: "Who we call if something happens",
  emergency_contact_phone: "Mobile is best",
};
