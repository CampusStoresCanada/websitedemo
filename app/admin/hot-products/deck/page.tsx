import { requireAdmin } from "@/lib/auth/guards";
import DeckPlayer from "@/components/hot-products/DeckPlayer";
import HotProductSlide, { HotProductCover } from "@/components/hot-products/HotProductSlide";
import { loadCurrentShowcase, loadExhibitors, loadHotProducts } from "@/lib/hot-products/data";
import { runningOrder, showcaseDay, showcaseTime } from "@/lib/hot-products/rules";

export const dynamic = "force-dynamic";
export const metadata = { title: "Hot Products deck" };

export default async function HotProductsDeckPage({ searchParams }: { searchParams: Promise<{ test?: string }> }) {
  const auth = await requireAdmin();
  if (!auth.ok) return <div className="p-8 text-gray-500">Access denied.</div>;
  const showcase = await loadCurrentShowcase();
  if (!showcase) return <div className="p-8 text-gray-500">No showcase has been set up.</div>;

  const [entries, exhibitors] = await Promise.all([
    loadHotProducts(showcase.id, { includeTest: (await searchParams).test === "1" }),
    loadExhibitors(showcase.conferenceId),
  ]);
  const vendors = new Map(exhibitors.map((e) => [e.organizationId, e]));

  return (
    <DeckPlayer>
      <HotProductCover name={showcase.name} when={`${showcaseDay(showcase.startsAt)}, ${showcaseTime(showcase.startsAt)}`} />
      {runningOrder(entries, showcase.slotsCloseAt).map(({ entry }) => {
        const vendor = entry.vendorOrganizationId ? vendors.get(entry.vendorOrganizationId) : null;
        return (
          <HotProductSlide
            key={entry.id}
            product={{
              schoolName: entry.schoolName,
              schoolLogoUrl: entry.schoolLogoUrl,
              schoolHeroUrl: entry.schoolHeroUrl,
              schoolColor: entry.schoolColor,
              presenterName: entry.presenterName,
              productName: entry.productName,
              photoUrl: entry.photoUrl,
              vendor: vendor?.name ?? entry.vendorName,
              booths: vendor?.booths ?? [],
              priceCents: entry.priceCents,
              marginPercent: entry.marginPercent,
              whyHot: entry.whyHot,
            }}
          />
        );
      })}
    </DeckPlayer>
  );
}
