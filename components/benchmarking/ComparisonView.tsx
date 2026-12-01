import Link from "next/link";
import { formatMetric, type ComparisonCut } from "@/lib/benchmarking/comparison";
import { attributionNotice } from "@/lib/benchmarking/canary";
import { METRIC_OF_LINE, type StatedFigure } from "@/lib/benchmarking/stated-figures";

/**
 * How a store reads against its peers.
 *
 * Two rules in the presentation, both of which follow from the suppression
 * rules rather than decorating them:
 *
 *   A withheld cut says why. A blank panel reads as a broken report and teaches
 *   people the tool does not work; the reason teaches them it is careful.
 *
 *   There is no league table. Standing is above / at / below the median, never
 *   a rank, because a rank is a name in disguise — "you are 4th of 7" plus two
 *   named peers is arithmetic on the other five.
 */

function Standing({ standing }: { standing: "above" | "below" | "at" | null }) {
  if (!standing) return null;
  const copy =
    standing === "above"
      ? "above the middle"
      : standing === "below"
        ? "below the middle"
        : "at the middle";
  return <span className="text-xs text-gray-500">{copy}</span>;
}

const money = (n: number | null) =>
  n === null
    ? "—"
    : n.toLocaleString("en-CA", { style: "currency", currency: "CAD", maximumFractionDigits: 0 });

/** Points a figure at the row below where the store gave a different one. */
function StatedMark({ whose }: { whose: string }) {
  return (
    <a
      href="#stated-figures"
      aria-label={`${whose} gave a different figure. See below.`}
      className="ml-0.5 text-[#163D6D] no-underline"
    >
      *
    </a>
  );
}

