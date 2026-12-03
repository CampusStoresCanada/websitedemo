import { CONTAINMENT_ROLE } from "./inclusion";

/**
 * Which organisations can hold scheduled meetings: the ones holding a booth
 * that `includes` a suite. That is what a Connected Exhibitor booth is.
 *
 * Derived from the graph, never from a price or a product name, the same way
 * the scheduler derives it (see ./inclusion.ts). Lifted out of the meeting
 * picker so the exhibitor directory says "Connected Exhibitor" about exactly
 * the companies the picker does. Two readers of this question would sooner or
 * later disagree about who can be met.
 *
 * ⛔ SHOWN, NEVER ENFORCED. A pick of a company without a suite is still a
 * pick; see PresentOrg.takesMeetings.
 */
export type BalanceLink = { organization_id: string | null; entity_id: string | null };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SuiteDb = { from: (table: string) => any };

export async function loadOrgsWithMeetingSuites(
  db: SuiteDb,
  conferenceId: string,
  balances: readonly BalanceLink[]
): Promise<Set<string>> {
  const [{ data: suiteRefs }, { data: suiteEntities }] = await Promise.all([
    db
      .from("conference_entity_refs")
      .select("from_entity_id, to_entity_id, role")
      .eq("conference_id", conferenceId)
      .eq("role", CONTAINMENT_ROLE),
    db
      .from("conference_entities")
      .select("id")
      .eq("conference_id", conferenceId)
      .eq("kind", "suite"),
  ]);

  const suiteIds = new Set(((suiteEntities ?? []) as Array<{ id: string }>).map((e) => e.id));
  const boothsWithSuites = new Set(
    ((suiteRefs ?? []) as Array<{ from_entity_id: string; to_entity_id: string }>)
      .filter((r) => suiteIds.has(r.to_entity_id))
      .map((r) => r.from_entity_id)
  );

  const orgs = new Set<string>();
  for (const b of balances) {
    if (b.organization_id && b.entity_id && boothsWithSuites.has(b.entity_id)) {
      orgs.add(b.organization_id);
    }
  }
  return orgs;
}
