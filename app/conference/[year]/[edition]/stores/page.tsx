import { redirect } from "next/navigation";
import { getViewerContext } from "@/lib/visibility/viewer";
import { hasDraftPreviewAccess } from "@/lib/conference/draft-preview";
import { VISIBLE_CONFERENCE_STATUSES } from "@/lib/constants/conference";
import { createAdminClient } from "@/lib/supabase/admin";
import { readOne } from "@/lib/supabase/read";
import { loadStoresDirectory, resolveStoresOrg } from "@/lib/conference/stores-directory";
import { getConfirmedExhibitors } from "@/lib/actions/conference-entities";
import AdminOrgSwitcher from "@/components/conference/AdminOrgSwitcher";
import DraftPreviewBanner from "@/components/conference/DraftPreviewBanner";
import MemberDirectory from "@/components/conference/MemberDirectory";
import ExhibitorViewSwitch from "@/components/conference/ExhibitorViewSwitch";
import { directoryViewFromRecord } from "@/lib/conference/member-directory-filter";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { withEmbed } from "@/lib/admin/nav";
import { getMeetingPreferences } from "@/lib/actions/conference-meeting-preferences";

export const dynamic = "force-dynamic";

/**
 * Who is coming from the stores — the exhibitor directory's other side, for
 * exhibitors. The same list component, so search, sorts, the URL view, the
 * top 5 and the toolkit's Export all behave exactly as they do for members.
 *
 * For someone at a company exhibiting at this conference, and for CSC staff,
 * who pick which exhibitor to see it as (resolveStoresOrg). Everyone else is
 * sent to the exhibitor list.
 */
export default async function ConferenceStoresPage({
  params,
  searchParams,
}: {
  params: Promise<{ year: string; edition: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { year, edition } = await params;
  const query = await searchParams;
  // Pinned in a Circle post: see the map page.
  const embedded = query.embed === "1";
  const viewer = await getViewerContext();
  const path = `/conference/${year}/${edition}/stores`;
  if (!viewer.userId) redirect(loginWithNext(path, query));

  const canPreviewUnpublished =
    viewer.viewerLevel === "admin" ||
    viewer.viewerLevel === "super_admin" ||
    hasDraftPreviewAccess(viewer.viewerOrgIds);

  const conference = await readOne(`conference ${year}/${edition}`, () =>
    createAdminClient()
      .from("conference_instances")
      .select("id, name, year, edition_code, status")
      .eq("year", parseInt(year, 10))
      .eq("edition_code", edition)
      .maybeSingle()
  );

  const isPublicStatus =
    !!conference &&
    VISIBLE_CONFERENCE_STATUSES.includes(
      conference.status as (typeof VISIBLE_CONFERENCE_STATUSES)[number]
    );

  if (!conference || (!isPublicStatus && !canPreviewUnpublished)) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-12">
        <h1 className="text-2xl font-semibold text-gray-900">Conference not found</h1>
      </main>
    );
  }

  const requestedOrgId = typeof query.org === "string" ? query.org : null;
  const { orgId: exhibitingOrgId, isStaff } = await resolveStoresOrg(viewer, conference.id, requestedOrgId);
  if (!exhibitingOrgId && !isStaff) {
    redirect(withEmbed(`/conference/${conference.year}/${conference.edition_code}/directory`, embedded));
  }

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold text-gray-900">{conference.name}</h1>
      <ExhibitorViewSwitch
        year={conference.year}
        edition={conference.edition_code}
        current="stores"
        showStores
        embedded={embedded}
      />
    </div>
  );
  const switcher = isStaff ? (
    <AdminOrgSwitcher
      orgs={(await getConfirmedExhibitors(conference.id)).map((o) => ({ id: o.id, name: o.name }))}
      selectedOrgId={exhibitingOrgId}
      basePath={path}
      label="view as"
    />
  ) : null;

  if (!exhibitingOrgId) {
    return (
      <main className="mx-auto max-w-3xl space-y-4 px-4 py-6">
        {header}
        {switcher}
        <p className="text-sm text-gray-600">
          Pick an exhibitor above to see the Stores tab the way they see it.
        </p>
      </main>
    );
  }

  const { listings, departments } = await loadStoresDirectory(conference.id, exhibitingOrgId, viewer);
  const initialView = directoryViewFromRecord(query);

  /**
   * The COMPANY's top 5, the same list as its org page (Steve, 2026-12-02: an
   * exhibitor's organization picks, its staff don't). Only someone who manages
   * the company gets the button; getMeetingPreferences refuses everyone else.
   */
  const prefs = await getMeetingPreferences(conference.id, exhibitingOrgId);
  const topFive =
    prefs.success && prefs.data
      ? {
          conferenceId: conference.id,
          forOrgId: exhibitingOrgId,
          chosen: prefs.data.topChoiceOrgIds,
          pickable: prefs.data.present.map((o) => o.id),
          limit: prefs.data.limit,
        }
      : null;

  return (
    <main className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      {canPreviewUnpublished && !isPublicStatus && (
        <DraftPreviewBanner status={conference.status} />
      )}

      {header}
      {switcher}
      <p className="text-sm text-gray-600">
        Who&apos;s coming from the stores. You&apos;ll see someone&apos;s name if they&apos;ve chosen
        to be listed. More appear here as stores register.
      </p>

      <MemberDirectory
        variant="stores"
        listings={listings}
        departments={departments}
        mapHref={`/conference/${conference.year}/${conference.edition_code}/map`}
        initialView={initialView}
        topFive={topFive}
        loginHref={null}
        embedded={embedded}
      />
    </main>
  );
}
