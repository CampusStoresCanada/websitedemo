import "server-only";
import type { createAdminClient } from "@/lib/supabase/admin";
import { requireAuthenticated, canManageOrganization } from "@/lib/auth/guards";
import { getProgramsConfig, resolveConferenceTier } from "@/lib/policy/engine";
import { loadPolicyTargeting, orgAdminAcceptedVersionIds } from "./legal-acceptance";
import { requiredPolicyEntityIds } from "./legal-policies";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * The agreements an organisation is facing, split by WHO has to accept them.
 *
 * The split is the whole point. Of the six policies on CSC 2027, two are the
 * buyer's — the person who bought the booth signs the Exhibitor Agreement —
 * and four are each attendee's own. An org admin cannot accept a code of
 * conduct on behalf of their staff, and `recordLegalAcceptance` correctly
 * refuses to let them: it records against the authenticated user and rejects
 * any other user id unless you are a global admin.
 *
 * So the org page needs two different things: buttons for what the admin owes,
 * and a roster for what their people owe. Presenting one list would imply the
 * admin can clear all of it, which is exactly the mistake the consent work
 * corrected elsewhere — the company answers for the company, people answer for
 * themselves.
 */

export type OrgLegalDoc = {
  versionId: string;
  documentType: string;
  title: string;
  content: string;
  /** buyer | assignee | both | null (unmanaged — treated as everyone's) */
  acceptBy: string | null;
  /** Signed for the company: one of this org's admins has accepted it. */
  accepted: boolean;
  /** When the VIEWER accepted it, if they did. */
  acceptedAt: string | null;
};

export type AssigneeLegalStatus = {
  personId: string;
  name: string;
  /** No account yet, so they cannot have accepted anything. */
  hasAccount: boolean;
  outstanding: number;
  /** This row is the person looking at the page. */
  isViewer: boolean;
};

export type OrgLegalStatus = {
  /** What the company signs: buyer and both. Only an admin of this org can. */
  mine: OrgLegalDoc[];
  /** The viewer is an admin of THIS organisation, so they may sign for it. */
  canSign: boolean;
  /** Titles each attendee accepts for themselves. */
  theirsTitles: string[];
  people: AssigneeLegalStatus[];
  /**
   * Where an attendee accepts their own agreements: the conference welcome
   * page, the one surface for assignee documents.
   *
   * ⛔ The org admin is very often an attendee too. NBCC, 2026-11-24: the only
   * person registered was the admin, so the roster showed "Steve Thompson,
   * 2 outstanding" with nothing to press, under "Nothing for you to sign". The
   * reminder email links here, so this page has to lead to the documents.
   */
  acceptOwnHref: string | null;
  /** The viewer's own attendee agreements still open, minus any already in `mine`. */
  ownOutstanding: number;
};

const TITLES: Record<string, string> = {
  code_of_conduct: "Vendor Code of Conduct",
  member_code_of_conduct: "Member Code of Conduct",
  exhibitor_agreement: "Exhibitor & Booth Agreement",
  privacy_notice: "Privacy & Recording Release",
  speaker_agreement: "Speaker & Presenter Agreement",
  terms_and_conditions: "Terms & Conditions",
};

