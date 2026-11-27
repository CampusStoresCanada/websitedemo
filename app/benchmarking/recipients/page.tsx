import { notFound, redirect } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAuthenticated, isGlobalAdmin } from "@/lib/auth/guards";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { listDirectoryContacts } from "@/lib/contacts/directory";
import RecipientQueue from "@/components/benchmarking/recipients/RecipientQueue";
import RegionAssignment from "@/components/benchmarking/recipients/RegionAssignment";
import { PATCHES, patchFor } from "@/lib/benchmarking/rep-patches";

export const metadata = {
  title: "Recipient Confirmation | Campus Stores Canada",
  description: "Confirm who should receive the benchmarking survey.",
};

/**
 * Rep patches, not comparison groups.
 *
 * The comparison view keeps Quebec separate because a province is a regulatory
 * jurisdiction and that is a real peer group. A rep patch is a workload, and
 * two stores is not one — so Quebec rides with Atlantic here and only here.
 * See lib/benchmarking/comparison.ts for the other map.
 */

export default async function RecipientsPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string }>;
}) {
  const { year } = await searchParams;
  const auth = await requireAuthenticated();
  if (!auth.ok) redirect(loginWithNext("/benchmarking/recipients", { year }));

  const { supabase, userId, globalRole, capabilities } = auth.ctx;
  const admin = isGlobalAdmin(globalRole);
  const isRep = capabilities.includes("benchmarking.recipient_confirm");
  if (!isRep && !admin) redirect("/benchmarking");

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: surveys } = (await (supabase as any)
    .from("benchmarking_surveys")
    .select("id, title, fiscal_year, status")
    .order("fiscal_year", { ascending: false })) as { data: any[] | null };

  /*
    ⛔ Which cycle, not whichever survey sorted first.

    This took the newest survey of any status. The moment next year's DRAFT
    existed, the live cycle's recipients vanished from the only page that can
    change them: on 2026-11-27, with FY2026 open and stores still filing, a
    store's wrong respondent could not be put right here because the page
    showed FY2027's empty queue.

    A year in the link wins (the cycle page passes its own), and a year with no
    cycle is a 404 rather than a quiet fall back to another one. With no year,
    the survey that is collecting, the same rule /benchmarking/survey uses,
    then the newest of any status for the stretch between cycles when the
    draft is the only one with work to do.
  */
  const all = (surveys ?? []) as { id: string; title: string; fiscal_year: number; status: string }[];
  const survey = year
    ? all.find((s) => String(s.fiscal_year) === year) ?? null
    : all.find((s) => s.status === "beta" || s.status === "open") ?? all[0] ?? null;

  if (year && !survey) notFound();

  if (!survey) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-16 text-center">
        <p className="text-sm text-gray-500">No survey set up yet.</p>
      </div>
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (supabase as any)
    .from("benchmarking_recipients")
    .select("*")
    .eq("survey_id", survey.id);
  // Reps see their own region; the office sees everything.
  if (!admin) query = query.eq("assigned_to", userId);
  const rawRows = ((await query) as { data: any[] | null }).data ?? [];

  /*
    ⛔ Test organisations are filtered at READ, not only when the queue is built.

    The builder already excludes them and so does the send, but a row written
    before those filters existed sat here looking exactly like a real
    recipient — a test store among the ones this survey is addressed to. A
    filter that only runs at creation cannot clean up after itself, and the row
    it leaves behind is indistinguishable from a store somebody is about to
    mail.
  */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: testOrgs } = (await (supabase as any)
    .from("organizations")
    .select("id")
    .eq("is_test", true)) as { data: { id: string }[] | null };
  const testOrgIds = new Set((testOrgs ?? []).map((o) => o.id));

  const recipients = rawRows.filter(
    (r: { organization_id: string }) => !testOrgIds.has(r.organization_id),
  );
  const orgIds = recipients.map((r) => r.organization_id);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: orgs } = (await (supabase as any)
    .from("organizations")
    .select("id, name, province, slug")
    .in(
      "id",
      orgIds.length ? orgIds : ["00000000-0000-0000-0000-000000000000"],
    )) as {
    data: any[] | null;
  };
  const orgById = new Map((orgs ?? []).map((o) => [o.id, o]));

  // Access was already decided above (rep or admin). Contacts read on the
  // session client would return only your own org's rows, silently, and the
  // page would tell a rep "nobody on file" for all 52 stores.
  const contacts = await listDirectoryContacts<{
    id: string;
    organization_id: string | null;
    name: string | null;
    role_title: string | null;
    work_email: string | null;
    email: string | null;
    is_primary: boolean | null;
    profile_id: string | null;
  }>({
    organizationIds: orgIds,
    fields:
      "id, organization_id, name, role_title, work_email, email, is_primary, profile_id",
    /*
      ⛔ Being unlisted in the directory is not being unreachable.

      `hidden` is a person's choice about the website and the printed book. It
      was also dropping them from this queue, and a card whose recipient is not
      in its list falls back to showing the org admin AS IF they were the
      recipient. A store director who had chosen not to be listed could be
      neither seen nor picked by the office, and the card named someone else as
      the person the survey went to.

      Administrators always see everyone (isVisibleTo in
      lib/contacts/visibility.ts). A regional rep is another store's director,
      so the person's choice still stands for them.
    */
    includeHidden: admin,
  });

  const contactsByOrg = new Map<string, typeof contacts>();
  for (const c of contacts) {
    if (!c.organization_id) continue;
    const list = contactsByOrg.get(c.organization_id) ?? [];
    list.push(c);
    contactsByOrg.set(c.organization_id, list);
  }

  // Who took part last year — the signal that decides queue order.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: prior } = (await (supabase as any)
    .from("benchmarking")
    .select("organization_id")
    .eq("fiscal_year", survey.fiscal_year - 1)) as { data: any[] | null };
  const participated = new Set((prior ?? []).map((b) => b.organization_id));


  /*
    Who the store itself says runs it: its org admins.

    ⛔ NOT contacts.is_primary, which is being retired. Nothing in the product
    can set is_primary — it only ever came from imports — so it is stale by
    construction, and a stale flag is what sent three stores to the office with
    eight perfectly good people on file. Every one of the 53 stores has an
    active org admin; only 51 have an is_primary.

    Matched on (profile, org), because contacts is per person PER ORG and a
    profile_id is not unique across the table.
  */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: orgAdminLinks } = (await (createAdminClient() as any)
    .from("user_organizations")
    .select("user_id, organization_id")
    .in("organization_id", orgIds)
    .eq("status", "active")
    .eq("role", "org_admin")) as { data: any[] | null };

  const adminProfilesByOrg = new Map<string, Set<string>>();
  for (const l of orgAdminLinks ?? []) {
    const set = adminProfilesByOrg.get(l.organization_id as string) ?? new Set<string>();
    set.add(l.user_id as string);
    adminProfilesByOrg.set(l.organization_id as string, set);
  }

  const items = recipients.map((r) => {
    const org = orgById.get(r.organization_id);
    const list = (contactsByOrg.get(r.organization_id) ?? []).sort(
      (a, b) => Number(b.is_primary) - Number(a.is_primary),
    );
    return {
      id: r.id as string,
      // The recipient row id and the organization id are different things and
      // both are needed: the queue acts on the row, region assignment matches
      // on the org.
      orgId: r.organization_id as string,
      status: r.status as string,
      note: (r.note as string) ?? null,
      contactId: (r.contact_id as string) ?? null,
      orgName: org?.name ?? "Unknown store",
      orgSlug: (org?.slug as string | undefined) ?? null,
      province: org?.province ?? "",
      region: patchFor(org?.province),
      participatedLastYear: participated.has(r.organization_id),
      invited: r.invited_at != null,
      contacts: list.map((c) => ({
        id: c.id as string,
        name: (c.name as string) ?? "Unnamed",
        roleTitle: (c.role_title as string) ?? null,
        email: (c.work_email as string) ?? (c.email as string) ?? null,
        isPrimary: c.is_primary === true,
        isOrgAdmin:
          c.profile_id != null &&
          (adminProfilesByOrg.get(r.organization_id as string)?.has(
            c.profile_id as string,
          ) ??
            false),
      })),
    };
  });

  // The stores we know least about, first.
  items.sort((a, b) => {
    const rank = (x: typeof a) =>
      x.status !== "unconfirmed" && x.status !== "escalated"
        ? 3
        : x.contacts.length === 0
          ? 0
          : x.participatedLastYear
            ? 2
            : 1;
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.orgName.localeCompare(b.orgName);
  });

  // Who can hold a region, and what each region currently looks like. Only
  // people who actually carry the capability are offerable — otherwise the
  // dropdown invites you to assign someone whose queue will refuse them.
  const adminDb = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: repRows }, { data: assignedRows }] = (await Promise.all([
    (adminDb as any)
      .from("capability_contributions")
      .select("subject_id, display_name")
      .eq("capability", "benchmarking.recipient_confirm")
      .eq("is_active", true),
    (adminDb as any)
      .from("benchmarking_recipients")
      .select("organization_id, assigned_to")
      .eq("survey_id", survey.id)
      .not("assigned_to", "is", null),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ])) as { data: any[] | null }[];

  const reps = [
    ...new Map(
      (repRows ?? []).map((r: any) => [
        r.subject_id as string,
        { id: r.subject_id as string, name: (r.display_name as string) ?? "Unknown" },
      ]),
    ).values(),
  ];

  const assignedByOrg = new Map(
    (assignedRows ?? []).map((r: any) => [r.organization_id as string, r.assigned_to as string]),
  );
  const repNameById = new Map(reps.map((r) => [r.id, r.name]));

  /*
    ⛔ PATCHES, not a hand-typed list. These rows are looked up by name inside
    RegionAssignment, and the five comparison regions were pasted here against
    a panel that renders four patches, so "Atlantic & Quebec" matched nothing:
    nine stores reported as zero, and its rep could never be displayed.
  */
  const regionRows = PATCHES.map((region) => {
    const inRegion = items.filter((i) => i.region === region);
    const repId = inRegion.map((i) => assignedByOrg.get(i.orgId)).find(Boolean) ?? null;
    return {
      region,
      storeCount: inRegion.length,
      repId,
      repName: repId ? repNameById.get(repId) ?? null : null,
    };
  });

  return (
    <>
      <RecipientQueue
        surveyTitle={survey.title}
        fiscalYear={survey.fiscal_year}
        isAdmin={admin}
        items={items}
      />
      {/*
        Admin only, and below the queue on purpose. Confirming who the right
        person is comes first; sending is what you do once that work is done.
      */}
      {admin && (
        <div className="mx-auto mt-8 max-w-5xl space-y-8 px-4 pb-12">
          {/* Regions before sending: an unassigned region means a rep who sees
              an empty queue and concludes there is nothing to do. */}
          <RegionAssignment
            surveyId={survey.id}
            regions={regionRows}
            people={reps}
          />
          {/*
            ⛔ No cohort panel. Being "in the beta" is holding
            benchmarking.beta_tester, appointed on the committee card — one
            thing that is both the access and the notification. The flag beside
            it was a second, weaker answer: per store rather than per person, so
            everybody there could file, and nobody was told because the opening
            mail goes to the people who hold the capability.
          */}
          {/*
            ⛔ The send panel is NOT here any more. It lives under the cycle
            timeline on /benchmarking/admin, beside every other act of the
            office, because that is where elections puts its sends and because
            a step that says "invite the stores" should not send you to the
            regional reps' working queue to do it. Duplicating it here would be
            two places to mail 53 stores from.
          */}
        </div>
      )}
    </>
  );
}
