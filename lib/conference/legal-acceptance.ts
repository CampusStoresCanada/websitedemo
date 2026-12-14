/**
 * DB-touching legal-acceptance resolution. Split out from
 * lib/actions/conference-legal.ts (a "use server" file whose two
 * acceptance-check wrappers, checkLegalAcceptance / getPersonAssigneeLegalGate,
 * both require an authenticated session) so the underlying logic — no auth
 * guard, just a db client + ids — is safely callable from contexts with no
 * session at all, like the checklist reminder engine's cron job.
 *
 * legal-policies.ts stays pure/DB-free on purpose (unit-testable); this file
 * is the DB-loading layer that feeds it, same role conference-legal.ts's now-
 * removed local copies played, just relocated so it's importable from
 * anywhere without dragging in "use server" or a session requirement.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/lib/database.types";
import { loadSeatHoldings } from "@/lib/conference/seats";
import { getProgramsConfig, resolveConferenceTier } from "@/lib/policy/engine";
import { inForceOrgLinkFilter } from "@/lib/auth/org-link";
import { LEGAL_DOCUMENT_LABELS, type LegalDocumentType } from "@/lib/constants/conference";
import {
  isLegallyExempt,
  requiredPolicyEntityIds,
  type PolicyTargeting,
  type Registrant,
} from "./legal-policies";

type AdminClient = ReturnType<typeof createAdminClient>;

type LegalVersionRow = Database["public"]["Tables"]["conference_legal_versions"]["Row"];

/**
 * What an agreement is called, on the company's page and in the email that
 * sends its admin there. One answer, so the name in the email is the name they
 * find on the page.
 */
