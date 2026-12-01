/**
 * GET /api/cron/ghost-announcements
 *
 * Every 15 minutes (vercel.json). Two halves:
 *
 *   1. DRAFT — scan for partners who have newly gone active, and member stores
 *      that have joined or come back, and write an announcement for each.
 *      Drafts only; nobody sees them until a human approves them in
 *      /admin/comms/announcements.
 *
 *   2. RELEASE — publish at most ONE approved announcement. That cap is the
 *      spacing rule: one item per tick means two posts can never land together,
 *      and the per-day caps in the posting policy keep the real rate to one
 *      partner post and one member post per business day. Partners go first;
 *      a member welcome is only tried on a tick that released no partner.
 *
 * Drafting is unconditional — it costs nothing and keeps the review queue
 * current even on a weekend. Only the release half is gated by the policy.
 */

import { NextRequest, NextResponse } from "next/server";
import { draftPendingAnnouncementsCore } from "@/lib/ghosts/draft";
import { publishNextAnnouncement } from "@/lib/ghosts/publish";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const secret = req.headers.get("authorization")?.replace("Bearer ", "");
  if (secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const drafting = await draftPendingAnnouncementsCore();
  const partner = await publishNextAnnouncement("new_partner");
  const release = partner.published ? partner : await publishNextAnnouncement("new_member");

  return NextResponse.json({
    ok: true,
    drafted: drafting.drafted,
    skipped: drafting.skipped,
    published: release.published ? 1 : 0,
    detail: release.published
      ? { organization: release.organizationName, url: release.url }
      : {
          heldBecause: {
            partners: partner.published ? null : partner.reason,
            members: release.reason,
          },
        },
  });
}
