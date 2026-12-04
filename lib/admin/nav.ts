/**
 * The admin console's navigation, in one place.
 *
 * The sidebar and the "All Sections" grid on /admin are two renderings of the
 * same map, not two lists that happen to agree. They used to be two hand-kept
 * arrays, and they drifted: Elections shipped to production in August and was
 * missing from both, /admin/contact existed only in the tile grid, and
 * Partner Asks, Welcome Posts, Hero Area and QuickBooks only in the sidebar.
 * A reader could not tell which omissions were deliberate. Now adding a
 * section here lights it up in both places, and a page that belongs in neither
 * is a page nobody linked on purpose.
 *
 * `label` is the sidebar's short form; `description` is the sentence the tile
 * carries. `title` overrides the label on the tile where the short form would
 * be too terse out of the sidebar's context.
 */

export type AdminRole = "super_admin" | "admin" | "user";

/**
 * A condition that has to hold for an item to appear at all.
 *
 * ⚠️ Use this sparingly, and never for a page that is the way to *start* the
 * thing being tested. Elections was unreachable for exactly that reason — the
 * only link to the page that opens a cycle was on a widget that rendered only
 * once a cycle was already open. A gate is right when the page is a work
 * surface that has no work outside the window, not when it is a door.
 */
export type NavCondition = "renewalBoardWindow";

export interface NavItem {
  href: string;
  /** Sidebar text. */
  label: string;
  /** Tile heading, when the sidebar's label reads too thin on its own. */
  title?: string;
  /** Tile body. */
  description: string;
  /** Prefix that marks this item active; defaults to an exact href match. */
  matchPrefix?: string;
  /** Minimum role required to see this item. Defaults to the group's. */
  minRole?: AdminRole;
  /** Extra condition beyond role. Absent means always shown. */
  showWhen?: NavCondition;
}

export interface NavGroup {
  heading: string;
  items: NavItem[];
  /** Minimum role required to see this group header + items. Defaults to "admin". */
  minRole?: AdminRole;
}

export const ROLE_LEVEL: Record<AdminRole, number> = {
  user: 0,
  admin: 1,
  super_admin: 2,
};