function StatedFigures({ own, peers }: { own: StatedFigure[]; peers: StatedFigure[] }) {
  if (own.length === 0 && peers.length === 0) return null;
  const rows = [...own.map((f) => ({ f, isOwn: true })), ...peers.map((f) => ({ f, isOwn: false }))];

  return (
    <section
      id="stated-figures"
      className="mt-8 scroll-mt-24 rounded-xl border border-gray-200 bg-white p-5"
    >
      <h2 className="text-base font-semibold text-gray-900">Where a store gave a different figure</h2>
      <p className="mt-1 max-w-2xl text-sm text-gray-600">
        These stores told us a figure we calculated is not the one in their books. Both are
        here, with the reason in the store&rsquo;s own words. The comparisons above use ours,
        because it is worked out the same way for every store.
      </p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs uppercase text-gray-500">
              <th className="pb-2 pr-4 font-medium">Store</th>
              <th className="pb-2 pr-4 font-medium">Figure</th>
              <th className="pb-2 pr-4 text-right font-medium">Ours</th>
              <th className="pb-2 pr-4 text-right font-medium">Theirs</th>
              <th className="pb-2 font-medium">Why</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ f, isOwn }) => (
              <tr key={f.id} className="border-b border-gray-100 align-top last:border-b-0">
                <td className="py-2 pr-4 text-gray-900">{isOwn ? "You" : f.organizationName}</td>
                <td className="py-2 pr-4 text-gray-700">{f.label}</td>
                <td className="py-2 pr-4 text-right tabular-nums text-gray-700">{money(f.ours)}</td>
                <td className="py-2 pr-4 text-right tabular-nums text-gray-900">{money(f.stated)}</td>
                <td className="min-w-[16rem] py-2 text-gray-700">
                  <span className="whitespace-pre-line">{f.note}</span>
                  {f.overrideReason && (
                    <span className="mt-1 block text-xs text-gray-500">
                      Published without the store&rsquo;s answer: {f.overrideReason}
                    </span>
                  )}
                  {!f.published && (
                    <span className="mt-1 block text-xs text-gray-500">
                      Not published. Other stores can&rsquo;t see this.
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function ComparisonView({
  organizationName,
  fiscalYear,
  cuts,
  youFiled,
  withheldReason,
  statedFigures = { own: [], peers: [] },
}: {
  organizationName: string;
  fiscalYear: number | null;
  cuts: ComparisonCut[];
  youFiled: boolean;
  /** Set when the viewer gets no results at all — see resultsTierFor(). */
  withheldReason?: string | null;
  /** Where a store's own figure differs from ours — see buildStatedFigures(). */
  statedFigures?: { own: StatedFigure[]; peers: StatedFigure[] };
}) {
  const ownStated = new Set(statedFigures.own.map((f) => METRIC_OF_LINE[f.lineKey]));
  const peerStated = new Set(
    statedFigures.peers.map((f) => `${f.organizationId}|${METRIC_OF_LINE[f.lineKey]}`),
  );

  if (!fiscalYear) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-12">
        <h1 className="text-2xl font-bold text-gray-900">How you compare</h1>
        <p className="mt-2 text-gray-600">
          Nobody has filed a survey yet, so there is nothing to compare against.
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <h1 className="text-2xl font-bold text-gray-900">How you compare</h1>
      <p className="mt-1 text-sm text-gray-600">
        {organizationName} · FY{fiscalYear}
      </p>

      {/*
        Nothing, not a thinner version of the page. The old copy here said "You
        can still see how the group looks" and then rendered every cut, which
        handed the group's medians to a store contributing none of its own.
      */}
      {withheldReason && (
        <p className="mt-4 rounded-lg bg-amber-50 p-4 text-sm text-amber-900">
          You did not file in FY{fiscalYear}, so there are no comparisons to show.{" "}
          {withheldReason}{" "}
          <Link href="/benchmarking" className="font-medium underline">
            Take part this year
          </Link>
          .
        </p>
      )}

      <p className="mt-4 max-w-2xl text-sm text-gray-600">
        Every figure here comes from stores that agreed to share it. Stores that asked not
        to be named still count toward the middle — they are in the numbers, just not in
        the list.
      </p>

      {/*
        Said plainly and up front, not in a footer. This is the half of the attribution-mark rule that
        actually prevents leaks: a member deciding whether to forward this should
        know it is traceable BEFORE they do it, and should equally know their own
        numbers are untouched so they never wonder whether we altered their data.
      */}
      <p className="mt-3 max-w-2xl rounded-lg bg-gray-50 p-3 text-xs text-gray-700">
        {attributionNotice(organizationName)}
      </p>

      <div className="mt-8 space-y-8">
        {cuts.map((cut) => (
          <section key={cut.key} className="rounded-xl border border-gray-200 bg-white p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold text-gray-900">{cut.label}</h2>
              <span className="text-xs text-gray-500">
                {cut.bucket} · {cut.cutSize} store{cut.cutSize === 1 ? "" : "s"}
              </span>
            </div>

            {!cut.showAggregate ? (
              <p className="mt-3 rounded-lg bg-gray-50 p-4 text-sm text-gray-700">
                {cut.suppressionReason}
              </p>
            ) : (
              <>
                <table className="mt-4 w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 text-left text-xs uppercase text-gray-500">
                      <th className="pb-2 font-medium">Measure</th>
                      <th className="pb-2 text-right font-medium">You</th>
                      <th className="pb-2 text-right font-medium">Middle</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cut.metrics.map((m) => (
                      <tr key={m.key} className="border-b border-gray-100 last:border-b-0">
                        <td className="py-2 pr-3">
                          <span className="text-gray-900">{m.label}</span>
                          {m.hint && (
                            <span className="block text-xs text-gray-500">{m.hint}</span>
                          )}
                          {m.n < cut.cutSize && (
                            <span className="block text-xs text-gray-400">
                              {m.n} of {cut.cutSize} stores reported this
                            </span>
                          )}
                        </td>
                        <td className="py-2 text-right tabular-nums text-gray-900">
                          {formatMetric(m.yours, m.format)}
                          {ownStated.has(m.key) && <StatedMark whose="You" />}
                          <span className="block">
                            <Standing standing={m.standing} />
                          </span>
                        </td>
                        <td className="py-2 text-right tabular-nums text-gray-600">
                          {formatMetric(m.median, m.format)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {cut.suppressionReason && (
                  <p className="mt-3 rounded-lg bg-gray-50 p-3 text-xs text-gray-700">
                    {cut.suppressionReason}
                  </p>
                )}

                {cut.withheldForReciprocity > 0 && (
                  <p className="mt-3 rounded-lg bg-gray-50 p-3 text-xs text-gray-700">
                    {cut.withheldForReciprocity} store
                    {cut.withheldForReciprocity === 1 ? "" : "s"} in this group agreed to be
                    named. You are not seeing them because your own store is set to
                    aggregate-only — named detail works both ways. You can change that on
                    your submission at any time.
                  </p>
                )}

                {cut.named.length > 0 && (
                  <div className="mt-4">
                    <h3 className="text-xs font-medium uppercase text-gray-500">
                      Stores happy to be named
                    </h3>
                    <table className="mt-2 w-full text-sm">
                      <thead>
                        <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                          <th className="pb-1 font-medium">Store</th>
                          {cut.metrics.map((m) => (
                            <th key={m.key} className="pb-1 text-right font-medium">
                              {m.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {cut.named.map((p) => (
                          <tr
                            key={p.organizationId}
                            className="border-b border-gray-100 last:border-b-0"
                          >
                            <td className="py-1.5 pr-3 text-gray-900">
                              {p.organizationName}
                            </td>
                            {cut.metrics.map((m) => (
                              <td
                                key={m.key}
                                className="py-1.5 text-right tabular-nums text-gray-700"
                              >
                                {formatMetric(p.values[m.key] ?? null, m.format)}
                                {peerStated.has(`${p.organizationId}|${m.key}`) && (
                                  <StatedMark whose={p.organizationName} />
                                )}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        ))}
      </div>

      <StatedFigures own={statedFigures.own} peers={statedFigures.peers} />
    </div>
  );
}
