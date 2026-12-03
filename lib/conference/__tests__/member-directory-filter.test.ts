import { describe, expect, it } from "vitest";
import {
  applyDirectoryView,
  departmentCounts,
  directoryPeople,
  directoryViewToParams,
  EMPTY_DIRECTORY_VIEW,
  filterListings,
  parseDirectoryView,
  type DirectoryListing,
} from "../member-directory-filter";

const listing = (over: Partial<DirectoryListing>): DirectoryListing => ({
  orgId: over.name ?? "id", name: "Acme", slug: "acme", logoUrl: null,
  description: null, booths: [], departments: [], classes: [], people: [],
  connected: false, contacts: [], picked: false, inMarket: false, unlistedPeople: 0, ...over,
});

const FLOOR: DirectoryListing[] = [
  listing({ name: "Boxercraft", booths: ["305"], departments: ["Apparel"] }),
  listing({ name: "Sock Rocket", booths: ["5"], departments: ["Apparel", "Accessories"] }),
  listing({ name: "Merangue", booths: ["105", "502"], departments: ["School Office & Lab Supplies"] }),
  listing({ name: "Roots", booths: [], departments: ["Apparel"], description: "Leather goods and outerwear" }),
];

describe("directory filtering", () => {
  it("finds a company by name", () => {
    expect(filterListings(FLOOR, "boxer", new Set()).map((l) => l.name)).toEqual(["Boxercraft"]);
  });

  it("finds a company by what it sells, not just its name", () => {
    expect(filterListings(FLOOR, "outerwear", new Set()).map((l) => l.name)).toEqual(["Roots"]);
  });

  it("matches a booth number WHOLE, never partially", () => {
    // Now lib/explore's rule, shared with the map and the partners page.
    // Someone holding a printed floor plan types the number they can see.
    expect(filterListings(FLOOR, "5", new Set()).map((l) => l.name)).toEqual(["Sock Rocket"]);
    expect(filterListings(FLOOR, "305", new Set()).map((l) => l.name)).toEqual(["Boxercraft"]);
    expect(filterListings(FLOOR, "30", new Set())).toEqual([]);
  });

  it("treats several chips as OR, never AND", () => {
    // Two aisles, not the companies that sell both. The intersection here is
    // empty, which would look like a broken filter.
    const both = filterListings(FLOOR, "", new Set(["Accessories", "School Office & Lab Supplies"]));
    expect(both.map((l) => l.name).sort()).toEqual(["Merangue", "Sock Rocket"]);
  });

  it("narrows chips by the search box as well", () => {
    const r = filterListings(FLOOR, "sock", new Set(["Apparel"]));
    expect(r.map((l) => l.name)).toEqual(["Sock Rocket"]);
  });

  it("shows everything when nothing is asked for", () => {
    expect(filterListings(FLOOR, "   ", new Set())).toHaveLength(4);
  });

  it("keeps a company with no booth reachable by name", () => {
    // Sponsors and partners without floor space still belong in the list.
    expect(filterListings(FLOOR, "roots", new Set()).map((l) => l.name)).toEqual(["Roots"]);
  });
});

