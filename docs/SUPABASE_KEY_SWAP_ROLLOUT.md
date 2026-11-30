# Replacing the legacy Supabase service key: rollout

Supabase is retiring the legacy `service_role` key. Its docs say early 2027; its
announcement (github.com/orgs/supabase/discussions/29260) says "Late 2026, TBC".
Aim to finish before year-end and before conference badges print.

Every step is safe to stop after. Steps marked **Steve** involve a key or a
deploy; an agent must not enter keys.

## 1. Set two variables (Steve), before shipping the code

| Variable | Value | Where |
|---|---|---|
| `APP_TOKEN_SECRET` | the **current** `SUPABASE_SERVICE_ROLE_KEY`, copied exactly | Vercel (Production, Preview), `.env.local` |
| `EMBED_PARTNER_SECRET` | output of `openssl rand -base64 32` | Vercel (Production, Preview), `.env.local` |

`APP_TOKEN_SECRET` must not be a fresh value. Checked 2026-11-30 against the 35
live badge rows: 35 of 35 codes match with the old key, 0 of 35 with a new one.

## 2. Ship the code (Steve says ship)

Nothing visible changes. If `EMBED_PARTNER_SECRET` is missing, the nightly
embed-partners cron returns 500 whenever a partner needs embedding.
Undo: revert the commit.

## 3. Lock the edge function (Steve)

1. Supabase, Edge Functions, Secrets: add `EMBED_PARTNER_SECRET`, same value as Vercel.
2. Deploy with JWT verification off, as it is today. Without the flag the gateway
   rejects the cron, which no longer sends a JWT:

       npx supabase functions deploy embed-partner --no-verify-jwt --project-ref kalosjtiwtnwsseitfys

3. Check: a call with no header returns 401, and the next 04:00 UTC cron run
   reports an empty `errors` list.

Step 2 must be live first: the old cron does not send the header. The function
prefers `SUPABASE_SECRET_KEYS.default` when it exists and falls back to the
legacy key. Undo: redeploy the previous version.

## 4. Swap the key (Steve)

1. Supabase, Settings, API Keys: create the secret key if there is no `default`.
2. Put it in `.env.local` as `SUPABASE_SERVICE_ROLE_KEY` and restart the dev server.
   Try one database read, one private document link, and one admin user lookup.
   Supabase's docs and its announcement disagree on how a secret key may travel in
   the `Authorization` header, which supabase-js sends, so do not skip this.
3. Put it in Vercel, then redeploy.
4. Update any other `.env.local` copy. The `ca.campusstores.match-nightly` job on
   the Mac reads `.env.local` too.

Undo: put the old key back. Both kinds work side by side.
If step 1 was skipped, badge printing and event emails fail with
"APP_TOKEN_SECRET is not set" instead of producing dead codes.

## 5. Watch, then disable the legacy keys (Steve)

Supabase edge logs: `request.sb.jwt.apikey.payload.role = 'service_role'` should
reach zero and stay there for a few days. Monthly and quarterly crons
(`board-docx-export`, `partner-rescrape-schedule`) use the same client.
Then Settings, API Keys, disable. This can be re-enabled.

Do not revoke the legacy JWT secret before this step.

## Checked and needing no change (origin/main 81524c1b)

- `lib/supabase/admin.ts`, `app/api/geocode/route.ts` and every script under
  `scripts/` pass the key to `createClient`. No other raw fetch sends it, and
  nothing decodes it as a JWT.
- `scripts/match-run.mts` uses a database role and password, not an API key.
- `sync-notion` and `batch-upload-hero-images` edge functions have JWT
  verification on and no calls in the 24 hours checked. Confirm they are retired
  before step 5.
