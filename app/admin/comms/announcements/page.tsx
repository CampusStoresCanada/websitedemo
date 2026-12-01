import AdminPageHeader from "@/components/admin/AdminPageHeader";
import AnnouncementReview from "@/components/admin/AnnouncementReview";
import { listAnnouncements } from "@/lib/actions/ghost-announcements";

export const metadata = { title: "Welcome Posts | Admin" };
export const dynamic = "force-dynamic";

export default async function AnnouncementsAdminPage() {
  const announcements = await listAnnouncements();

  return (
    <main>
      <AdminPageHeader
        title="Welcome Posts"
        description="A welcome is drafted when a partner joins, or a member store joins or comes back, and pays. Partners are introduced by Helpful Ghost; member stores are welcomed by Stephen Thomas. Nothing is posted until it is approved, and approving several at once still releases one of each kind per business day."
      />
      <AnnouncementReview initial={announcements} />
    </main>
  );
}
