import { describe, it, expect } from "vitest";
import {
  buildMemberWelcomeBody,
  draftMemberWelcome,
  findMemberArrivals,
  type MembershipLogRow,
} from "@/lib/ghosts/member-welcome";

/** "canceled>grace admin 2026-11-24" → a log row. */
function log(org: string, ...hops: string[]): MembershipLogRow[] {
  return hops.map((hop, i) => {
    const [move, by, date] = hop.split(" ");
    const [from, to] = move.split(">");
    return {
      id: `${org}-${i}`,
      organization_id: org,
      from_status: from || null,
      to_status: to,
      triggered_by: by,
      created_at: `${date}T12:00:00+00:00`,
    };
  });
}

const kinds = (rows: MembershipLogRow[]) =>
  findMemberArrivals(rows).map((a) => `${a.organizationId}:${a.kind}`);

// Each of these is a real store's history, as it stood on 2026-12-01.
const GEORGIAN = log(
  "georgian",
  ">applied admin 2026-11-12",
  "applied>approved admin 2026-11-13",
  "approved>active stripe_webhook 2026-11-26"
);
const DURHAM = log(
  "durham",
  "canceled>grace admin 2026-11-24",
  "grace>active stripe_webhook 2026-11-27"
);
const LANGARA = log(
  "langara",
  "active>grace renewal_job 2026-08-31",
  "grace>active stripe_webhook 2026-09-10",
  "active>canceled user 2026-09-17",
  "canceled>active admin 2026-09-22"
);
const TORONTO = log(
  "toronto",
  "active>grace renewal_job 2026-08-31",
  "grace>locked renewal_job 2026-09-30",
  "locked>reactivated stripe_webhook 2026-11-16"
);

describe("findMemberArrivals", () => {
  it("welcomes a store that applied, was approved and paid", () => {
    expect(kinds(GEORGIAN)).toEqual(["georgian:joined"]);
  });

  it("welcomes a canceled store back when it pays, not when it is revived", () => {
    expect(findMemberArrivals(DURHAM)).toEqual([
      {
        organizationId: "durham",
        logId: "durham-1",
        kind: "back",
        arrivedAt: "2026-11-27T12:00:00+00:00",
      },
    ]);
    // Revived and invoiced, but nothing paid yet.
    expect(kinds(DURHAM.slice(0, 1))).toEqual([]);
  });

  it("does not welcome a store that paid late", () => {
    expect(kinds(TORONTO)).toEqual([]);
    expect(
      kinds(
        log(
          "late",
          "active>grace renewal_job 2026-08-31",
          "grace>active stripe_webhook 2026-10-02"
        )
      )
    ).toEqual([]);
  });

  it("does not welcome a store whose cancellation an admin undid", () => {
    expect(kinds(LANGARA)).toEqual([]);
  });

  it("does not welcome a store that was revived and lapsed again unpaid", () => {
    expect(
      kinds(
        log("stranded", "canceled>grace admin 2026-09-24", "grace>canceled renewal_job 2026-10-24")
      )
    ).toEqual([]);
  });

  it("still welcomes a revived store that paid after being locked", () => {
    expect(
      kinds(
        log(
          "slow",
          "canceled>grace admin 2026-09-24",
          "grace>locked renewal_job 2026-10-24",
          "locked>reactivated stripe_webhook 2026-11-02"
        )
      )
    ).toEqual(["slow:back"]);
  });

  it("says back, not joined, when a store that left re-applies", () => {
    expect(
      kinds(
        log(
          "again",
          "active>canceled user 2026-09-01",
          "canceled>approved admin 2026-10-01",
          "approved>active stripe_webhook 2026-10-05"
        )
      )
    ).toEqual(["again:back"]);
  });

  it("welcomes each return once, and the renewals between them not at all", () => {
    const rows = log(
      "twice",
      "canceled>grace admin 2026-10-01",
      "grace>active stripe_webhook 2026-10-02",
      "active>grace renewal_job 2027-08-31",
      "grace>active stripe_webhook 2027-09-10",
      "active>canceled user 2028-08-31",
      "canceled>grace admin 2029-10-01",
      "grace>active stripe_webhook 2029-10-03"
    );
    expect(findMemberArrivals(rows).map((a) => a.logId)).toEqual(["twice-1", "twice-6"]);
  });

  it("keeps each store's history separate, in whatever order the rows come", () => {
    const shuffled = [...TORONTO, ...DURHAM, ...GEORGIAN, ...LANGARA].reverse();
    expect(kinds(shuffled)).toEqual(["georgian:joined", "durham:back"]);
  });
});

describe("draftMemberWelcome", () => {
  it("writes a return the way he wrote Saint Mary's", () => {
    const draft = draftMemberWelcome({
      organizationName: "Saint Mary’s University",
      kind: "back",
      people: ["Angela Dunn", "Kathleen Higgins"],
    });
    expect(draft.title).toBe("Saint Mary’s University is back!");
    expect(draft.message).toBe(
      "Hey everyone, exciting news! Saint Mary’s University is back in CSC! Let’s give them a warm welcome!\n\n" +
        "Thanks so much to Angela Dunn, Kathleen Higgins and all of Saint Mary’s University for joining the community!"
    );
  });

  it("says joined for a store we have no record of leaving", () => {
    const draft = draftMemberWelcome({
      organizationName: "Georgian Stores",
      kind: "joined",
      people: ["Eric Bailey"],
    });
    expect(draft.title).toBe("Georgian Stores has joined CSC!");
    expect(draft.message).toContain("Georgian Stores has joined CSC!");
    expect(draft.message).toContain("Thanks so much to Eric Bailey and all of Georgian Stores");
  });

  it("thanks the store alone when there is nobody to name", () => {
    const draft = draftMemberWelcome({ organizationName: "Durham College", kind: "back", people: [] });
    expect(draft.message).toContain("Thanks so much to all of Durham College for joining");
  });

  it("carries no em dash", () => {
    for (const kind of ["joined", "back"] as const) {
      const { title, message } = draftMemberWelcome({ organizationName: "X", kind, people: ["A"] });
      expect(title + message).not.toContain("—");
    }
  });
});

describe("buildMemberWelcomeBody", () => {
  it("posts the words exactly as written, one paragraph per line", () => {
    const body = buildMemberWelcomeBody("First line.\n\nSecond line.\nThird.\n");
    expect(body).toEqual({
      body: {
        type: "doc",
        content: ["First line.", "Second line.", "Third."].map((t) => ({
          type: "paragraph",
          content: [{ type: "text", text: t }],
        })),
      },
    });
  });
});
