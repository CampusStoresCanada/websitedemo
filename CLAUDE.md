# websitedemo

Next.js 16 (App Router, Turbopack) + Supabase + TypeScript.

## ⚠️ LIVE: the FY2026 benchmarking cycle (until 2026-11-20)

**Real member stores are filling in the benchmarking survey right now.** Beta
opened 2026-10-02, it opens to all 52 stores on 2026-10-08, and collection
closes 2026-11-20. Delete this section after that date.

Two narrow rules while it runs. Everything else ships as normal — this is not a
site-wide freeze, and treating it as one blocks unrelated work for weeks.

1. **Do not deploy changes to benchmarking without asking Steve first** —
   `lib/benchmarking/`, `app/benchmarking/`, `components/benchmarking/`,
   `lib/actions/benchmarking-*`. A store part-way through a submission is the
   thing you would be changing under them.

2. ⛔ **Do not run a migration touching benchmarking tables.** Prod and local
   share one database, so a migration is live the instant it runs — no deploy,
   no review, no warning. This is the sharp one: the code rules above are
   enforced by not pushing, this one has nothing standing in its way.

Unrelated pushes are fine. Note only that every push rebuilds the whole site on
Vercel and the build budget for this deployment is finite, so batch where you
reasonably can.


## ⛔ STOP before you build anything new

**If you are about to create a new file, component, panel, action, template, or
code path: STOP. Do not write it. Ask first:**

> *Is this genuinely novel, or are we borrowing from our own code?*

Ask the USER, in the conversation, before writing. Not in review. Not in the
commit message. Before.

**This is not advice and it is not a style preference. It is the first rule of
this codebase: create something once and reuse it.** The metaphor IS the
product — people learn one path and expect it everywhere. The toolkit is how
you flag something. `AssignPanel` in the admin console is how you give a person
a job. `updateField` is how org data gets written. A second surface for a verb
that already has one is a defect even when it works, because the next person
cannot tell which one is real.

**You will have a good reason. The reason is the symptom.** Every duplicate in
this repo's history was defended by naming a difference that was genuinely
true. Naming a difference feels like analysis, so it passes for a reason; it is
a rationalisation that arrives after the decision to build. The test, asked
BEFORE writing: *does this difference need a different STORE, or just a
different CONTROL?* It is almost always the control.

**The specific trap: a leftover artifact looking for a job.** When something
you built earlier is no longer needed, delete it. Do not find it new work. Do
not keep it because "something still reads it" — check whether that reader is
reachable. Scaffolding built before a flow was settled is scaffolding; when the
flow settles, it comes down.

⚠️ The tell in code is a branch that routes by kind to keep two
implementations coexisting rather than to render two shapes. Delete the newer
one.

Worked example, 2026-10-01: the beta-tester feature's correct diff was ONE
array element, because the question-review path already supplied the
appointment panel, the invitation email and the task card. Three separate
things got built on top of that finished path instead. See
`feedback_a_real_difference_is_not_a_second_system` in memory.

## ⚠️ The dev server is shared — attach, don't spawn

**One `next dev` serves everybody.** Several sessions work in this directory at once, and
`next dev` refuses to start a second instance for the same directory — so whoever starts
one blocks or kills the others. That churn is the single biggest source of wasted time here.

**Default to attaching by URL. This starts nothing:**

```
preview_start { url: "http://localhost:3000" }
```

Verified 2026-08-21: it opens a browser tab against the running server and spawns no
process. ⚠️ A *named* attach entry in `.claude/launch.json` (a config with `url` and no
command) does **not** work in this build — it falls back to running the `dev` script and
dies with "Another next dev server is already running." Don't re-add one; use the `url`
form above.

Before assuming nothing is running:

```bash
lsof -nP -iTCP:3000 -sTCP:LISTEN
```

Only use `preview_start { name: "dev" }` when that returns nothing. **Never `kill` someone
else's dev server** — Turbopack hot-reloads, so your edits are already live on the running
one. If a page looks stale, reload it before concluding anything needs restarting.

Genuinely need your own server? Use a git worktree under `.claude/worktrees/` — a separate
directory gets its own instance, and `autoPort` picks a free port instead of fighting for
3000.

## Verifying UI changes

Attach, then check with the text tools (`read_page`, `read_console_messages`,
`javascript_tool`) before reaching for screenshots. ⚠️ The console buffer persists across
reloads — a fresh tab is the only way to be sure an error is current, not left over from a
previous compile.

## Connected Exhibitor meetings happen in the BOOTH

On Tuesday, CSC brings small groups of buyers to each Connected Exhibitor's own
booth. There is no private room and no one-on-one meeting. In code a `suite` is
the scheduler's kind for a booth's meeting use (suite 107 = booth 107); to a
member, an exhibitor or CANCOLL it is always "Booth 107". Enforced by
`lib/conference/__tests__/meeting-words.test.ts`: if it fails, fix the copy.

## Gotchas that type-check clean and still break

- **`"use server"` files may only export async functions.** Exporting a `const` from one
  passes `tsc` and breaks the whole module at runtime — every page importing it 500s. Only
  loading a page catches it. `export type` is fine (erased at compile).
- **`vitest.config.ts` stubs `NEXT_PUBLIC_SUPABASE_URL`** to `example.supabase.co`. A test
  that deliberately hits the real database must *overwrite* env, not fill blanks —
  otherwise it silently reads an empty database instead of erroring.
- **Never `auth.getUser()` server-side** — it makes a network call that can hang and take
  the dev server with it. Use `auth.getClaims()` (local JWT validation).

## Gates before calling anything done

```bash
npx tsc --noEmit && npx vitest run && npm run build
```

`next build` is the only one of the three that catches `"use server"` export violations.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
