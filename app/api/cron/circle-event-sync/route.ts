import { NextRequest, NextResponse } from "next/server";
import { runFullCircleEventSync } from "@/lib/circle/event-sync";
import { sendHotProductMail } from "@/lib/hot-products/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const CRON_SECRET = process.env.CRON_SECRET;

/**
 * Hourly cron: bidirectional Circle ↔ website event sync.
 *
 * 1. Pull new/updated Circle events → insert or update as website events
 * 2. Reconcile Circle RSVPs → create event_registrations for matched users
 *
 * 3. Email the Hot Products Showcase calendar file and reminders to members
 *    who RSVPd.
 *
 * Website → Circle push is handled inline at publish time (approveEvent action).
 * This cron handles the inbound direction + RSVP catch-up.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (!CRON_SECRET || authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runFullCircleEventSync();
    console.log("[cron/circle-event-sync]", result);

    // Rides this run because it follows the RSVPs this run just brought in. Its
    // own failure must not report the sync as failed.
    let hotProducts: Awaited<ReturnType<typeof sendHotProductMail>> | { error: string };
    try {
      hotProducts = await sendHotProductMail();
    } catch (err) {
      console.error("[cron/circle-event-sync] hot product mail failed:", err);
      hotProducts = { error: err instanceof Error ? err.message : "Unknown error" };
    }

    return NextResponse.json({ ok: true, ...result, hotProducts });
  } catch (error) {
    console.error("[cron/circle-event-sync] Unhandled error:", error);
    return NextResponse.json(
      {
        error: "Internal server error",
        message: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