export function agreementTitle(documentType: string): string {
  if (documentType === "privacy_notice") return "Privacy & Recording Release";
  return (
    LEGAL_DOCUMENT_LABELS[documentType as LegalDocumentType] ??
    documentType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

/**
 * The version of each conference document in force now: the highest version of
 * each document_type whose effective_at has passed. The one place that answers
 * it, for the agreement flows and the public terms page alike.
 */
export async function loadCurrentLegalVersions(
  db: AdminClient,
  conferenceId: string
): Promise<{ data: LegalVersionRow[]; error: string | null }> {
  const { data, error } = await db
    .from("conference_legal_versions")
    .select("*")
    .eq("conference_id", conferenceId)
    .lte("effective_at", new Date().toISOString())
    .order("version", { ascending: false });
  if (error) return { data: [], error: error.message };
  const latestByType = new Map<string, LegalVersionRow>();
  for (const doc of data ?? []) {
    if (!latestByType.has(doc.document_type)) latestByType.set(doc.document_type, doc);
  }
  return { data: [...latestByType.values()], error: null };
}

/**
 * Load the policy-targeting graph for a conference: for each `policy` entity,
 * whether it applies to everyone, which audience tiers it's `who`-targeted at,
 * and which entities `requires` it. Pure resolution lives in legal-policies.ts.
 */
export async function loadPolicyTargeting(
  db: AdminClient,
  conferenceId: string
): Promise<PolicyTargeting[]> {
  const { data: policies } = await db
    .from("conference_entities")
    .select("id, attributes")
    .eq("conference_id", conferenceId)
    .eq("kind", "policy");
  const policyIds = (policies ?? []).map((p) => p.id);
  if (policyIds.length === 0) return [];

  // who edges: policy --who--> audience (need the audience's source_role tier)
  const { data: whoRefs } = await db
    .from("conference_entity_refs")
    .select("from_entity_id, to_entity_id")
    .eq("conference_id", conferenceId)
    .eq("role", "who")
    .in("from_entity_id", policyIds);
  const audienceIds = [...new Set((whoRefs ?? []).map((r) => r.to_entity_id))];
  const audienceRole = new Map<string, string>();
  if (audienceIds.length > 0) {
    const { data: auds } = await db.from("conference_entities").select("id, attributes").in("id", audienceIds);
    for (const a of auds ?? []) {
      const role = (a.attributes as Record<string, unknown> | null)?.["source_role"];
      if (typeof role === "string") audienceRole.set(a.id, role);
    }
  }

  // requires edges: entity --requires--> policy
  const { data: reqRefs } = await db
    .from("conference_entity_refs")
    .select("from_entity_id, to_entity_id")
    .eq("conference_id", conferenceId)
    .eq("role", "requires")
    .in("to_entity_id", policyIds);

  return (policies ?? []).map((p) => {
    const attrs = (p.attributes as Record<string, unknown> | null) ?? {};
    const acceptByRaw = attrs["accept_by"];
    return {
      policyEntityId: p.id,
      appliesToAll: attrs["applies_to_all"] === true,
      whoSourceRoles: (whoRefs ?? [])
        .filter((r) => r.from_entity_id === p.id)
        .map((r) => audienceRole.get(r.to_entity_id))
        .filter((x): x is string => Boolean(x)),
      requiredByEntityIds: (reqRefs ?? []).filter((r) => r.to_entity_id === p.id).map((r) => r.from_entity_id),
      acceptBy: acceptByRaw === "buyer" || acceptByRaw === "assignee" || acceptByRaw === "both" ? acceptByRaw : null,
    };
  });
}

/**
 * Core acceptance check (no auth): the document types `userId` still owes for a
 * conference, given an optional registrant context (audience/held/role). Pass
 * userId=null for someone with no account yet (they've accepted nothing).
 */
export async function computeMissingLegal(
  db: AdminClient,
  conferenceId: string,
  userId: string | null,
  registrant?: Registrant,
  /**
   * The person's contact. An acceptance taken at the check-in desk is recorded
   * for the PERSON (they may have no login), so it counts here too.
   */
  contactId?: string | null
): Promise<{ allAccepted: boolean; missing: string[]; missingVersionIds: string[] }> {
  const nowIso = new Date().toISOString();
  const { data: versions } = await db
    .from("conference_legal_versions")
    .select("id, document_type, policy_entity_id")
    .eq("conference_id", conferenceId)
    .lte("effective_at", nowIso)
    .order("document_type", { ascending: true })
    .order("version", { ascending: false });
  if (!versions || versions.length === 0) return { allAccepted: true, missing: [], missingVersionIds: [] };

  // Latest version per type, remembering each one's policy entity.
  const latestByType = new Map<string, string>();
  const policyByVersion = new Map<string, string | null>();
  for (const row of versions) {
    if (!latestByType.has(row.document_type)) {
      latestByType.set(row.document_type, row.id);
      policyByVersion.set(row.id, row.policy_entity_id ?? null);
    }
  }

  // With a registrant, only require the docs the catalog policy graph targets
  // at them; without one, fall back to every active doc.
  let requiredTypes = [...latestByType.entries()];
  if (registrant) {
    // ⛔ Exempt tiers short-circuit the whole walk, not just the targeting.
    // A policy with `applies_to_all` and a legal version with no policy entity
    // ("unmanaged → fail safe") both bypass targeting entirely, so filtering
    // per-policy would still have chased staff for two documents.
    if (isLegallyExempt(registrant)) return { allAccepted: true, missing: [], missingVersionIds: [] };
    const policies = await loadPolicyTargeting(db, conferenceId);
    const requiredPolicies = requiredPolicyEntityIds(policies, registrant);
    requiredTypes = requiredTypes.filter(([, versionId]) => {
      const policyId = policyByVersion.get(versionId) ?? null;
      return policyId == null || requiredPolicies.has(policyId); // unmanaged → fail safe
    });
  }
  const requiredVersionIds = requiredTypes.map(([, versionId]) => versionId);

  const acceptedIds = new Set<string>();
  const who = [userId ? `user_id.eq.${userId}` : null, contactId ? `contact_id.eq.${contactId}` : null].filter(Boolean);
  if (who.length > 0 && requiredVersionIds.length > 0) {
    const { data: acceptances } = await db
      .from("legal_acceptances")
      .select("legal_version_id")
      .or(who.join(","))
      .in("legal_version_id", requiredVersionIds);
    for (const row of acceptances ?? []) acceptedIds.add(row.legal_version_id);
  }

  const owed = requiredTypes.filter(([, versionId]) => !acceptedIds.has(versionId));
  return {
    allAccepted: owed.length === 0,
    missing: owed.map(([documentType]) => documentType),
    missingVersionIds: owed.map(([, versionId]) => versionId),
  };
}

/**
 * The audience tier an organisation's people are held to.
 *
 * ⛔ Resolved through the configured membership programs, never a string
 * literal (`organizations.type` is "Vendor Partner", capitalised). Only
 * `partner`, `staff` and `non_member` diverge from `member`; `staff` must pass
 * through or the staff exemption can never fire. resolveConferenceTier also
 * feeds pricing, so the narrowing happens here, not there. One copy, for every
 * caller: the check-in desk AND the signed-in agreement gate on /me
 * (deriveAssigneeContext), which kept its own copy until 2026-11.
 *
 * ⚠️ resolveConferenceTier falls back to 'public' for any org type the
 * programs config does not name. With `programs.definitions` unset, the
 * defaults map Member and Vendor Partner; configure that policy without Vendor
 * Partner and partners silently fall to "member" here.
 */
export async function audienceForOrg(db: AdminClient, organizationId: string | null): Promise<string[]> {
  if (!organizationId) return ["member"];
  const { data: org } = await db.from("organizations").select("type").eq("id", organizationId).maybeSingle();
  const tier = resolveConferenceTier(org?.type, await getProgramsConfig());
  // ⛔ non_member too (2026-11): a day-pass buyer's school is a Non-Member
  // organisation. Folded into "member", the desk asked them for the Member
  // Code of Conduct, which checkout (getRequiredLegalDocumentsPublic with
  // "non_member") never showed them. Both now ask the same question.
  return [tier === "partner" || tier === "staff" || tier === "non_member" ? tier : "member"];
}

export type OwedAgreement = { versionId: string; documentType: string; content: string };

/**
 * What one person on a conference's roster still has to accept, with the text
 * to show them. The check-in desk asks this on every badge (Stephen,
 * 2026-10-23: "if we haven't gotten them to do it by the time they are at the
 * door, that is our last shot"). Same rule as registration: their audience,
 * what they hold, the assignee moment; acceptances by their login OR for them.
 */
export async function personOwedAgreements(
  db: AdminClient,
  conferenceId: string,
  personId: string
): Promise<OwedAgreement[]> {
  const { data: person } = await db
    .from("conference_people")
    .select("user_id, organization_id, canonical_person_id")
    .eq("conference_id", conferenceId)
    .eq("id", personId)
    .maybeSingle();
  if (!person) return [];
  const [audienceSourceRoles, { seats }] = await Promise.all([
    audienceForOrg(db, (person.organization_id as string | null) ?? null),
    loadSeatHoldings(db, { conferenceId, holderPersonId: personId }),
  ]);
  const { missingVersionIds } = await computeMissingLegal(
    db,
    conferenceId,
    (person.user_id as string | null) ?? null,
    { audienceSourceRoles, heldEntityIds: [...new Set(seats.map((seat) => seat.entityId))], role: "assignee" },
    (person.canonical_person_id as string | null) ?? null
  );
  if (missingVersionIds.length === 0) return [];
  const { data: versions } = await db
    .from("conference_legal_versions")
    .select("id, document_type, content")
    .in("id", missingVersionIds)
    .order("document_type");
  return (versions ?? []).map((v) => ({
    versionId: v.id as string,
    documentType: v.document_type as string,
    content: v.content as string,
  }));
}

/**
 * What an organisation still has to sign AS A COMPANY: the documents only the
 * buyer accepts (`accept_by: "buyer"`). On CSC 2027 that is the Exhibitor &
 * Booth Agreement, required of an org holding an exhibitor staff registration,
 * so members never owe anything here. Returns the owed version ids.
 *
 * ⛔ Signed by the company's own admin, nobody else. An acceptance counts only
 * from a user who is an org admin of THIS organisation now, by the same
 * in-force link rule sign-in uses. CSC staff can open every org page, and an
 * attendee is a person, not the company; neither one's acceptance signs for it.
 *
 * ⚠️ "both" documents (Terms & Conditions) are left out on purpose. Each
 * attendee already accepts them for themselves, and counting the company's
 * copy too would reopen this task for members whose admin is not attending
 * (11 member orgs when this was written, 2026-11-24).
 */
export async function orgCompanyAgreementsOwed(
  db: AdminClient,
  conferenceId: string,
  organizationId: string
): Promise<string[]> {
  const [audienceSourceRoles, policies, { data: heldRows }] = await Promise.all([
    audienceForOrg(db, organizationId),
    loadPolicyTargeting(db, conferenceId),
    db
      .from("entity_balances")
      .select("entity_id")
      .eq("conference_id", conferenceId)
      .eq("organization_id", organizationId),
  ]);
  const registrant: Registrant = {
    audienceSourceRoles,
    heldEntityIds: [...new Set((heldRows ?? []).map((r) => r.entity_id).filter((id): id is string => !!id))],
    role: "buyer",
  };
  const required = requiredPolicyEntityIds(policies, registrant);
  const companyPolicyIds = new Set(
    policies
      .filter((p) => p.acceptBy === "buyer" && required.has(p.policyEntityId))
      .map((p) => p.policyEntityId)
  );
  if (companyPolicyIds.size === 0) return [];

  const { data: current } = await loadCurrentLegalVersions(db, conferenceId);
  const versionIds = current
    .filter((v) => v.policy_entity_id && companyPolicyIds.has(v.policy_entity_id))
    .map((v) => v.id);
  if (versionIds.length === 0) return [];

  const signedIds = await orgAdminAcceptedVersionIds(db, organizationId, versionIds);
  return versionIds.filter((id) => !signedIds.has(id));
}

/**
 * Which of these document versions the company has accepted: accepted by a
 * user who is an org admin of this organisation now, by the same in-force
 * link rule sign-in uses. The one reading of "signed for the company", for
 * the checklist check and the org page alike.
 */
export async function orgAdminAcceptedVersionIds(
  db: AdminClient,
  organizationId: string,
  versionIds: string[]
): Promise<Set<string>> {
  if (versionIds.length === 0) return new Set();
  const { data: admins } = await db
    .from("user_organizations")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("role", "org_admin")
    .eq("status", "active")
    .or(inForceOrgLinkFilter());
  const adminIds = [...new Set((admins ?? []).map((a) => a.user_id).filter((id): id is string => !!id))];
  if (adminIds.length === 0) return new Set();

  const { data: signed } = await db
    .from("legal_acceptances")
    .select("legal_version_id")
    .in("user_id", adminIds)
    .in("legal_version_id", versionIds);
  return new Set((signed ?? []).map((s) => s.legal_version_id));
}

export type OrgAgreementsOwed = {
  /** Document types the COMPANY still has to sign, through its own admin. */
  company: string[];
  /** Each person with something of their own still to accept, and what. */
  people: { name: string; hasAccount: boolean; documentTypes: string[] }[];
  /** No one is named yet, so there is nobody to accept the personal ones. */
  nobodyNamed: boolean;
};

/**
 * Every agreement an organisation still has open, split by who accepts it: what
 * the company signs (orgCompanyAgreementsOwed), and what each of its registered
 * people accepts for themselves (personOwedAgreements, the one rule the check-in
 * desk uses: their login's acceptances or ones taken for them at the desk).
 * A partner needs BOTH done.
 *
 * ⛔ The reminder email and the "is this done" check read this one answer. The
 * email used to say only "accept your conference agreements", so RAINS' admin,
 * who had accepted all three of their own, was asked four times without being
 * told the booth agreement was the one left (2026-12-14).
 */
export async function orgAgreementsOwed(
  db: AdminClient,
  conferenceId: string,
  organizationId: string
): Promise<OrgAgreementsOwed> {
  const [companyVersionIds, { data: rows }] = await Promise.all([
    orgCompanyAgreementsOwed(db, conferenceId, organizationId),
    db
      .from("conference_people")
      .select("id, display_name, contact_email, user_id, assignment_status")
      .eq("conference_id", conferenceId)
      .eq("organization_id", organizationId),
  ]);

  let company: string[] = [];
  if (companyVersionIds.length > 0) {
    const { data: current } = await loadCurrentLegalVersions(db, conferenceId);
    company = current.filter((v) => companyVersionIds.includes(v.id)).map((v) => v.document_type);
  }

  // The same roster the company's page shows: a canceled person owes nothing.
  const roster = (rows ?? []).filter((p) => p.assignment_status !== "canceled");
  const people = await Promise.all(
    roster.map(async (p) => ({
      name: (p.display_name as string | null)?.trim() || (p.contact_email as string | null) || "Unnamed",
      hasAccount: !!p.user_id,
      documentTypes: (await personOwedAgreements(db, conferenceId, p.id as string)).map((d) => d.documentType),
    }))
  );
  return {
    company,
    people: people
      .filter((p) => p.documentTypes.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name)),
    nobodyNamed: roster.length === 0,
  };
}

/**
 * Org-level rollup for the checklist engine: the company has signed what it
 * signs, and every registered person has accepted everything the catalog policy
 * graph requires of them. Nobody registered yet is not complete.
 *
 * ⛔ Until 2026-11-24 this read only the attendees (role "assignee"), so the
 * Exhibitor & Booth Agreement, accept_by "buyer", was never checked even
 * though the task asked partners to sign it.
 */
export async function computeOrgLegalCompleteness(
  db: AdminClient,
  conferenceId: string,
  organizationId: string
): Promise<boolean> {
  const owed = await orgAgreementsOwed(db, conferenceId, organizationId);
  return owed.company.length === 0 && owed.people.length === 0 && !owed.nobodyNamed;
}
