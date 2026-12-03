#!/usr/bin/env npx tsx
/**
 * Seat the exhibitor staff Steve approved on 2026-12-03.
 *
 * Source of the list: his approval page (artifact 3TUftBygePypvZDLdEDNb9,
 * `picks` docs with reviewed: true). Each person below is the contact he
 * approved, already chosen by id, so nothing here matches by email.
 *
 * Does what addConferenceAttendee + allocateSeat do for an org admin, without
 * a browser session:
 *   1. reuse or create the person's conference_people row for that org
 *   2. fill one OPEN exhibitor staff registration seat (never bumps a holder)
 *   3. set their kind/tier from the seat (deriveRegistrationTier)
 *   4. hand them what the registration includes (seatIncludedEvents)
 *
 * One deliberate difference from addConferenceAttendee: a contact already
 * linked to a login keeps THAT login (and its address), instead of being
 * re-resolved from the contact's email. Two approved people would otherwise go
 * wrong: Don Takemura's contact says hello@itoya.com (no login there, so the
 * portal would send an invite to the shared inbox), and Tom Woodland's says
 * lauryn@ (so the portal would leave him unlinked from his own tom@ login).
 *
 * Sends no email. Dry run by default; pass --apply to write. Anyone whose
 * contact already holds a staff seat at that org is skipped, so a rerun is safe.
 *
 * Applied 2026-12-03: 71 people across 35 exhibitors (68, then Sharper
 * Marketing's 3 once Steve approved it). Every exhibitor with staff seats now
 * has at least one person.
 *
 *   npx tsx --tsconfig tsconfig.scripts.json scripts/seat-exhibitor-staff-2026-12-03.mts [--apply]
 */
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { loadSeatHoldings, setSeatHolder } from "../lib/conference/seats";
import { deriveRegistrationTier } from "../lib/conference/registration-tier";
import { seatIncludedEvents } from "../lib/conference/included-seats";
import { findUserByEmail } from "../lib/supabase/user-lookup";

for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const CONFERENCE_ID = "7e650b08-51d1-4573-a332-7d6b6fbc50bd";
const STAFF_ENTITY_NAMES = ["Exhibitor Staff Registration", "Connected Exhibitor Staff Registration"];

