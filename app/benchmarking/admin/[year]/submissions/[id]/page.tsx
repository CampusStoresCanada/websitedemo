import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import SubmissionDetail from "@/components/benchmarking/admin/SubmissionDetail";

interface Props {
  params: Promise<{ year: string; id: string }>;
}

export default async function SubmissionDetailPage({ params }: Props) {
  const { year, id } = await params;
  const supabase = await createClient();

  // Fetch the benchmarking row with org info
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: submission } = (await (supabase as any)
    .from("benchmarking")
    .select(
      `
      *,
      organization:organizations(id, name, slug, province)
    `
    )
    .eq("id", id)
    .single()) as { data: any };

  if (!submission) {
    redirect(`/benchmarking/admin/${year}/submissions`);
  }

  // Fetch delta flags for this submission
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: deltaFlags } = (await (supabase as any)
    .from("delta_flags")
    .select("*")
    .eq("benchmarking_id", id)
    .order("created_at", { ascending: false })) as { data: any[] | null };

  const org = submission.organization as unknown as {
    id: string;
    name: string;
    slug: string;
    province: string;
  };

  /*
    The config this store was asked, and the lists it filed.

    ⛔ Both, or the page is back where it started. The questions come from the
    survey's own field_config, so a retired column cannot reappear here; the
    lists come from their own tables, because since the category rebuild the
    sales figures are rows in benchmarking_categories and not columns on the
    submission. Rendering the submission without them is what made this screen
    show a year-old revenue figure and none of this year's.

    No prior-year row is loaded any more. The year-on-year comparison a reviewer
    needs is the delta flags below, which carry previous and current together
    and say which is which.
  */
  const { data: survey } = await supabase
    .from("benchmarking_surveys")
    .select("*")
    .eq("fiscal_year", submission.fiscal_year)
    .maybeSingle();

  const { getFieldConfig } = await import("@/lib/benchmarking/default-field-config");
  const { loadCategories } = await import("@/lib/actions/benchmarking-categories");
  const { loadOtherIncome, loadOtherExpenses, loadStaff } = await import(
    "@/lib/actions/benchmarking-financials"
  );
  const { loadCompetitors } = await import("@/lib/actions/benchmarking-competitors");
  const { loadLocations } = await import("@/lib/actions/benchmarking-locations");
  const { loadKeyDates } = await import("@/lib/actions/benchmarking-profile");

  /*
    Everything the store told us ABOUT its answers, in one place.

    Three sources, because a member's "flag" is three different records today:
    delta_flags (the magnitude check and the store's explanation),
    benchmarking_notes (a note against one field) and flags (the toolkit button
    on the question). A reviewer reading one store was only ever shown the
    first, and the other two live on their own cross-store queues.

    ⛔ The toolkit's own organization_id is NULL on every benchmarking flag, so
    the store is resolved from who raised it. That is a read-time inference and
    it is labelled as one on screen. The fix is for the toolkit to record the
    store at write time; deriving it here is not that fix.
  */
  const { loadSubmissionReview, loadReviewers } = await import(
    "@/lib/actions/benchmarking-submission-review"
  );

  const { data: fieldNotes } = await supabase
    .from("benchmarking_notes")
    .select("id, field_name, note, stated_value, computed_value, status, created_at")
    .eq("organization_id", org.id)
    .order("created_at", { ascending: false });

  const { data: orgPeople } = await supabase
    .from("user_organizations")
    .select("user_id")
    .eq("organization_id", org.id);
  const peopleIds = (orgPeople ?? []).map((r) => r.user_id as string).filter(Boolean);

  const { data: toolkitFlags } = peopleIds.length
    ? await supabase
        .from("flags")
        .select("id, flagger_name, note, element_content, status, created_at")
        .ilike("page_url", "%benchmarking%")
        .in("flagger_id", peopleIds.slice(0, 150))
        .order("created_at", { ascending: false })
    : { data: [] };

  const [
    review,
    reviewers,
    gmCategories,
    cmCategories,
    otherIncome,
    otherExpenses,
    staff,
    competitors,
    locations,
    keyDates,
  ] = await Promise.all([
    loadSubmissionReview(id),
    loadReviewers(),
    loadCategories(id, "general_merchandise"),
    loadCategories(id, "course_materials"),
    loadOtherIncome(id),
    loadOtherExpenses(id),
    loadStaff(id),
    loadCompetitors(id),
    loadLocations(id),
    loadKeyDates(org.id),
  ]);

  return (
    <div>
      <SubmissionDetail
        submission={submission}
        organizationName={org.name}
        deltaFlags={deltaFlags ?? []}
        review={review}
        reviewers={reviewers}
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        fieldNotes={(fieldNotes ?? []) as any[]}
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        toolkitFlags={(toolkitFlags ?? []) as any[]}
        // No survey row for that year leaves getFieldConfig on its default,
        // which is the structure the form falls back to as well.
        config={getFieldConfig(survey ?? {})}
        lists={{
          gmCategories,
          cmCategories,
          otherIncome,
          otherExpenses,
          staff,
          competitors,
          locations,
          keyDates,
        }}
      />
    </div>
  );
}
