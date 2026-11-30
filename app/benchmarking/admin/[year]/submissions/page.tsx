import { redirect } from "next/navigation";
import { isGlobalAdmin, requireAuthenticated } from "@/lib/auth/guards";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { opensBenchmarkingAdmin } from "@/lib/auth/capability-names";
import { createClient } from "@/lib/supabase/server";
import SubmissionsTable from "@/components/benchmarking/admin/SubmissionsTable";

export default async function SubmissionsPage({
  params,
}: {
  params: Promise<{ year: string }>;
}) {
  const { year } = await params;

  // Gated here and not only in the layout. A page that relies on its parent
  // for authorisation is one refactor away from being wide open, and this one
  // lists named member stores.
  const auth = await requireAuthenticated();
  if (!auth.ok) redirect(loginWithNext(`/benchmarking/admin/${year}/submissions`));
  const { userId, globalRole, capabilities } = auth.ctx;
  if (!isGlobalAdmin(globalRole) && !opensBenchmarkingAdmin(capabilities)) {
    redirect("/benchmarking");
  }

  const supabase = await createClient();

  // Get latest survey
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: latestSurvey } = (await (supabase as any)
    .from("benchmarking_surveys")
    .select("*")
    // ⛔ The cycle named in the route, not whichever sorted first.
    .eq("fiscal_year", Number(year))
    .maybeSingle()) as { data: any };

  if (!latestSurvey) {
    return (
      <div>
        <h1 className="text-2xl font-bold text-gray-900 mb-6">Submissions</h1>
        <p className="text-gray-500">No surveys exist yet.</p>
      </div>
    );
  }

  // Get all benchmarking rows for this fiscal year with org info
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: submissions } = (await (supabase as any)
    .from("benchmarking")
    .select(
      `
      id,
      status,
      submitted_at,
      updated_at,
      verified_by,
      verified_at,
      organization_id,
      organization:organizations(id, name, slug)
    `
    )
    .eq("fiscal_year", latestSurvey.fiscal_year)
    .order("updated_at", { ascending: false })) as { data: any[] | null };

  // Get flag counts per benchmarking_id
  const benchmarkingIds = submissions?.map((s) => s.id) ?? [];
  let flagCounts: Record<string, number> = {};

  if (benchmarkingIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: flags } = (await (supabase as any)
      .from("delta_flags")
      .select("benchmarking_id, committee_status")
      .in("benchmarking_id", benchmarkingIds)) as { data: any[] | null };

    if (flags) {
      for (const f of flags) {
        flagCounts[f.benchmarking_id] = (flagCounts[f.benchmarking_id] || 0) + 1;
      }
    }
  }

  /*
    Who has each store, and what they made of it.

    ⛔ Separate from verified_by in the same row on purpose: a reviewer saying
    the figures read as reasonable and the committee signing the year off are
    two different acts by two different people, and a list that showed one
    under the other's heading would let the first be mistaken for the second.
  */
  const { loadReviewsForYear } = await import(
    "@/lib/actions/benchmarking-submission-review"
  );
  const reviews = new Map(await loadReviewsForYear(latestSurvey.fiscal_year));

  const tableData = (submissions ?? []).map((s) => {
    const org = s.organization as unknown as { id: string; name: string; slug: string } | null;
    const review = reviews.get(s.id as string) ?? null;
    return {
      id: s.id,
      organizationName: org?.name ?? "Unknown",
      organizationSlug: org?.slug ?? "",
      status: s.status ?? "draft",
      submittedAt: s.submitted_at,
      updatedAt: s.updated_at,
      verifiedBy: s.verified_by,
      verifiedAt: s.verified_at,
      flagCount: flagCounts[s.id] ?? 0,
      reviewerId: review?.assignedTo ?? null,
      reviewerName: review?.assignedToName ?? null,
      reviewOutcome: review?.outcome ?? null,
    };
  });

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900 mb-2">Submissions</h1>
      <p className="text-sm text-gray-500 mb-6">
        FY{latestSurvey.fiscal_year} &mdash; {latestSurvey.title}
      </p>
      <SubmissionsTable
        submissions={tableData}
        fiscalYear={latestSurvey.fiscal_year}
        viewerId={userId}
      />
    </div>
  );
}