// contact ids, grouped by exhibitor, as approved
const APPROVED: Record<string, string[]> = {
  "Agency 1008": ["624da919-fe06-4574-8f0d-2096d7977f62", "cd6bf147-d495-4a16-8dea-dcf4e49df3de"],
  "Ambassador Education Solutions": ["abc951ec-4a65-4589-9c52-301f2625fdd0"],
  "Barbarian Bruzer": ["61f7f38a-e279-405a-b357-612244bc182a", "9cc7c8e1-af21-47e0-8361-d58a941fb13d", "cfc894a3-af90-4312-907e-440ed02d8e5f", "9f1ec5b3-03ac-4cf7-baa0-c64089f55071"],
  "Boxercraft": ["ce7c9eac-8923-437a-893b-79a8d257cbd0", "b0f65354-959c-4c8b-a5f7-d316d0ecf776"],
  "Catalyst Group": ["ce042b08-f214-4663-a557-a44b0493d7ab", "ab57ee97-5c03-424e-91f3-32e7fc916b43"],
  "Cesium Telecom": ["17521872-5597-4e86-9bc0-a53f15ba7723", "ad14cd47-2231-422c-960c-cfcfcf705b9c"],
  "DGN Apparel - Layer": ["b5de6c96-b1ff-4d10-95ff-5212f54ff319"],
  "EZ Passport Studio": ["2d6071e0-abb9-4da6-89cc-6fc988989c9b"],
  "GGS Ltd.": ["fab65c5e-f532-4834-a8a2-f26913777a5c"],
  "GROSCHE International Inc.": ["2da6d7cc-c11b-48d8-b127-8e6db0431d0f"],
  "Hotline Apparel": ["b2600490-7cde-464d-a50f-35240598be22", "93264311-704b-457b-9c8d-637741714ec2", "6119b46c-74c7-44f1-b5d5-ebd6e7aec683", "68468ddc-90c6-40b9-924d-85aeb615eb57", "e4774ec8-7c37-40ed-bbc1-887b1459d8b3", "a9f3a18b-bef4-4ec4-8945-c44c4d2f1eb7"],
  "Itoya Studio": ["5c3af75f-b6cf-4832-b773-07cf268ed0a1"],
  "Jacor Marketing Inc.": ["04289abf-e2f7-4333-a221-1bc25e73722c", "7c321de7-8af7-41e2-bdec-20922023399b", "fbdf11da-fefc-4e00-84cc-1d9d38d5461a"],
  "Jailbird Designs": ["3522ccb9-cae9-41fa-9396-f9466ae1a7d7", "3fb3cebb-32c5-438e-aa65-38ee2a6f7ec8"],
  "JPT America, Inc.": ["1dda30fa-4f6b-4439-a77c-1a26527d7d17", "e15d3169-84af-4aa3-8eac-b4afa5bb69dd", "f5fe4af5-b556-4ffc-adbc-5fbdcc99da0a"],
  "JPT Sales Ltd": ["56f76000-a345-4343-ba28-6784a26c6e25", "3ee90747-ca6a-4623-90da-9263b18b28ea"],
  "JVCKENWOOD Canada Inc.": ["698223d7-c965-4a89-8026-0efef270e1e8"],
  "Kotmo": ["633980c2-bc79-445a-8f6f-b5a7c822e122"],
  "Kroeger": ["85d0d21a-ca21-4e85-bfc0-e41616264396"],
  "Lago Apparel": ["efe79394-e291-4622-8f9b-6497752adc5b"],
  "Lifestyle Market": ["8afa3e29-7764-4494-90a8-4ca62bd4c7fe", "49e6a828-03b6-4928-8294-959b8bb0bfd6"],
  "Milburn Universal Designs": ["1af5ec3d-e703-4e66-8852-212092766abd", "6554dc04-e4cd-458a-9cfd-9d32f4a4e1b4"],
  "Nellie's Clean": ["75359ee1-34a5-4e77-b997-bca54130312c"],
  "Northern Icons Creations": ["af044112-a746-467f-b248-00877e94457d", "56f03e01-941d-4db3-8d79-25705d742617"],
  "Ookami Promo": ["fb929f27-dec0-447c-8fda-fdd6c9997890", "161daa15-0033-4a31-ad56-391e47ea67d2", "6deec90d-42b4-433a-91cf-1c321ee62282", "170334b1-4859-48dd-9226-ba0429efc0aa"],
  "Parkdale Novelty": ["cb3ed678-169d-4319-be28-967380a681e0", "427c92c2-9e4d-44a8-8383-d8aeec1e0258", "18f0b78c-a4d1-4b41-b022-237fabdc2129"],
  "Patrick King Woollen Company": ["5329883b-f95f-4f65-a7f5-15edb05fee87"],
  "Rafhy Apparel INC": ["f0ab0aed-e787-4e60-9b42-66b45730aeff"],
  "Randmar": ["248a1fd6-e5aa-4eee-a655-5ee1c8f9c072", "aa74f1f0-510b-4dc5-a79c-699860a049df", "e73e490d-6567-44a4-a699-80b5e8ae3ade"],
  "Roots": ["fdbc19b4-6c81-4474-9e3f-0b58f97eb9c4"],
  // approved later the same day (19:00Z). Iain has two live records on one login;
  // this is the one his 2026 badge was on. Not merged.
  "Sharper Marketing": ["bc2cef60-dd3e-4067-bde5-2354eae4d67e", "47e5f5a5-51bc-4589-8f1c-acf5f9dd66c8", "051791fa-9f30-4f2d-b142-aeb6464c833b"],
  "Sock Rocket": ["622d3101-06a3-45f9-a3ec-32d485fc94c8"],
  "Varsity Collection": ["f2c44f2d-2c41-4cdb-85ca-6e1dab380420"],
  "VitalSource": ["d886b049-87bc-43d0-8f68-a81158080d0f", "48b0f86d-27e9-4579-a69a-d3d34b105602", "5d05a269-1ccf-469f-ad41-aa73372ecd9d", "db2fe0c8-03a4-46c4-8876-6761d8a27c1e"],
  "WillLand Outdoors": ["07acd191-1745-4094-a499-81a1a25b7455", "b749623d-ddc1-448b-a368-cd6b7c7bb966", "d9d32efe-15ea-4e85-91dc-391933c42e0b", "e83f4fd2-ec0b-4cff-82bd-a21d9c30081d"],
};

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

const { data: entities, error: entErr } = await db
  .from("conference_entities")
  .select("id, name, kind, attributes")
  .eq("conference_id", CONFERENCE_ID)
  .in("name", STAFF_ENTITY_NAMES);
if (entErr) throw new Error(entErr.message);
const entityById = new Map((entities ?? []).map((e) => [e.id, e]));

const allIds = Object.values(APPROVED).flat();
const { data: contacts, error: cErr } = await db
  .from("contacts")
  .select("id, name, first_name, last_name, role_title, work_email, email, profile_id, organization_id, archived_at")
  .in("id", allIds);
if (cErr) throw new Error(cErr.message);
const contactById = new Map((contacts ?? []).map((c) => [c.id, c]));

const displayName = (c: { name: string | null; first_name: string | null; last_name: string | null }) => {
  const first = c.first_name?.trim() ?? "";
  const last = c.last_name?.trim() ?? "";
  return first && last ? `${first} ${last}` : (c.name?.trim() || `${first} ${last}`.trim());
};

console.log(`${APPLY ? "APPLYING" : "Dry run"}: ${allIds.length} people across ${Object.keys(APPROVED).length} exhibitors\n`);

let seated = 0;
const problems: string[] = [];