describe("directory view", () => {
  const floor: DirectoryListing[] = [
    listing({ name: "Boxercraft", booths: ["305"], departments: ["Apparel"], connected: true }),
    listing({ name: "Sock Rocket", booths: ["5"], departments: ["Apparel", "Accessories"] }),
    listing({ name: "Merangue", booths: ["105", "502"], departments: ["Gifts"], connected: true }),
    listing({ name: "Agency 10", booths: ["10"], departments: [] }),
    listing({ name: "Roots", booths: [], departments: ["Apparel"] }),
  ];
  const names = (rows: DirectoryListing[]) => rows.map((l) => l.name);

  it("sorts by booth NUMERICALLY, boothless last", () => {
    // 5 before 10 before 105: the order you walk, not the order "1" sorts in.
    const rows = applyDirectoryView(floor, { ...EMPTY_DIRECTORY_VIEW, sort: "booth" });
    expect(names(rows)).toEqual(["Sock Rocket", "Agency 10", "Merangue", "Boxercraft", "Roots"]);
  });

  it("sorts A to Z by default", () => {
    expect(names(applyDirectoryView(floor, EMPTY_DIRECTORY_VIEW))).toEqual([
      "Agency 10", "Boxercraft", "Merangue", "Roots", "Sock Rocket",
    ]);
  });

  it("narrows to Connected Exhibitors, combined with the chips", () => {
    const connected = { ...EMPTY_DIRECTORY_VIEW, connectedOnly: true };
    expect(names(applyDirectoryView(floor, connected))).toEqual(["Boxercraft", "Merangue"]);
    expect(names(applyDirectoryView(floor, { ...connected, departments: ["Apparel"] }))).toEqual(["Boxercraft"]);
  });

  it("round-trips through the URL, so Export's 'Current view' is the screen", () => {
    const view = {
      query: "sock", departments: ["Apparel", "Gifts"], sort: "people_desc" as const,
      connectedOnly: true, marketOnly: true,
    };
    expect(parseDirectoryView(directoryViewToParams(view))).toEqual(view);
  });

  it("leaves defaults out of the URL", () => {
    expect(directoryViewToParams(EMPTY_DIRECTORY_VIEW).toString()).toBe("");
  });

  it("finds a company by a contact named on its card", () => {
    const withContact = [
      ...floor,
      listing({ name: "Lago Apparel", booths: ["704"], contacts: [{ name: "Mike Cooper", email: null }] }),
    ];
    expect(names(applyDirectoryView(withContact, { ...EMPTY_DIRECTORY_VIEW, query: "mike cooper" }))).toEqual([
      "Lago Apparel",
    ]);
  });

  it("sorts organisations Z to A", () => {
    expect(names(applyDirectoryView(floor, { ...EMPTY_DIRECTORY_VIEW, sort: "name_desc" }))).toEqual([
      "Sock Rocket", "Roots", "Merangue", "Boxercraft", "Agency 10",
    ]);
  });

  it("narrows to the viewer's market", () => {
    const market = floor.map((l) => ({ ...l, inMarket: l.name === "Roots" }));
    expect(names(applyDirectoryView(market, { ...EMPTY_DIRECTORY_VIEW, marketOnly: true }))).toEqual(["Roots"]);
  });

  it("lists PEOPLE for the people sorts, A to Z and Z to A", () => {
    const stores = [
      listing({ name: "Algonquin", contacts: [{ name: "Shawn Davies", email: null }] }),
      listing({ name: "Carleton", contacts: [
        { name: "Neda Moosaviani", email: null }, { name: "Chris Ives", email: null },
      ] }),
      listing({ name: "Fanshawe", contacts: [] }),
    ];
    const az = directoryPeople(stores, { ...EMPTY_DIRECTORY_VIEW, sort: "people" });
    expect(az.map((r) => `${r.person.name} @ ${r.listing.name}`)).toEqual([
      "Chris Ives @ Carleton", "Neda Moosaviani @ Carleton", "Shawn Davies @ Algonquin",
    ]);
    const za = directoryPeople(stores, { ...EMPTY_DIRECTORY_VIEW, sort: "people_desc" });
    expect(za.map((r) => r.person.name)).toEqual(["Shawn Davies", "Neda Moosaviani", "Chris Ives"]);
  });

  it("narrows an organisation to the person a search names", () => {
    const stores = [listing({ name: "Carleton", contacts: [
      { name: "Neda Moosaviani", email: null }, { name: "Chris Ives", email: null },
    ] })];
    const rows = directoryPeople(stores, { ...EMPTY_DIRECTORY_VIEW, query: "chris", sort: "people" });
    expect(rows.map((r) => r.person.name)).toEqual(["Chris Ives"]);
    const all = directoryPeople(stores, { ...EMPTY_DIRECTORY_VIEW, query: "carleton", sort: "people" });
    expect(all).toHaveLength(2);
  });

  it("puts a lettered room's booths after the numbered floor, and leaves the list alone", () => {
    // Kept from the Dec 2 sort: booths E01 to E04 are a second room.
    const withRoom = [...floor, listing({ name: "Erin Mills Co", booths: ["E01"] })];
    const before = names(withRoom);
    const rows = applyDirectoryView(withRoom, { ...EMPTY_DIRECTORY_VIEW, sort: "booth" });
    expect(names(rows)).toEqual(["Sock Rocket", "Agency 10", "Merangue", "Boxercraft", "Erin Mills Co", "Roots"]);
    expect(names(withRoom)).toEqual(before);
  });

  it("counts every company a chip would show", () => {
    const counts = departmentCounts(floor);
    expect(counts.get("Apparel")).toBe(3);
    expect(counts.get("Gifts")).toBe(1);
  });
});
