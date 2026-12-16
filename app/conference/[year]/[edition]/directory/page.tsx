import { getViewerContext } from "@/lib/visibility/viewer";
import { hasDraftPreviewAccess } from "@/lib/conference/draft-preview";
import { VISIBLE_CONFERENCE_STATUSES } from "@/lib/constants/conference";
import { createAdminClient } from "@/lib/supabase/admin";
import { readOne } from "@/lib/supabase/read";
import { loadMemberDirectory } from "@/lib/conference/member-directory";
import DraftPreviewBanner from "@/components/conference/DraftPreviewBanner";
import MemberDirectory from "@/components/conference/MemberDirectory";
import ExhibitorViewSwitch from "@/components/conference/ExhibitorViewSwitch";
import { resolveStoresOrg } from "@/lib/conference/stores-directory";
import { directoryViewFromRecord } from "@/lib/conference/member-directory-filter";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { getMyMeetingPreferences } from "@/lib/actions/conference-meeting-preferences";

export const dynamic = "force-dynamic";

/**
 * Who is on the floor, browsable by what they sell. The map's other half, and
 * the screen equivalent of the printed directory — same orgs, same booth
 * numbers, same categories, sourced from real purchases rather than the
 * for-sale catalogue.
 */
export default async function ConferenceDirectoryPage({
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

  // Contacts and meeting picks are the viewer's own, so the viewer goes in.
  const { listings, departments } = await loadMemberDirectory(conference.id, viewer);
  const initialView = directoryViewFromRecord(query);

  /**
   * The reader's own top 5, if they are registered — the same read /me makes,
   * so the card button and the /me picker are one list. Anyone else (not
   * signed in, not registered, CSC staff on neither side) gets no button.
   */
  const prefs = viewer.userId ? await getMyMeetingPreferences(conference.id) : null;
  const topFive =
    prefs?.success && prefs.data
      ? {
          conferenceId: conference.id,
          chosen: prefs.data.chosenOrgIds,
          // Only the other side, only who is coming: the picker's own roster.
          pickable: prefs.data.present.map((o) => o.id),
          limit: prefs.data.limit,
        }
      : null;
  const mapHref = `/conference/${conference.year}/${conference.edition_code}/map`;

  return (
    <main className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      {canPreviewUnpublished && !isPublicStatus && (
        <DraftPreviewBanner status={conference.status} />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold text-gray-900">{conference.name}</h1>
        <ExhibitorViewSwitch
          year={conference.year}
          edition={conference.edition_code}
          current="directory"
          showStores={await resolveStoresOrg(viewer, conference.id).then((s) => s.isStaff || s.orgId !== null)}
          embedded={embedded}
        />
      </div>

      <MemberDirectory
        listings={listings}
        departments={departments}
        mapHref={mapHref}
        initialView={initialView}
        topFive={topFive}
        loginHref={
          viewer.userId
            ? null
            : // Sign-in opens in its own tab when embedded, so it comes back to
              // the full page there, not the header-less one.
              loginWithNext(`/conference/${conference.year}/${conference.edition_code}/directory`, {
                ...query,
                embed: undefined,
              })
        }
        embedded={embedded}
      />
    </main>
  );
}