for (const [orgLabel, ids] of Object.entries(APPROVED)) {
  const first = contactById.get(ids[0]);
  const orgId = first?.organization_id;
  if (!orgId) {
    problems.push(`${orgLabel}: first contact has no organization`);
    continue;
  }
  // This org's staff registration seats, through the one seat reader.
  const { seats: orgSeats } = await loadSeatHoldings(db, { conferenceId: CONFERENCE_ID, organizationId: orgId });
  const staffSeats = orgSeats.filter((s) => entityById.has(s.entityId));
  const heldBy = new Set(staffSeats.map((s) => s.holderPersonId).filter(Boolean));
  const seats = staffSeats
    .filter((s) => !s.holderPersonId)
    .sort((a, b) => (a.seatIndex ?? 0) - (b.seatIndex ?? 0));
  if (seats.length === 0) {
    console.log(`${orgLabel}: no open seats left (already done?)`);
    continue;
  }
  console.log(`${orgLabel} (${seats.length} open)`);

  for (const contactId of ids) {
    const c = contactById.get(contactId);
    if (!c || c.archived_at || c.organization_id !== orgId) {
      problems.push(`${orgLabel}: contact ${contactId} missing, archived or at another org`);
      continue;
    }
    const name = displayName(c);
    const contactEmail = (c.work_email || c.email || "").trim().toLowerCase() || null;

    // Whose login: the one this contact is linked to; otherwise the address's,
    // only when nobody else here shares it (resolveChosenPerson's rule).
    let userId: string | null = c.profile_id;
    let email = contactEmail;
    if (userId) {
      const { data: u } = await db.auth.admin.getUserById(userId);
      if (u?.user?.email) email = u.user.email.toLowerCase();
    } else if (contactEmail) {
      const existing = await findUserByEmail(db, contactEmail);
      const { count: sharers } = await db
        .from("contacts")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", orgId)
        .is("archived_at", null)
        .neq("id", contactId)
        .or(`work_email.eq.${contactEmail},email.eq.${contactEmail}`);
      if (existing && (sharers ?? 0) === 0) userId = existing.id;
    }

    // Idempotent: someone already in a staff seat here is left alone, so a
    // second run never hands the same person another seat.
    const { data: priorRows } = await db
      .from("conference_people")
      .select("id")
      .eq("conference_id", CONFERENCE_ID)
      .eq("organization_id", orgId)
      .eq("canonical_person_id", contactId);
    if ((priorRows ?? []).some((r) => heldBy.has(r.id))) {
      console.log(`  ${name}: already seated, skipped`);
      continue;
    }

    const seat = seats.shift();
    if (!seat) {
      problems.push(`${orgLabel}: no open seat left for ${name}`);
      continue;
    }
    const entity = entityById.get(seat.entityId)!;
    const tier = deriveRegistrationTier({
      kind: entity.kind,
      name: entity.name,
      attributes: entity.attributes as Record<string, unknown> | null,
    });
    const tag = `  ${name} <${email ?? "no email"}>${userId ? "" : " [no login]"} -> ${entity.name} #${seat.seatIndex}`;
    if (!APPLY) {
      console.log(tag);
      continue;
    }

    // 1. their conference_people row (found by WHO they are, never the address)
    let personId: string;
    const { data: existingRow } = await db
      .from("conference_people")
      .select("id")
      .eq("conference_id", CONFERENCE_ID)
      .eq("organization_id", orgId)
      .eq("canonical_person_id", contactId)
      .limit(1)
      .maybeSingle();
    if (existingRow) personId = existingRow.id;
    else {
      const ins = await db
        .from("conference_people")
        .insert({
          conference_id: CONFERENCE_ID,
          organization_id: orgId,
          user_id: userId,
          canonical_person_id: contactId,
          contact_id: contactId,
          source_type: "manual",
          source_id: crypto.randomUUID(),
          person_kind: "unassigned",
          display_name: name,
          contact_email: email,
          role_title: c.role_title,
          assignment_status: "assigned",
          assigned_at: new Date().toISOString(),
        })
        .select("id")
        .single();
      if (ins.error || !ins.data) {
        problems.push(`${name}: ${ins.error?.message ?? "insert failed"}`);
        continue;
      }
      personId = ins.data.id;
    }

    // 2. the seat, only if still empty
    const set = await setSeatHolder(db, seat.seatId, personId, { onlyIfEmpty: true });
    if (set.error || !set.changed) {
      problems.push(`${name}: seat ${seat.seatId} ${set.error ?? "was taken meanwhile"}`);
      continue;
    }

    // 3. kind and tier from the seat
    const up = await db
      .from("conference_people")
      .update({ person_kind: tier.personKind, registration_tier: tier.tierLabel })
      .eq("id", personId);
    if (up.error) problems.push(`${name}: tier not set: ${up.error.message}`);

    // 4. what the registration includes
    await seatIncludedEvents(db as never, CONFERENCE_ID, seat.seatId, personId);

    seated += 1;
    console.log(`✅${tag.slice(1)}`);
  }
}

console.log(`\n${APPLY ? `${seated} seated.` : "Re-run with --apply to write."}`);
if (problems.length) console.log(`\nProblems:\n  ${problems.join("\n  ")}`);
