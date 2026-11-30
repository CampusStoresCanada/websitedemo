-- An event can carry a cover image, the way a post already does.
--
-- Named to match `posts.featured_image_url` rather than inventing a second
-- word for the same thing: a banner at the top of the thing people read.
--
-- Nullable with no default and no backfill. Every event that exists today
-- renders exactly as it did; the column only has an effect where somebody
-- puts a picture in it.
--
-- The value is a public URL in the `event-content` bucket, which is where the
-- existing uploader already puts images. ⛔ Circle does NOT take this URL --
-- its API wants a signed id from its own direct upload, so the push uploads
-- the bytes a second time. The column is the website's copy and the source
-- the push reads from.
alter table public.events
  add column if not exists featured_image_url text;

comment on column public.events.featured_image_url is
  'Public URL of the event''s cover image, in the event-content bucket. Rendered at the top of the public event page and pushed to Circle as the event cover.';
