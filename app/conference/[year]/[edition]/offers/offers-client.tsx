"use client";

import { useEffect } from "react";
import Link from "next/link";
import { formatCents } from "@/lib/utils";
import type { ConferenceOffer, ConferenceFloorPlan } from "@/lib/actions/conference-entities";
import FloorPlanViewer from "../floor-plan/floor-plan-viewer";
import OfferCard from "@/components/conference/OfferCard";
import DayPassOfferCard from "@/components/conference/DayPassOfferCard";

export default function OffersClient({
  conferenceId,
  conferenceYear,
  conferenceEdition,
  organizationId,
  organizationName,
  initialOffers,
  floorPlan = null,
  myCartOfferIds = new Set(),
  sponsorshipAnchorId,
  highlightOfferId = null,
}: {
  conferenceId: string;
  conferenceYear: string;
  conferenceEdition: string;
  organizationId: string;
  organizationName: string;
  initialOffers: ConferenceOffer[];
  floorPlan?: ConferenceFloorPlan | null;
  myCartOfferIds?: Set<string>;
  /** If set, the inline floor plan's legend links down to the tier comparison section with this id. */
  sponsorshipAnchorId?: string;
  /**
   * One offer this visit is ABOUT, from `?offer=<entityId>` — set when a reader
   * followed a link that promised them a specific product (an emailed
   * Conference in a Box CTA, say) rather than browsing the catalogue.
   *
   * Only rings and scrolls to it. Deliberately does NOT filter the page down to
   * that offer: the reader may well want a registration too, and a catalogue
   * silently reduced to one card is harder to recover from than one that is
   * merely long. Each card also carries `id="offer-<entityId>"`, so a plain
   * `#offer-<entityId>` fragment reaches it with no JS at all.
   */
  highlightOfferId?: string | null;
}) {
  // Before the early return below — a hook after a conditional return breaks
  // the rules of hooks the first time this page has no offers.
  useEffect(() => {
    if (!highlightOfferId) return;
    document.getElementById(`offer-${highlightOfferId}`)?.scrollIntoView({ block: "center" });
  }, [highlightOfferId]);

  // Even with nothing currently purchasable, the floor plan itself is still
  // worth showing (dimmed, unclickable booths) — sales opening later doesn't
  // mean there's nothing to look at yet.
  if (initialOffers.length === 0 && !floorPlan?.floorPlanUrl) {
    return (
      <div className="rounded-lg border border-gray-200 p-8 text-center">
        <h2 className="text-lg font-semibold text-gray-900">Nothing on sale yet</h2>
        <p className="mt-2 text-sm text-gray-600">
          This conference has no offers available to {organizationName} right now.
        </p>
      </div>
    );
  }

  // Booths are spatial — selected on the floor plan.
  // Partners / admins see the map inline; everyone else gets a summary card with a link.
  const booths = initialOffers.filter((o) => o.kind === "booth");
  // The catalog models Tue/Wed/Thu Day Pass as separate entities (each needs
  // its own day's includes) — collapsed here into one "pick your day" card
  // rather than several near-identical offer cards. A non-member buyer's
  // eligible set is a subset of these same entities (e.g. "Thursday Day Pass
  // (Non-Member)" — a distinct entity from the member one because it can't
  // carry a Membership Renewal requirement) — matched by substring, not an
  // exact end-of-string suffix, so that variant still buckets in here too.
  // Only what this buyer can actually buy.
  //
  // listConferenceOffers already drops anything whose `requires_ownership_of`
  // is unmet, so a partner with no booth never sees the staff registrations or
  // the two socials (both require a booth or a registration). What it does NOT
  // drop is tier refusals: a partner arriving to buy Conference in a Box still
  // got Full Conference Registration and all three Day Passes, each stamped
  // "Only member can buy this." Those were never on offer to a partner at all,
  // so they are not a catalogue, they are four apologies stacked on top of the
  // one product the visit is about.
  //
  // The exception is the offer this visit NAMES (`?offer=`): a reader sent by
  // an email promising one specific product must find it, and "here it is, and
  // here is why you can't buy it yet" beats a page it is missing from.
  // Booths keep their own path below — one summary card that states the reason
  // once, rather than a refusal per booth.
  const sellable = initialOffers.filter((o) => o.eligible || o.id === highlightOfferId);

  const dayPasses = sellable.filter((o) => o.kind === "registration" && /Day Pass/i.test(o.name));
  const dayPassIds = new Set(dayPasses.map((o) => o.id));
  const otherOffers = sellable.filter((o) => o.kind !== "booth" && !dayPassIds.has(o.id));
  // "Add-on" is a claim about a product, not about its kind.
  //
  // Splitting on `kind !== "registration"` filed Conference in a Box under
  // "Extra tickets" — a $750 product that needs no booth, no registration and
  // no other purchase, sitting beneath a heading that calls it a spare, under
  // two $99 socials. It is not an extra. It is bought as part of a Connected
  // booth OR entirely on its own, and the catalog already says which: a
  // standalone offer has no `requires_ownership_of` at all.
  //
  // So standalone things are primary purchases and sit with the registrations
  // at full weight. Only what genuinely hangs off something you already hold —
  // a second Meet & Greet ticket for a colleague — is an extra.
  const nonRegistration = otherOffers.filter((o) => o.kind !== "registration");
  const primaryOffers = [...otherOffers.filter((o) => o.kind === "registration"), ...nonRegistration.filter((o) => o.standalone)];
  const addOnOffers = nonRegistration.filter((o) => !o.standalone);
  const boothsEligible = booths.some((b) => b.eligible);
  const boothIneligibleReason = booths.find((b) => !b.eligible)?.ineligibleReason ?? null;
  const boothPrices = booths.map((b) => b.unitPriceCents);
  const minBoothPrice = boothPrices.length ? Math.min(...boothPrices) : null;
  const maxBoothPrice = boothPrices.length ? Math.max(...boothPrices) : null;

  const showInlineMap = Boolean(floorPlan?.floorPlanUrl);
  // The map itself is sourced from floorPlan.booths (every booth entity,
  // regardless of is_for_sale) — not the `booths` list above, which comes
  // from listConferenceOffers and only ever includes currently-for-sale
  // entities. Booth sales open on their own schedule (see sales_window), so
  // the map needs to render, dimmed and unclickable, before that window
  // opens rather than disappearing entirely.
  const floorPlanBooths = floorPlan?.booths ?? [];
  const boothsAvailable = floorPlanBooths.filter((b) => b.status === "available").length;

  return (
    <section className="space-y-4">
      {showInlineMap ? (
        floorPlanBooths.length > 0 ? (
          // Inline floor plan for partners / admins.
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-gray-900">Choose a Booth</h2>
                <p className="text-sm text-gray-500">
                  {boothsAvailable > 0
                    ? `${boothsAvailable} of ${floorPlanBooths.length} available · ${
                        minBoothPrice != null && maxBoothPrice != null
                          ? minBoothPrice === maxBoothPrice
                            ? formatCents(minBoothPrice)
                            : `from ${formatCents(minBoothPrice)}`
                          : ""
                      }`
                    : "Booth sales haven't opened yet — take a look around"}
                </p>
              </div>
              <Link
                href={`/conference/${conferenceYear}/${conferenceEdition}/floor-plan?org=${organizationId}`}
                className="text-xs text-gray-500 hover:text-gray-700 hover:underline"
              >
                Full screen →
              </Link>
            </div>
            <FloorPlanViewer
              conferenceId={conferenceId}
              conferenceYear={conferenceYear}
              conferenceEdition={conferenceEdition}
              organizationId={organizationId}
              floorPlanUrl={floorPlan!.floorPlanUrl!}
              surfaces={floorPlan!.surfaces}
              booths={floorPlanBooths}
              myCartOfferIds={myCartOfferIds}
              sponsorshipAnchorId={sponsorshipAnchorId}
            />
          </div>
        ) : null
      ) : booths.length > 0 ? (
        // Summary card + link for everyone else.
        <div className="rounded-xl border border-gray-200 bg-white p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Booth</div>
              <h3 className="text-base font-semibold text-gray-900">Exhibit at a Booth</h3>
              <p className="mt-1 text-sm text-gray-600">
                {!boothsEligible
                  ? (boothIneligibleReason ?? "Not eligible to purchase a booth.")
                  : boothsAvailable > 0
                    ? `${boothsAvailable} of ${booths.length} booths available`
                    : "All booths are currently sold or reserved"}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <div className="text-lg font-semibold text-gray-900">
                {minBoothPrice != null && maxBoothPrice != null
                  ? minBoothPrice === maxBoothPrice
                    ? formatCents(minBoothPrice)
                    : `From ${formatCents(minBoothPrice)}`
                  : null}
              </div>
            </div>
          </div>
          {boothsEligible ? (
            <div className="mt-4">
              <Link
                href={`/conference/${conferenceYear}/${conferenceEdition}/floor-plan?org=${organizationId}`}
                className="block w-full rounded-md bg-[#EE2A2E] px-4 py-2 text-center text-sm font-medium text-white hover:bg-[#b50001]"
              >
                View the floor plan to choose your spot →
              </Link>
            </div>
          ) : null}
        </div>
      ) : null}

      {primaryOffers.length > 0 || dayPasses.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {dayPasses.length > 0 ? (
            <DayPassOfferCard offers={dayPasses} conferenceId={conferenceId} organizationId={organizationId} />
          ) : null}
          {primaryOffers.map((offer) => (
            <OfferCard key={offer.id} offer={offer} conferenceId={conferenceId} organizationId={organizationId} highlighted={offer.id === highlightOfferId} />
          ))}
        </div>
      ) : null}

      {addOnOffers.length > 0 ? (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Extra tickets</h3>
          <div className="mt-2 space-y-2">
            {addOnOffers.map((offer) => (
              <OfferCard key={offer.id} offer={offer} conferenceId={conferenceId} organizationId={organizationId} compact highlighted={offer.id === highlightOfferId} />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
