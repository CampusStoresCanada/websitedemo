import { requireAuthenticated } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { listOrgsPresent } from "@/lib/actions/conference-meeting-preferences";
import { findExhibitingConference } from "@/lib/conference/stores-directory";
import ExhibitorViewSwitch from "@/components/conference/ExhibitorViewSwitch";

/**
 * The way into the Stores tab from /me, for someone at an exhibiting company
 * who is not registered themselves.
 *
 * Registered people already have the Map | Exhibitors | Stores switch in their
 * conference section above, so this renders nothing for them. Everyone else at
 * an exhibitor (most of a partner's people, until their staff are named) would
 * otherwise have no way in from their own page.
 *
 * The list itself lives on the Stores tab — the member directory reused — not
 * here. A second copy on /me was the thing this replaced.
 */
export default async function StoresAttendingSection() {
  const auth = await requireAuthenticated();
  if (!auth.ok) return null;

  const found = await findExhibitingConference(auth.ctx.activeOrgIds);
  if (!found) return null;
  const { conference, orgId } = found;

  const { data: registered } = await createAdminClient()
    .from("conference_people")
    .select("id")
    .eq("conference_id", conference.id)
    .eq("user_id", auth.ctx.userId)
    .neq("assignment_status", "canceled")
    .limit(1);
  if ((registered ?? []).length > 0) return null;

  const stores = await listOrgsPresent(conference.id, orgId);
  if (stores.length === 0) return null;

  return (
    <section
      id="stores_attending"
      className="scroll-mt-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white p-5"
    >
      <div>
        <h2 className="text-lg font-semibold text-gray-900">{conference.name}</h2>
        <p className="mt-0.5 text-sm text-gray-600">
          {stores.length} {stores.length === 1 ? "store is" : "stores are"} coming so far. See who
          from each one on the Stores tab.
        </p>
      </div>
      <ExhibitorViewSwitch year={conference.year} edition={conference.edition_code} showStores />
    </section>
  );
}