export const NAV_GROUPS: NavGroup[] = [
  {
    heading: "Conference",
    items: [
      {
        href: "/admin/conference",
        label: "Conferences",
        description: "Manage conference instances, registrations, scheduling, and commerce.",
        matchPrefix: "/admin/conference",
      },
    ],
  },
  {
    heading: "Membership",
    items: [
      {
        href: "/admin/membership",
        label: "Members & Partners",
        description: "Organization directory, billing, renewals, and benchmarking.",
      },
      {
        href: "/admin/membership/balances",
        label: "QuickBooks Balances",
        description: "What QuickBooks shows as owing, beside what the site has open. Bill a balance the site has no invoice for.",
      },
      {
        href: "/admin/applications",
        label: "Applications",
        description: "Review pending membership and partner applications.",
      },
      {
        href: "/admin/people",
        label: "People",
        description: "User accounts, contacts, and organizational roles.",
      },
      {
        // Lives outside /admin — benchmarking is its own sub-app with its own
        // sidebar, and until now the only way in from the console was an
        // unlabelled secondary button on the membership page.
        href: "/benchmarking/admin",
        label: "Benchmarking",
        title: "Benchmarking",
        description: "Survey editor, submissions, review queue, and participant flags.",
        matchPrefix: "/benchmarking/admin",
      },
      {
        // Per-person, not a shared surface: it lists the stores assigned to
        // whoever is signed in, handed out from the Renewals tab on a board
        // meeting.
        //
        // Gated on the BOARD window (cycle start -1mo to +3mo, so Aug 1 - Dec 1
        // today), not the operational renewal season that ends at the grace
        // cliff on Oct 1. The list is handed out at a board meeting, and the
        // first meeting after the cliff — when "who lapsed" is finally settled
        // — falls outside the operational season. Gating on it hid this link
        // from every director the moment they were given work to do. It is the
        // same window the Renewals tab and the page itself already resolve, so
        // all three now agree.
        href: "/admin/renewals",
        label: "My renewal calls",
        title: "My Renewal Calls",
        description: "Stores assigned to you this cycle, with contact details and call status.",
        showWhen: "renewalBoardWindow",
      },
      {
        // Year-round, unlike the renewal calls above: stores and vendors we
        // would like to have, worked from the same call list and contact log.
        href: "/admin/prospects",
        label: "Prospects",
        title: "Prospects",
        description: "Stores and vendors we would like to have, with contacts and call history.",
      },
    ],
  },
  {
    heading: "Board Portal",
    items: [
      {
        href: "/admin/board/meetings",
        label: "Board Meetings",
        title: "Board Meetings",
        description: "Meeting records and synced documents from OneDrive.",
        matchPrefix: "/admin/board/meetings",
      },
      {
        href: "/admin/members-meetings",
        // ⛔ Leads with the AGM because that is what people come looking for —
        // it is the standing meeting and the only one most years. The umbrella
        // stays in the label so it is not a lie the day a special meeting of
        // the members is called, which By-Law Part VII provides for.
        label: "AGM & Members' Meetings",
        title: "AGM & Members' Meetings",
        description:
          "Meetings of the member institutions, under By-Law Part VII. The annual general meeting is the standing one — set when and where it sits, publish the page members see, give notice. A special meeting of the members is called here too.",
        matchPrefix: "/admin/members-meetings",
      },
      {
        href: "/admin/board/register",
        label: "Register",
        title: "Board Register",
        description:
          "Who holds a seat, on any date. Record a departure, or appoint to an unexpired term.",
        matchPrefix: "/admin/board/register",
      },
      {
        href: "/admin/board/financials",
        label: "Financials",
        title: "Board Financials",
        description: "QuickBooks P&L and Balance Sheet snapshots for directors.",
        matchPrefix: "/admin/board/financials",
      },
      {
        href: "/admin/expenses",
        label: "Expense Claims",
        description: "Review expense claims and their receipts. Two approvers send each one to QuickBooks.",
        matchPrefix: "/admin/expenses",
      },
      {
        href: "/admin/elections",
        label: "Elections",
        title: "Board Elections",
        description: "Open a cycle, review nominations, and monitor the ballot.",
        matchPrefix: "/admin/elections",
      },
    ],
  },
  {
    heading: "Sponsorships",
    items: [
      {
        href: "/admin/sponsorships",
        label: "Sponsorships",
        description: "Manage sponsorship tiers, agreements, and placements.",
        matchPrefix: "/admin/sponsorships",
      },
    ],
  },
  {
    heading: "Communications",
    items: [
      {
        href: "/admin/comms",
        label: "Campaigns",
        title: "Campaigns & Templates",
        description: "Manage email campaigns, templates, and delivery analytics.",
        matchPrefix: "/admin/comms",
      },
      {
        href: "/admin/comms/asks",
        label: "Partner Asks",
        description: "Match partner offers to member needs and prepare the outreach.",
        matchPrefix: "/admin/comms/asks",
      },
      {
        href: "/admin/comms/announcements",
        label: "Welcome Posts",
        description: "Welcome partners and member stores as they join or come back.",
        matchPrefix: "/admin/comms/announcements",
      },
      {
        href: "/admin/events",
        label: "Events",
        description: "Create, review, and manage non-conference events.",
        matchPrefix: "/admin/events",
      },
      {
        href: "/admin/hot-products",
        label: "Hot Products",
        title: "Hot Products Showcase",
        description: "Running order, vendor tags and the deck for the members' product showcase.",
        matchPrefix: "/admin/hot-products",
      },
      {
        href: "/admin/contact",
        label: "Contact Inquiries",
        description: "Inbound contact form submissions, including IDN requests.",
      },
    ],
  },
  {
    heading: "System",
    items: [
      {
        href: "/admin/ops",
        label: "Ops Health",
        description: "Monitor job status, alerts, webhooks, and integration sync.",
      },
      {
        href: "/admin/calendar",
        label: "Calendar",
        title: "Operational Calendar",
        description: "Unified timeline of conference, renewal, comms, and system milestones.",
      },
    ],
  },
  {
    heading: "Configuration",
    minRole: "super_admin",
    items: [
      {
        href: "/admin/policy",
        label: "Policy Settings",
        description: "Review and publish policy changes for billing, scheduling, and retention.",
      },
      {
        href: "/admin/circle",
        label: "Circle",
        title: "Circle Integration",
        description: "SSO cutover controls, member mapping, and sync status.",
      },
      {
        href: "/admin/circle/spaces",
        label: "Circle Spaces",
        description: "Choose which private Circle spaces stay in step with conference passes or survey answers.",
      },
      {
        href: "/admin/content",
        label: "Site Content",
        description: "Manage board/staff listings and public website content.",
      },
      {
        href: "/admin/pages",
        label: "Pages & Permissions",
        description: "Review route ownership, visibility, and permission requirements.",
      },
      {
        href: "/admin/hero-area",
        label: "Hero Area",
        description: "Manage the rotating hero panels on the public home page.",
      },
      {
        href: "/admin/settings/quickbooks",
        label: "QuickBooks",
        title: "QuickBooks Settings",
        description: "Connection status, export queue, and accounting sync configuration.",
      },
    ],
  },
];

