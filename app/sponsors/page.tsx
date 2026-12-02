import type { Metadata } from "next";
import Link from "next/link";
import { getActiveSponsors } from "@/lib/actions/sponsorship";
import { sponsorsInSlot, type SponsorInSlot } from "@/lib/sponsorship/types";

export const revalidate = 60;

export const metadata: Metadata = {
  title: "Sponsors | Campus Stores Canada",
  description: "The organizations sponsoring Campus Stores Canada this year.",
};

/** The slot a "Listing on the Sponsors page" benefit provisions. */
const SLOT = "sponsors_page";

function websiteLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Website";
  }
}

function SponsorCard({ sponsor, showTier }: { sponsor: SponsorInSlot; showTier: boolean }) {
  const color = sponsor.tier.color ?? "#888888";
  return (
    <li className="flex flex-col rounded-2xl border border-[#E5E5E5] bg-white overflow-hidden">
      <div className="h-1" style={{ backgroundColor: color }} />
      <Link
        href={`/org/${sponsor.organizationSlug}`}
        className="flex h-36 items-center justify-center px-8 transition-opacity hover:opacity-80"
      >
        {sponsor.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={sponsor.logoUrl}
            alt={sponsor.organizationName}
            className="max-h-20 w-auto max-w-full object-contain"
          />
        ) : (
          <span className="text-center text-2xl font-bold tracking-tight text-[#1A1A1A]">
            {sponsor.organizationName}
          </span>
        )}
      </Link>
      <div className="flex flex-1 flex-col gap-2 border-t border-[#F0F0F0] px-6 py-4">
        <div className="flex items-center justify-between gap-3">
          {/* With no logo the name already fills the box above. */}
          {sponsor.logoUrl ? (
            <Link
              href={`/org/${sponsor.organizationSlug}`}
              className="font-semibold text-[#1A1A1A] hover:text-[#EE2A2E] transition-colors"
            >
              {sponsor.organizationName}
            </Link>
          ) : (
            <span />
          )}
          {showTier && (
            <span
              className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium"
              style={{ color, backgroundColor: `${color}18` }}
            >
              {sponsor.tier.name}
            </span>
          )}
        </div>
        {sponsor.linkUrl && (
          <a
            href={sponsor.linkUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-[#6B6B6B] hover:text-[#1A1A1A] transition-colors"
          >
            {websiteLabel(sponsor.linkUrl)} ↗
          </a>
        )}
      </div>
    </li>
  );
}

export default async function SponsorsPage() {
  const result = await getActiveSponsors();
  const sponsors = sponsorsInSlot(result.success ? result.data : [], SLOT);
  // A tier chip only says something when the page holds more than one tier.
  const showTier = new Set(sponsors.map((s) => s.tier.slug)).size > 1;

  return (
    <div>
      <section className="py-20 md:py-24 bg-[#FAFAFA]">
        <div className="max-w-6xl mx-auto px-6">
          <h1 className="text-4xl md:text-6xl font-bold text-[#1A1A1A] tracking-tight">
            Our sponsors
          </h1>
          <p className="mt-6 max-w-2xl text-xl text-[#6B6B6B] leading-relaxed">
            These organizations sponsor Campus Stores Canada. Their support helps bring campus
            stores from across the country together. Thank you.
          </p>
        </div>
      </section>

      <section className="max-w-6xl mx-auto px-6 py-16">
        {sponsors.length > 0 ? (
          <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {sponsors.map((sponsor) => (
              <SponsorCard key={sponsor.agreementId} sponsor={sponsor} showTier={showTier} />
            ))}
          </ul>
        ) : (
          <p className="text-center text-[#6B6B6B]">No sponsors are listed right now.</p>
        )}
      </section>

      <section className="border-t border-[#F0F0F0] py-16">
        <div className="max-w-6xl mx-auto px-6 flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-2xl font-bold text-[#1A1A1A]">Interested in sponsoring?</h2>
            <p className="mt-2 text-[#6B6B6B]">
              See the sponsorship options and how they reach campus stores across Canada.
            </p>
          </div>
          <Link
            href="/partnership"
            className="h-12 px-7 shrink-0 bg-[#EE2A2E] hover:bg-[#D92327] text-white font-medium rounded-full transition-all inline-flex items-center justify-center"
          >
            Become a sponsor
          </Link>
        </div>
      </section>
    </div>
  );
}
