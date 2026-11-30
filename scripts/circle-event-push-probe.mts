/**
 * Does a website event actually reach Circle?
 *
 *   npx tsx scripts/circle-event-push-probe.mts                 # dry run
 *   npx tsx scripts/circle-event-push-probe.mts --run           # create + delete
 *   npx tsx scripts/circle-event-push-probe.mts --run --cover /path/to.png
 *   npx tsx scripts/circle-event-push-probe.mts --run --keep    # leave it there
 *
 * ⛔ WHY THIS EXISTS. The push had been broken since March and nothing said
 * so: it is called fire-and-forget with a `.catch(console.error)`, so a 422
 * went to a server log while the admin screen said "published". Measured
 * 2026-11-30 — of 65 events, the 51 carrying a Circle id ALL had
 * `circle_origin: true`. Every one had been pulled FROM Circle; not one had
 * ever been pushed to it.
 *
 * Unit tests pin the shape I BELIEVE Circle wants. Only Circle can say whether
 * I am right, so this makes the real call.
 *
 * ⚠️ `--run` writes to the live community. It creates ONE scratch event in the
 * events space, titled so no member would mistake it for real, and deletes it
 * again before exiting — including when a later step throws. It never touches
 * an existing event.
 */
import { readFileSync } from "node:fs";

try {
  for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {
  /* env may already be set */
}

const argv = process.argv.slice(2);
const has = (n: string) => argv.includes(`--${n}`);
const flag = (n: string): string | null => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
};

const live = has("run");
const keep = has("keep");
const coverPath = flag("cover");

const { getCircleClient } = await import("../lib/circle/client");
const { buildCirclePayload, eventHostName } = await import("../lib/circle/event-sync");

const spaceId = parseInt(process.env.CIRCLE_EVENTS_SPACE_ID ?? "", 10);
const circle = getCircleClient();

console.log("events space:", Number.isNaN(spaceId) ? "NOT CONFIGURED" : spaceId);
console.log("circle client:", circle ? "configured" : "NOT CONFIGURED");
if (!circle || Number.isNaN(spaceId)) process.exit(1);

const asOf = new Date().toISOString().slice(0, 10);
const host = await eventHostName(asOf);
console.log("host, from whoever holds executive_director:", host ?? "(none — field omitted)");

// A scratch event, an hour long, a week out. Never a real one.
const startsAt = new Date(Date.now() + 7 * 864e5).toISOString().replace("T", " ").slice(0, 19);
const endsAt = new Date(Date.now() + 7 * 864e5 + 36e5).toISOString().replace("T", " ").slice(0, 19);

let coverImage: string | null = null;
if (coverPath && live) {
  const bytes = new Uint8Array(readFileSync(coverPath));
  const ext = coverPath.split(".").pop()?.toLowerCase();
  const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
  coverImage = await circle.uploadImage(bytes, `probe-cover.${ext ?? "png"}`, type);
  console.log("cover uploaded, signed id:", coverImage.slice(0, 24) + "…");
}

const payload = buildCirclePayload(
  {
    title: "ZZ SCRATCH — delete me (push probe)",
    description: "Created by scripts/circle-event-push-probe.mts. Deleted automatically.",
    starts_at: startsAt,
    ends_at: endsAt,
    location: null,
    is_virtual: true,
    virtual_link: "https://meet.google.com/zzz-zzzz-zzz",
  },
  spaceId,
  { host, coverImage }
);

// ⛔ A DRAFT, unlike the real push. A draft is invisible to members and sends
// nothing, so a scratch event cannot appear in the community's events list or
// put "ZZ SCRATCH" in anybody's inbox. The one field that differs from the
// real payload is this enum; everything whose shape was wrong is unchanged.
payload.status = "draft";

console.log("\npayload:\n" + JSON.stringify(payload, null, 2));

if (!live) {
  console.log("\nDry run. Pass --run to send it to Circle for real.");
  process.exit(0);
}

let created: { id: number; url?: string } | null = null;
try {
  created = await circle.createEvent(payload);
  console.log("\n✅ Circle ACCEPTED it. id:", created.id, created.url ?? "");

  const readBack = await circle.getEvent(created.id);
  console.log("   name:          ", readBack.name);
  console.log("   status:        ", (readBack as unknown as { status?: string }).status);
  console.log("   starts_at:     ", readBack.starts_at);
  console.log("   ends_at:       ", readBack.ends_at);
  console.log("   location_type: ", readBack.location_type);
  console.log("   virtual url:   ", readBack.virtual_location_url);
  console.log("   host:          ", readBack.host ?? "(none)");
  console.log("   cover_image_url:", readBack.cover_image_url ?? "(none)");
} catch (err) {
  console.error("\n❌ Circle REFUSED it:", err);
} finally {
  if (created && !keep) {
    await circle.destroyEvent(created.id, spaceId).then(
      () => console.log("\nscratch event deleted."),
      (e) => console.error("\n⚠️  COULD NOT DELETE scratch event", created?.id, e)
    );
  } else if (created) {
    console.log("\n--keep: scratch event", created.id, "left in place. Delete it yourself.");
  }
}
