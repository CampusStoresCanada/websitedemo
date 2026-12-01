import { markValue } from "@/lib/benchmarking/canary";
import {
  deriveStatement,
  statementLineValue,
  STATEMENT_LINE_LABELS,
  type StatementParts,
} from "./financial-lines";

/**
 * Figures a store says are not what we calculated.
 *
 * On the Review step, beside every calculated line, a store can say "not
 * right?", give its own number and say why. The form told it the explanation
 * would be published beside the figure, and nothing on the report read either.
 *
 * Three things hold:
 *
 *   OURS STAYS THE COMPARISON. Every median and standing uses the calculated
 *   figure, because it is the only one worked out the same way for everybody.
 *   Theirs sits beside it. Neither replaces the other.
 *
 *   NOTHING REACHES ANOTHER STORE UNTIL IT IS PUBLISHED, and only for a store
 *   this reader may already see named. The approval chain in
 *   lib/actions/benchmarking-notes decides the first and resolveCut the second.
 *   This file decides neither.
 *
 *   ONE FIGURE PER LINE, THE NEWEST. Saying it again inserts a row rather than
 *   changing the last one. If the newest has not been published, the older one
 *   is not either: it is a figure the store has since replaced.
 */

export interface StatedNoteRow {
  id: string;
  organization_id: string;
  field_name: string;
  note: string | null;
  stated_value: number | string | null;
  status: string | null;
  created_at: string;
  published_on_override?: boolean | null;
  override_reason?: string | null;
}

export interface StatedFigure {
  id: string;
  organizationId: string;
  organizationName: string;
  lineKey: string;
  label: string;
  /** What the survey works out from their answers today. */
  ours: number | null;
  /** What they say it is. */
  stated: number;
  note: string;
  published: boolean;
  /** Set when it ran without the store's answer; the lead's reason travels with it. */
  overrideReason: string | null;
}

/** The report measure a statement line sits behind, for the ones that have one. */
export const METRIC_OF_LINE: Record<string, string> = {
  total_revenue: "revenue",
  gross_margin: "gross_margin_pct",
  operating_income: "net_margin_pct",
};

const MARK_PREFIX = "statement.";

/**
 * The fingerprint key for our side of a line.
 *
 * Total revenue is already on the report as a measure. It takes that measure's
 * key so one copy never shows two different figures for the same thing.
 */
export function markKeyOfLine(lineKey: string): string {
  return lineKey === "total_revenue" ? "revenue" : `${MARK_PREFIX}${lineKey}`;
}

export function lineOfMarkKey(fieldKey: string): string | null {
  return fieldKey.startsWith(MARK_PREFIX) ? fieldKey.slice(MARK_PREFIX.length) : null;
}

/**
 * The newest stated figure for each line a store has answered.
 *
 * ⛔ Compared as instants, not strings: the same moment can be written with or
 * without fractional seconds, and "…:42+00" sorts after "…:42.9+00" as text.
 */
export function newestStated<T extends StatedNoteRow>(rows: T[]): T[] {
  const newest = new Map<string, T>();
  for (const row of rows) {
    if (row.stated_value === null || row.stated_value === undefined) continue;
    if (row.status === "draft") continue;
    const key = `${row.organization_id}|${row.field_name}`;
    const held = newest.get(key);
    if (!held || Date.parse(row.created_at) >= Date.parse(held.created_at)) {
      newest.set(key, row);
    }
  }
  return [...newest.values()];
}

/** Under a dollar apart is rounding, not a disagreement. */
function sameFigure(ours: number | null, stated: number): boolean {
  return ours !== null && Math.abs(ours - stated) < 1;
}

/**
 * What one reader may see.
 *
 * `namedPeerIds` must come from ComparisonCut.named and nowhere else.
 */
export function buildStatedFigures(input: {
  notes: StatedNoteRow[];
  statementByOrg: Map<string, StatementParts>;
  nameById: Map<string, string>;
  viewerOrgId: string;
  namedPeerIds: Set<string>;
}): { own: StatedFigure[]; peers: StatedFigure[] } {
  const { notes, statementByOrg, nameById, viewerOrgId, namedPeerIds } = input;
  const own: StatedFigure[] = [];
  const peers: StatedFigure[] = [];

  for (const row of newestStated(notes)) {
    const label = STATEMENT_LINE_LABELS[row.field_name];
    const parts = statementByOrg.get(row.organization_id);
    const stated = Number(row.stated_value);
    if (!label || !parts || !Number.isFinite(stated)) continue;

    const isOwn = row.organization_id === viewerOrgId;
    const published = row.status === "published";
    if (!isOwn && !(published && namedPeerIds.has(row.organization_id))) continue;

    const trueOurs = statementLineValue(deriveStatement(parts), row.field_name);
    // Decided on the true figure: a mark must never invent a disagreement.
    if (sameFigure(trueOurs, stated)) continue;

    (isOwn ? own : peers).push({
      id: row.id,
      organizationId: row.organization_id,
      organizationName: nameById.get(row.organization_id) ?? "A member store",
      lineKey: row.field_name,
      label,
      // Returns a store's own figure untouched, like every other figure here.
      ours: markValue({
        recipientOrgId: viewerOrgId,
        targetOrgId: row.organization_id,
        fieldKey: markKeyOfLine(row.field_name),
        value: trueOurs,
      }),
      /*
        ⛔ Theirs is never marked. Stores quote the number in the explanation
        beside it, so a shifted copy would contradict its own sentence, and a
        mark somebody can see is not a mark.
      */
      stated,
      note: row.note ?? "",
      published,
      overrideReason: row.published_on_override ? (row.override_reason ?? null) : null,
    });
  }

  const lineOrder = Object.keys(STATEMENT_LINE_LABELS);
  const order = (a: StatedFigure, b: StatedFigure) =>
    a.organizationName.localeCompare(b.organizationName) ||
    lineOrder.indexOf(a.lineKey) - lineOrder.indexOf(b.lineKey);

  return { own: own.sort(order), peers: peers.sort(order) };
}