const titleFor = (documentType: string) =>
  TITLES[documentType] ??
  documentType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export async function loadOrgLegalStatus(
  db: AdminClient,
  conferenceId: string,
  organizationId: string,
  viewerUserId: string
): Promise<OrgLegalStatus> {
  // Defence in depth. Today the only caller is a page that has already run
  // requireOrgAdminOrSuperAdmin, but this returns payment and agreement data
  // for a named organisation — if it is ever called from a route that forgets
  // to guard, that is a leak with no error to notice. Cheap to re-check.
  const auth = await requireAuthenticated();
  if (!auth.ok || !canManageOrganization(auth.ctx, organizationId)) {
    throw new Error("Not authorized for this organization");
  }

  const nowIso = new Date().toISOString();
  const { data: versions } = await db
    .from("conference_legal_versions")
    .select("id, document_type, content, policy_entity_id, version")
    .eq("conference_id", conferenceId)
    .lte("effective_at", nowIso)
    .order("version", { ascending: false });

  // One live document per type — a superseded version is not a second thing to
  // accept, it is the same obligation at an older wording.
  type VersionRow = {
    id: string; document_type: string; content: string | null;
    policy_entity_id: string | null; version: number;
  };
  const latestByType = new Map<string, VersionRow>();
  for (const v of (versions ?? []) as VersionRow[]) {
    if (!latestByType.has(v.document_type)) latestByType.set(v.document_type, v);
  }
  if (latestByType.size === 0) {
    return { mine: [], canSign: false, theirsTitles: [], people: [], acceptOwnHref: null, ownOutstanding: 0 };
  }

  const { data: org } = await db
    .from("organizations")
    .select("type")
    .eq("id", organizationId)
    .maybeSingle();
  const programs = await getProgramsConfig();
  const audienceSourceRoles = [resolveConferenceTier(org?.type, programs)];

  /*
    ⛔ `heldEntityIds: []` MEANT HOLDING-BASED TARGETING COULD NEVER FIRE HERE.

    isPolicyRequired matches on audience OR on a held entity. Passing an empty
    array left only the audience arm, so at org level a policy could be aimed
    at "whoever holds a booth" and reach nobody — while one aimed at the
    `partner` audience reached every partner, booth or not.

    That is how a Big Ideas Day buyer with no booth was asked to accept the
    Exhibitor & Booth Agreement, and it is why the Speaker & Presenter
    Agreement — which has no audience and no ownership target — currently
    reaches no one at all.

    The empty array also made the two surfaces disagree: the per-person gate
    resolves real holdings, so a policy could be required of the people and
    invisible to the org that has to countersign it.
  */
  const { data: heldRows } = await db
    .from("entity_balances")
    .select("entity_id")
    .eq("conference_id", conferenceId)
    .eq("organization_id", organizationId);
  const heldEntityIds = [...new Set((heldRows ?? []).map((r) => r.entity_id).filter((id): id is string => !!id))];

  const policies = await loadPolicyTargeting(db, conferenceId);
  const required = requiredPolicyEntityIds(policies, { audienceSourceRoles, heldEntityIds });

  // accept_by lives on the policy entity's attributes.
  const policyIds = [...latestByType.values()]
    .map((v) => v.policy_entity_id)
    .filter((id): id is string => !!id);
  const { data: policyEntities } = policyIds.length
    ? await db.from("conference_entities").select("id, attributes").in("id", policyIds)
    : { data: [] };
  const acceptByPolicy = new Map(
    (policyEntities ?? []).map((p) => [
      p.id,
      ((p.attributes as Record<string, unknown> | null)?.["accept_by"] as string | undefined) ?? null,
    ])
  );

  const { data: mineAccepted } = await db
    .from("legal_acceptances")
    .select("legal_version_id, accepted_at")
    .eq("user_id", viewerUserId);
  const acceptedAtByVersion = new Map(
    (mineAccepted ?? []).map((a) => [a.legal_version_id, a.accepted_at as string | null])
  );

  /*
    ⛔ Only this organisation's own admin signs for it.

    canManageOrganization also lets every CSC global admin open this page, and
    they were offered the same Accept button "for the company". Pressing it
    would have recorded CSC staff as signing a partner's Exhibitor Agreement.
    They now see whether it is signed, with nothing to press.
  */
  const canSign = auth.ctx.orgAdminOrgIds.includes(organizationId);
  // Signed for the company = accepted by one of ITS admins, the same reading
  // the checklist check uses. Not the viewer's own record: shown to CSC staff,
  // that said "Not yet accepted by their admin" about the staff member.
  const companySigned = await orgAdminAcceptedVersionIds(
    db,
    organizationId,
    [...latestByType.values()].map((v) => v.id)
  );

  const mine: OrgLegalDoc[] = [];
  const theirsTitles: string[] = [];

  for (const v of latestByType.values()) {
    // A document with no policy entity is unmanaged and fails safe to shown,
    // matching getRequiredLegalDocuments.
    if (v.policy_entity_id && !required.has(v.policy_entity_id)) continue;
    const acceptBy = v.policy_entity_id ? acceptByPolicy.get(v.policy_entity_id) ?? null : null;
    const title = titleFor(v.document_type);

    if (acceptBy === "assignee") {
      theirsTitles.push(title);
      continue;
    }
    // buyer, both, or unmanaged — the person acting for the company signs.
    mine.push({
      versionId: v.id,
      documentType: v.document_type,
      title,
      content: v.content ?? "",
      acceptBy,
      // The company's document: signed once ANY of its admins has, read the
      // same way as the checklist check, so the page and the reminder cannot
      // disagree about whether it is done.
      accepted: companySigned.has(v.id),
      acceptedAt: acceptedAtByVersion.get(v.id) ?? null,
    });
    // "both" also lands on every attendee, so it belongs in their list too.
    if (acceptBy === "both") theirsTitles.push(title);
  }

  const { data: peopleRows } = await db
    .from("conference_people")
    .select("id, display_name, contact_email, user_id, assignment_status, canonical_person_id")
    .eq("conference_id", conferenceId)
    .eq("organization_id", organizationId);

  const assigneeVersionIds = [...latestByType.values()]
    .filter((v) => {
      if (v.policy_entity_id && !required.has(v.policy_entity_id)) return false;
      const ab = v.policy_entity_id ? acceptByPolicy.get(v.policy_entity_id) ?? null : null;
      return ab === "assignee" || ab === "both";
    })
    .map((v) => v.id);

  const userIds = (peopleRows ?? [])
    .map((p) => p.user_id)
    .filter((id): id is string => !!id);
  // Acceptances taken at the check-in desk are recorded for the PERSON (their
  // contact), who may have no login: count both.
  const contactIds = (peopleRows ?? [])
    .map((p) => p.canonical_person_id as string | null)
    .filter((id): id is string => !!id);
  const who = [
    userIds.length ? `user_id.in.(${userIds.join(",")})` : null,
    contactIds.length ? `contact_id.in.(${contactIds.join(",")})` : null,
  ].filter(Boolean);
  const { data: allAcceptances } = who.length && assigneeVersionIds.length
    ? await db
        .from("legal_acceptances")
        .select("user_id, contact_id, legal_version_id")
        .or(who.join(","))
        .in("legal_version_id", assigneeVersionIds)
    : { data: [] };
  const acceptedByUser = new Map<string, Set<string>>();
  const acceptedByContact = new Map<string, Set<string>>();
  for (const a of allAcceptances ?? []) {
    for (const [key, map] of [
      [a.user_id, acceptedByUser],
      [a.contact_id, acceptedByContact],
    ] as const) {
      if (!key) continue;
      const set = map.get(key) ?? new Set<string>();
      set.add(a.legal_version_id);
      map.set(key, set);
    }
  }

  // A "both" document (Terms & Conditions) is in `mine` AND on the viewer's
  // own attendee list. One acceptance clears it in both places, so the header
  // must not count it twice: measured on the test partner, "5 for you to read
  // and accept" when there were four documents.
  // Only when the viewer signs for the company is `mine` counted at all.
  const mineIds = new Set(canSign ? mine.map((d) => d.versionId) : []);
  let ownOutstanding = 0;

  const people: AssigneeLegalStatus[] = (peopleRows ?? [])
    .filter((p) => p.assignment_status !== "canceled")
    .map((p) => {
      const accepted = new Set<string>([
        ...(p.user_id ? acceptedByUser.get(p.user_id) ?? [] : []),
        ...(p.canonical_person_id ? acceptedByContact.get(p.canonical_person_id as string) ?? [] : []),
      ]);
      const outstandingIds = assigneeVersionIds.filter((id) => !accepted.has(id));
      const isViewer = !!p.user_id && p.user_id === viewerUserId;
      if (isViewer) ownOutstanding = outstandingIds.filter((id) => !mineIds.has(id)).length;
      return {
        personId: p.id,
        name: p.display_name ?? p.contact_email ?? "Unnamed",
        hasAccount: !!p.user_id,
        outstanding: outstandingIds.length,
        isViewer,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const { data: instance } = await db
    .from("conference_instances")
    .select("year, edition_code")
    .eq("id", conferenceId)
    .maybeSingle();
  const acceptOwnHref = instance
    ? `/conference/${instance.year}/${instance.edition_code}/welcome`
    : null;

  return { mine, canSign, theirsTitles, people, acceptOwnHref, ownOutstanding };
}
