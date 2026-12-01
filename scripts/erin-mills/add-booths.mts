#!/usr/bin/env npx tsx
/**
 * Add the four Erin Mills booths (E01 to E04) to CSC 2027, waiting on the
 * Connected sell-out: not for sale, no sales window, and an "opens after" link
 * to the Connected type, which lib/conference/sales-open.ts opens.
 *
 * Run only once the code that understands "opens after" is live. Before that
 * the public pages would count these four as available and draw them on the
 * trade show hall.
 *
 * Dry run by default. --apply writes. Refuses if any of it already exists.
 *
 * Written so a failure part way leaves nothing to undo in a hurry: booths go in
 * with no price and no place, get the link that hides them, and only then get a
 * price and a spot on the map.
 */
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

for (const line of readFileSync(new URL("../../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const APPLY = process.argv.includes("--apply");
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

const CONFERENCE = "7e650b08-51d1-4573-a332-7d6b6fbc50bd";
const STANDARD_TYPE = "f8e8fcb5-6336-4d12-a32c-62a7a9475aeb"; // booth 1
const CONNECTED_TYPE = "1fd9f53c-8471-4a50-8018-76cc0944fc77"; // booth 600
const ERIN_MILLS_VENUE = "c01e53b3-736e-4a89-b061-4ea235c1c65c";
const STEVE = "fc700ce4-03a3-46d6-8d84-dc72ee6e0663";
const NAMES = ["E01", "E02", "E03", "E04"];
const PRICE_CENTS = 400000;
const SURFACE = "Erin Mills Room";
const NOTE =
  "Added by Stephen in Claude Code (Steve in chat 2026-12-01): four Erin Mills booths from Stronco's Nov 30 plan, hidden until every Connected booth is sold.";

function die(msg: string): never {
  console.error(`STOPPED: ${msg}`);
  process.exit(1);
}
function must<T>(r: { data: T; error: { message: string } | null }, what: string): NonNullable<T> {
  if (r.error || r.data == null) die(`${what}: ${r.error?.message ?? "nothing came back"}`);
  return r.data as NonNullable<T>;
}

// Everything this leans on is what we think it is.
const fixed = must(
  await db
    .from("conference_entities")
    .select("id, conference_id, kind, name, price_cents, qbo_item_id, attributes")
    .in("id", [STANDARD_TYPE, CONNECTED_TYPE, ERIN_MILLS_VENUE]),
  "reading types"
);
const want: Record<string, [string, string]> = {
  [STANDARD_TYPE]: ["booth", "1"],
  [CONNECTED_TYPE]: ["booth", "600"],
  [ERIN_MILLS_VENUE]: ["venue", "Erin Mills Room"],
};
for (const [id, [kind, name]] of Object.entries(want)) {
  const e = fixed.find((f) => f.id === id);
  if (!e || e.kind !== kind || e.name !== name || e.conference_id !== CONFERENCE) {
    die(`${id} is not ${kind} "${name}" of this conference`);
  }
}
const standard = fixed.find((f) => f.id === STANDARD_TYPE)!;
if (standard.price_cents !== PRICE_CENTS) die(`booth 1 is ${standard.price_cents}, not ${PRICE_CENTS}`);
const pitch = (standard.attributes as Record<string, unknown>).pitch;

const clash = must(
  await db
    .from("conference_entities")
    .select("kind, name")
    .eq("conference_id", CONFERENCE)
    .in("name", [...NAMES, SURFACE])
    .in("kind", ["booth", "floorplan"]),
  "checking for existing"
);
if (clash.length) die(`already there: ${clash.map((c) => `${c.kind} ${c.name}`).join(", ")}`);

// How close the sell-out is.
const instances = must(
  await db.from("conference_entity_refs").select("from_entity_id").eq("role", "instance_of").eq("to_entity_id", CONNECTED_TYPE),
  "reading Connected booths"
).map((r) => r.from_entity_id);
const connected = [CONNECTED_TYPE, ...instances];
const held = new Set(
  must(await db.from("entity_balances").select("entity_id").in("entity_id", connected), "reading holdings").map((r) => r.entity_id)
);
const left = must(
  await db.from("conference_entities").select("name").in("id", connected.filter((id) => !held.has(id))),
  "reading what is left"
);

const svg = readFileSync(new URL("./erin-mills-room.svg", import.meta.url));
// 18 px to the foot on a 1920 x 1080 sheet: 8' deep off the back wall, 10' along it.
const placeFor = (i: number) => ({
  x: +(766 / 1920).toFixed(5),
  y: +((235 + i * 180) / 1080).toFixed(5),
  w: +(144 / 1920).toFixed(5),
  h: +(180 / 1080).toFixed(5),
  rotation: 0,
});

console.log(`${APPLY ? "APPLYING" : "DRY RUN"}: CSC 2027 Erin Mills booths\n`);
console.log(`Connected: ${connected.length} booths, ${held.size} sold, ${left.length} left (${left.map((l) => l.name).sort().join(", ")})`);
console.log(left.length === 0 ? "  WARNING: already sold out, so these would go on sale within a minute\n" : "  so these stay hidden\n");
console.log(`map:   "${SURFACE}", level 1, picture ${svg.length} bytes`);
NAMES.forEach((name, i) => console.log(`booth: ${name}  $${PRICE_CENTS / 100}  for sale: no  window: none  ${JSON.stringify(placeFor(i))}`));
console.log(`each:  instance of booth 1 (QuickBooks item ${standard.qbo_item_id}), at ${SURFACE}, on the new map, opens after booth 600`);
console.log(`blurb: ${pitch}\n`);

const liveCommit = process.argv.find((a) => a.startsWith("--live-commit="))?.split("=")[1];
if (APPLY && !liveCommit) die("--apply needs --live-commit=<sha>, the deployed commit you checked contains this code");
if (!APPLY) {
  console.log("Nothing written.");
  process.exit(0);
}

const path = `floor-plans/${CONFERENCE}/erin-mills/erin_mills_room_${Date.now()}.svg`;
const up = await db.storage.from("event-content").upload(path, svg, { contentType: "image/svg+xml", upsert: false });
if (up.error) die(`upload: ${up.error.message}`);
const imageUrl = db.storage.from("event-content").getPublicUrl(path).data.publicUrl;

const rows = must(
  await db
    .from("conference_entities")
    .insert(
      NAMES.map((name) => ({
        conference_id: CONFERENCE,
        kind: "booth",
        name,
        is_for_sale: false,
        sales_window: null,
        price_cents: null,
        currency: "CAD",
        inventory: 1,
        tier_prices: {},
        attributes: { size: "8' x 10'", pitch },
      }))
    )
    .select("id, name"),
  "adding booths"
);

const link = async (role: string, to: string) => {
  const r = await db
    .from("conference_entity_refs")
    .insert(rows.map((b) => ({ conference_id: CONFERENCE, from_entity_id: b.id, to_entity_id: to, role })));
  if (r.error) die(`${role}: ${r.error.message}. Booths ${rows.map((b) => b.id).join(", ")} are in with no price and no place.`);
};
await link("opens_after", CONNECTED_TYPE);
await link("instance_of", STANDARD_TYPE);
await link("where", ERIN_MILLS_VENUE);

const surface = must(
  await db
    .from("conference_entities")
    .insert({ conference_id: CONFERENCE, kind: "floorplan", name: SURFACE, is_for_sale: false, attributes: { level: 1, image_url: imageUrl } })
    .select("id")
    .single(),
  "adding the map"
);
await link("placed_on", surface.id);

for (const [i, name] of NAMES.entries()) {
  const row = rows.find((b) => b.name === name)!;
  const r = await db
    .from("conference_entities")
    .update({ price_cents: PRICE_CENTS, attributes: { size: "8' x 10'", pitch, ...placeFor(i) } })
    .eq("id", row.id);
  if (r.error) die(`pricing ${name}: ${r.error.message}`);
}

const audit = await db.from("audit_log").insert([
  ...rows.map((b) => ({
    action: "conference_entity_created",
    entity_type: "conference_entity",
    entity_id: b.id,
    actor_id: STEVE,
    actor_type: "user",
    details: {
      conferenceId: CONFERENCE, kind: "booth", name: b.name, price_cents: PRICE_CENTS, is_for_sale: false,
      opens_after: CONNECTED_TYPE, note: NOTE, liveCommit, changed_by_email: "google@campusstores.ca",
    },
  })),
  {
    action: "conference_entity_created",
    entity_type: "conference_entity",
    entity_id: surface.id,
    actor_id: STEVE,
    actor_type: "user",
    details: { conferenceId: CONFERENCE, kind: "floorplan", name: SURFACE, image_url: imageUrl, note: NOTE, liveCommit, changed_by_email: "google@campusstores.ca" },
  },
]);
if (audit.error) die(`booths are in, audit failed: ${audit.error.message}`);

for (const b of rows) console.log(`added ${b.name} ${b.id}`);
console.log(`added map ${surface.id}`);
console.log('Now check the live page still says "of 60 available" and $4,000 "Sold out".');
