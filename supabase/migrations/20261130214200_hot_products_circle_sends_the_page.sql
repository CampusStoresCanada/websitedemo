-- Circle sends the sign-up page itself: its RSVP confirmation, on screen and by
-- email, carries the button (Steve, 2026-11-30: "we only need a circle event, it
-- will deal with it"). So the site's own invitation comes out before it ships.
-- Refuses to run if either store has been used.
do $$
begin
  if exists (select 1 from public.hot_product_invites)
     or exists (select 1 from public.hot_product_showcases where event_id is not null) then
    raise exception 'hot product invitations are in use; not removing them';
  end if;
end $$;

drop table public.hot_product_invites;
alter table public.hot_product_showcases drop column event_id;
delete from public.message_templates where key = 'hot_products_invite';
