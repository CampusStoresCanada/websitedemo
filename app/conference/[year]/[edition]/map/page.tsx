import { getViewerContext } from "@/lib/visibility/viewer";
import { hasDraftPreviewAccess } from "@/lib/conference/draft-preview";
import { VISIBLE_CONFERENCE_STATUSES } from "@/lib/constants/conference";
import { createAdminClient } from "@/lib/supabase/admin";
import { readOne } from "@/lib/supabase/read";
import { loadMemberMap } from "@/lib/conference/member-map";
import DraftPreviewBanner from "@/components/conference/DraftPreviewBanner";
import MemberMap, { type ListView } from "@/components/conference/MemberMap";
import { loadMemberDirectory } from "@/lib/conference/member-directory";
import {
  applyDirectoryView,
  describeDirectoryView,
  directoryViewFromRecord,
  directoryViewToParams,
  narrowsDirectory,
} from "@/lib/conference/member-directory-filter";
import ExhibitorViewSwitch from "@/components/conference/ExhibitorViewSwitch";
import { resolveStoresOrg } from "@/lib/conference/stores-directory";
import { withEmbed } from "@/lib/admin/nav";

export const dynamic = "force-dynamic";

/**
 * The member's map. Sits beside /floor-plan, which sells booths, on the same
 * placement model — two viewers, one set of coordinates.
 *
 * Same visibility rule as its sibling: a conference nobody can see yet is
 * previewable by CSC staff and draft-preview orgs, and by nobody else. The map
 * itself carries no per-viewer filtering, because a floor plan showing who is
 * in which booth is exactly what gets printed in the book and handed out at
 * the door.
 */
export default async function ConferenceMapPage({
  params,
  searchParams,
}: {
  params: Promise<{ year: string; edition: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { year, edition } = await params;
  const query = await searchParams;
  const find = typeof query.find === "string" ? query.find : undefined;
  // From a schedule's "Show on map": the booth a meeting is in, and the booth
  // of the meeting before it, where the walk starts. A search wins if both came.
  const at = typeof query.at === "string" && !find ? query.at : undefined;
  const from = typeof query.from === "string" ? query.from : undefined;
  // Pinned in a Circle post: the root layout has already dropped the header
  // and footer; this keeps every link that stays on the floor in the frame.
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

  const { surfaces, things } = await loadMemberMap(conference.id);
  const directoryHref = `/conference/${conference.year}/${conference.edition_code}/directory`;

  /**
   * The exhibitor list's view, if one came across with the switch. Resolved
   * with the list's own loader and applyDirectoryView, with this viewer, so a
   * search for a contact's name lights up the same companies it lists.
   */
  const view = directoryViewFromRecord(query);
  let listView: ListView | null = null;
  if (narrowsDirectory(view)) {
    const { listings } = await loadMemberDirectory(conference.id, viewer);
    listView = {
      orgIds: applyDirectoryView(listings, view).map((l) => l.orgId),
      label: describeDirectoryView(view),
      listHref: withEmbed(`${directoryHref}?${directoryViewToParams(view).toString()}`, embedded),
    };
  }

  return (
    // Embedded, the page is exactly the frame's height and never scrolls: a
    // scroll inside a Circle post that is itself scrolling fights the reader
    // for every wheel turn. MemberMap gives the map whatever height is left.
    <main
      className={
        embedded
          ? "mx-auto flex h-dvh max-w-3xl flex-col gap-3 overflow-hidden px-3 py-3"
          : "mx-auto max-w-3xl space-y-4 px-4 py-6"
      }
    >
      {canPreviewUnpublished && !isPublicStatus && (
        <DraftPreviewBanner status={conference.status} />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold text-gray-900">{conference.name}</h1>
        <ExhibitorViewSwitch
          year={conference.year}
          edition={conference.edition_code}
          current="map"
          showStores={await resolveStoresOrg(viewer, conference.id).then((s) => s.isStaff || s.orgId !== null)}
          embedded={embedded}
        />
      </div>

      <MemberMap
        surfaces={surfaces}
        things={things}
        initialQuery={find ?? at ?? ""}
        meeting={at ? { at, from } : undefined}
        listView={listView}
        directoryHref={directoryHref}
        embedded={embedded}
      />
    </main>
  );
}