/** Conditions that currently hold, resolved server-side once per render. */
export interface NavConditions {
  renewalBoardWindow: boolean;
}

export function hasAccess(role: AdminRole, minRole: AdminRole): boolean {
  return ROLE_LEVEL[role] >= ROLE_LEVEL[minRole];
}

/**
 * The groups this viewer should actually see, with hidden items and
 * emptied-out groups removed. Both renderings call this, so the sidebar and
 * the tile grid cannot disagree about who sees what — before this, the tile
 * grid showed the super-admin-only Configuration section to every admin.
 */
export function visibleNavGroups(
  role: AdminRole,
  conditions: NavConditions
): { heading: string; items: NavItem[] }[] {
  const groups: { heading: string; items: NavItem[] }[] = [];

  for (const group of NAV_GROUPS) {
    if (!hasAccess(role, group.minRole ?? "admin")) continue;

    const items = group.items.filter((item) => {
      if (!hasAccess(role, item.minRole ?? group.minRole ?? "admin")) return false;
      if (item.showWhen && !conditions[item.showWhen]) return false;
      return true;
    });

    if (items.length > 0) groups.push({ heading: group.heading, items });
  }

  return groups;
}

/**
 * The conference pages desk staff reach without being global admins: the
 * check-in desk and its printed sheets, and the shipping desk. Everything else
 * is CSC staff's.
 *
 * ⛔ The War Room is NOT here (Stephen, 2026-10-23): it is the administrators'
 * operations centre, and desk staff — temps, easy to appoint and easy to revoke —
 * work the desk and nothing else. It used to be listed, which showed temps a
 * row of buttons to pages they could not open.
 *
 * ⛔ The ONE list. The /admin gate admits on it and the conference sub-nav shows
 * only these tabs to desk staff. Each page still runs
 * requireConferenceDeskAccess itself — this list opens the door, it is not the
 * lock.
 */
export const CONFERENCE_DESK_SEGMENTS = ["check-in", "shipping"] as const;

/**
 * The War Room: CSC's operations centre, with its own slim header. The admin
 * sidebar, breadcrumbs and the conference's Manage tabs step aside for it, as
 * they do for the desk (WAR_ROOM_OPERATE_PLAN §4).
 */
export function isWarRoomPath(pathname: string): boolean {
  return /^\/admin\/conference\/[^/]+\/war-room\/?$/.test(pathname);
}

/**
 * `?embed=1`: the page alone, with no site header, footer, sidebar or tabs —
 * how a print sheet shows inside the War Room's Preview (WAR_ROOM_OPERATE_PLAN
 * §3). It only takes chrome away: every gate above the page still runs.
 */
export function isEmbedded(search: string): boolean {
  return new URLSearchParams(search).get("embed") === "1";
}

/**
 * The same link with `embed=1` added, for a link that should stay inside the
 * frame (the map and its lists, pinned in a Circle post). Unchanged when the
 * page is not embedded.
 */
export function withEmbed(href: string, embedded: boolean): string {
  if (!embedded) return href;
  const [path, query = ""] = href.split("?");
  const params = new URLSearchParams(query);
  params.set("embed", "1");
  return `${path}?${params.toString()}`;
}

/**
 * For a link that leaves the embedded page (a company profile, sign in): a new
 * tab, so it does not load our whole site inside someone else's post.
 */
export function leaveFrameProps(embedded: boolean): { target?: "_blank"; rel?: string } {
  return embedded ? { target: "_blank", rel: "noopener noreferrer" } : {};
}

/**
 * The conference id when the path is one of its desk pages
 * (/admin/conference/<id>/<desk page>[/...]), otherwise null.
 */
export function conferenceDeskPathId(pathname: string): string | null {
  const match = /^\/admin\/conference\/([^/]+)\/([^/?#]+)/.exec(pathname);
  if (!match) return null;
  return (CONFERENCE_DESK_SEGMENTS as readonly string[]).includes(match[2]) ? match[1] : null;
}

/**
 * The check-in desk itself: a full-screen kiosk with no site header, footer,
 * admin sidebar, conference tabs or toolkit. Everything that frames a page
 * steps aside for it. Also the door's printed list (`check-in/door-list`) and
 * the check-in cards (`check-in/cards`): sheets of paper, which the admin frame
 * would only print over. And the shipping desk, a kiosk of the same kind.
 */
export function isCheckInDeskPath(pathname: string): boolean {
  return /^\/admin\/conference\/[^/]+\/(check-in(\/door-list|\/cards)?|shipping)\/?$/.test(pathname);
}
