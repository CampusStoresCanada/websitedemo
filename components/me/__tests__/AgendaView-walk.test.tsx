import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PersonAgenda } from "@/lib/conference/person-agenda";

// Client controls with server actions behind them; not what this file pins.
vi.mock("@/components/me/MeetingSwapControl", () => ({ default: () => null }));
vi.mock("@/components/me/AgreeToDocument", () => ({ default: () => null }));

const { default: AgendaView } = await import("../AgendaView");

const DAY = "2027-02-02";
const at = (hhmm: string) => `${DAY}T${hhmm}:00-05:00`;
const meeting = (id: string, start: string, end: string, booth: number, exhibitorName: string) => ({
  id, kind: "meeting", title: "Meeting", reason: "meeting", dayKeyLocal: DAY,
  startsAt: at(start), endsAt: at(end), locationLabel: null, description: null,
  meetingAssignment: { scheduleId: `s-${id}`, exhibitorName, suiteNumber: booth },
});

const agenda = {
  personId: "p1", displayName: "A Buyer", timeZone: "America/Toronto",
  dayKeys: [DAY], meetingSeatId: null, conflicts: [], deadlines: [], counted: {}, answers: [],
  items: [
    meeting("m1", "09:30", "09:42", 108, "Canadian Custom Apparel Inc."),
    meeting("m2", "09:45", "09:57", 202, "Ookami Promo"),
    { id: "lunch", kind: "meal", title: "Lunch", reason: "granted", dayKeyLocal: DAY,
      startsAt: at("12:00"), endsAt: at("13:00"), locationLabel: null, description: null, meetingAssignment: null },
    meeting("m3", "13:15", "13:27", 305, "Lago Apparel"),
  ],
} as unknown as PersonAgenda;

const hrefs = () =>
  [...renderToStaticMarkup(<AgendaView agenda={agenda} mapHref="/conference/2027/99/map" />)
    .matchAll(/href="([^"]*\/map\?[^"]*)"/g)]
    .map((m) => m[1].replace(/&amp;/g, "&"));

describe("Show on map, beside each meeting", () => {
  it("sends the day's first meeting to its booth alone", () => {
    expect(hrefs()[0]).toBe("/conference/2027/99/map?at=108");
  });

  it("carries the booth of the meeting before, so the map draws the walk", () => {
    expect(hrefs()[1]).toBe("/conference/2027/99/map?at=202&from=108");
  });

  it("walks from the last meeting, not from lunch", () => {
    expect(hrefs()[2]).toBe("/conference/2027/99/map?at=305&from=202");
  });

  it("is labelled for what it does", () => {
    const html = renderToStaticMarkup(<AgendaView agenda={agenda} mapHref="/conference/2027/99/map" />);
    expect(html.match(/Show on map/g)).toHaveLength(3);
  });
});
