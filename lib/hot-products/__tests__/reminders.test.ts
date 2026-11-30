import { describe, expect, it } from "vitest";
import { dueMail, mailSchedule, type MailKind } from "../reminders";
import { buildShowcaseIcs } from "../ics";

const SHOW = { startsAt: "2027-01-20T17:00:00Z", slotsCloseAt: "2027-01-16T07:00:00Z" };
const due = (now: string, sent: Partial<Record<MailKind, string>> = {}, schoolHasFinished = false) =>
  dueMail({
    now: new Date(now),
    showcase: SHOW,
    sent: Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, new Date(v)])),
    schoolHasFinished,
  });
const RSVP = { calendar: "2026-12-10T15:00:00Z" };

describe("the reminder calendar", () => {
  it("is January 5, January 13 and the day before, at 9 Eastern", () => {
    const s = mailSchedule(SHOW);
    expect(s.add.toISOString()).toBe("2027-01-05T14:00:00.000Z");
    expect(s.lastCall.toISOString()).toBe("2027-01-13T14:00:00.000Z");
    expect(s.tomorrow.toISOString()).toBe("2027-01-19T14:00:00.000Z");
  });

  it("holds 9 Eastern through daylight time", () => {
    const s = mailSchedule({ startsAt: "2027-06-16T16:00:00Z", slotsCloseAt: "2027-06-12T07:00:00Z" });
    expect(s.tomorrow.toISOString()).toBe("2027-06-15T13:00:00.000Z");
  });
});

describe("which email is due", () => {
  it("is the calendar file as soon as someone RSVPs, whenever that is", () => {
    expect(due("2026-12-10T15:00:00Z")).toBe("calendar");
    expect(due("2027-01-20T16:30:00Z")).toBe("calendar");
  });
  it("is nothing between RSVPing and January 5", () => {
    expect(due("2026-12-20T15:00:00Z", RSVP)).toBeNull();
  });
  it("asks for the product on January 5 and 13, once each", () => {
    expect(due("2027-01-05T13:59:00Z", RSVP)).toBeNull();
    expect(due("2027-01-05T14:00:00Z", RSVP)).toBe("add");
    expect(due("2027-01-06T14:00:00Z", { ...RSVP, add: "2027-01-05T14:00:00Z" })).toBeNull();
    expect(due("2027-01-13T14:00:00Z", { ...RSVP, add: "2027-01-05T14:00:00Z" })).toBe("last_call");
    expect(due("2027-01-14T14:00:00Z", { ...RSVP, last_call: "2027-01-13T14:00:00Z" })).toBeNull();
  });
  it("leaves a school alone once its product is finished, until the day before", () => {
    expect(due("2027-01-05T14:00:00Z", RSVP, true)).toBeNull();
    expect(due("2027-01-13T14:00:00Z", RSVP, true)).toBeNull();
    expect(due("2027-01-19T14:00:00Z", RSVP, true)).toBe("tomorrow");
  });
  it("doesn't ask again straight after the RSVP email", () => {
    expect(due("2027-01-05T15:00:00Z", { calendar: "2027-01-05T13:00:00Z" })).toBeNull();
    expect(due("2027-01-08T15:00:00Z", { calendar: "2027-01-05T13:00:00Z" })).toBe("add");
    expect(due("2027-01-13T15:00:00Z", { calendar: "2027-01-13T14:00:00Z" })).toBeNull();
  });
  it("stops asking once places have closed", () => {
    expect(due("2027-01-17T15:00:00Z", RSVP)).toBeNull();
  });
  it("doesn't send the day-before email to someone who RSVP'd that day", () => {
    expect(due("2027-01-19T20:00:00Z", { calendar: "2027-01-19T19:00:00Z" })).toBeNull();
  });
  it("sends nothing once it has started", () => {
    expect(due("2027-01-20T17:00:00Z")).toBeNull();
  });
});

describe("the calendar file", () => {
  const ics = buildShowcaseIcs({
    id: "abc",
    name: "Hot Products Showcase",
    startsAt: SHOW.startsAt,
    endsAt: "2027-01-20T18:15:00Z",
    joinUrl: "https://meet.google.com/aaa-bbbb-ccc",
    pageUrl: "https://www.campusstores.ca/hot-products",
    now: new Date("2026-12-10T15:00:00Z"),
  });
  const unfolded = ics.replace(/\r\n /g, "");
  it("is a timed event at noon Eastern with the link as its location", () => {
    expect(unfolded).toContain("DTSTART:20270120T170000Z\r\n");
    expect(unfolded).toContain("DTEND:20270120T181500Z\r\n");
    expect(unfolded).toContain("LOCATION:https://meet.google.com/aaa-bbbb-ccc\r\n");
    expect(unfolded).toContain("https://www.campusstores.ca/hot-products");
  });
  it("keeps one UID, so a second copy updates instead of duplicating", () => {
    expect(unfolded).toContain("UID:hot-products-abc@campusstores.ca\r\n");
  });
  it("has no line over 75 characters, as calendar apps require", () => {
    expect(Math.max(...ics.split("\r\n").map((l) => l.length))).toBeLessThanOrEqual(75);
  });
});
