import { redirect } from "next/navigation";
import { requireAuthenticated, isGlobalAdmin } from "@/lib/auth/guards";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { createAdminClient } from "@/lib/supabase/admin";
import { newestStated, type StatedNoteRow } from "@/lib/benchmarking/stated-figures";
import { STATEMENT_LINE_LABELS } from "@/lib/benchmarking/financial-lines";
import NotesQueue from "@/components/benchmarking/admin/NotesQueue";

export const metadata = {
  title: "Explanations awaiting you | Campus Stores Canada",
  description: "Approve, decline or publish the notes reviewers have written.",
};

/**
 * The committee lead's queue.
 *
 * Two piles, and the second is the one that needs judgement:
 *
 *   secretary_review   a reviewer has written an explanation and it needs a
 *                      yes or no before the store ever sees it.
 *   respondent_review  the store was asked and has not answered. Silence is a
 *                      legitimate answer and never publishes on its own — the
 *                      only way past it is a deliberate override with a written
 *                      reason attached.
 *
 * Gated on the capability rather than on being Sean, so it becomes the next
 * secretary's queue the day the office changes hands.
 */
export default async function BenchmarkingNotesPage({
  params,
}: {
  params: Promise<{ year: string }>;
}) {
  const { year } = await params;

  const auth = await requireAuthenticated();
  if (!auth.ok) redirect(loginWithNext(`/benchmarking/admin/${year}/notes`));

  const { globalRole, capabilities } = auth.ctx;
  const isLead =
    isGlobalAdmin(globalRole) ||
    capabilities.includes("benchmarking.committee_lead");
  if (!isLead) redirect("/benchmarking");

  const db = createAdminClient();

  const { data: notes } = await db
    .from("benchmarking_notes")
    .select(
      "id, survey_id, organization_id, field_name, note, stated_value, computed_value, status, created_at, respondent_at, respondent_decision, published_on_override, override_reason, organizations(name)",
    )
    .in("status", ["secretary_review", "respondent_review"])
    .order("created_at", { ascending: true });

  /*
    A store that says it again adds a row, and the report only ever runs the
    newest. Asked over EVERY status and year by year: the newer answer may
    already be published, and last year's figure is not a newer one.
  */
  const { data: allStated } = await db
    .from("benchmarking_notes")
    .select("id, survey_id, organization_id, field_name, note, stated_value, status, created_at")
    .not("stated_value", "is", null);
  const bySurvey = new Map<string, StatedNoteRow[]>();
  for (const r of (allStated ?? []) as unknown as (StatedNoteRow & { survey_id: string })[]) {
    bySurvey.set(r.survey_id, [...(bySurvey.get(r.survey_id) ?? []), r]);
  }
  const current = new Set(
    [...bySurvey.values()].flatMap((rows) => newestStated(rows).map((r) => r.id)),
  );

  const rows = (notes ?? []).map((n) => {
    const org = n.organizations as unknown as { name?: string } | null;
    return {
      id: n.id as string,
      organizationName: org?.name ?? "Unknown store",
      fieldName: n.field_name as string,
      fieldLabel: STATEMENT_LINE_LABELS[n.field_name as string] ?? null,
      note: n.note as string,
      stated: n.stated_value === null ? null : Number(n.stated_value),
      computed: n.computed_value === null ? null : Number(n.computed_value),
      replaced: n.stated_value !== null && !current.has(n.id as string),
      status: n.status as "secretary_review" | "respondent_review",
      createdAt: n.created_at as string,
      // How long the store has had it. A note sitting unanswered for three
      // weeks is a different decision from one sent yesterday.
      askedAt: (n.respondent_at as string) ?? null,
      respondentDecision: (n.respondent_decision as string) ?? null,
      publishedOnOverride: n.published_on_override === true,
      overrideReason: (n.override_reason as string) ?? null,
    };
  });

  return <NotesQueue rows={rows} />;
}
