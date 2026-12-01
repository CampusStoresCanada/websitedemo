-- Cancel one held registration: the seat goes, with one registration's worth of
-- what its purchase included, and the person on it leaves the conference when
-- they hold nothing else.
--
-- The same lift change_registration_offer does, with nothing put back. Money is
-- not this function's business: the app refunds the order first and then calls
-- this. p_dry_run runs every check and changes nothing, so a refusal is known
-- before any money moves.
--
-- Refused, as a change is: a seat on a meeting schedule, and a seat switched to
-- CANCOLL (its own board undoes it). Also refused: a seat a travel bursary
-- request points at, because cancelling would silently orphan the request.

create or replace function public.cancel_registration_seat(
  p_conference_id uuid,
  p_seat_id uuid,
  p_actor_id uuid,
  p_reason text,
  p_dry_run boolean default false
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_seat public.entity_balance_seats%rowtype;
  v_balance public.entity_balances%rowtype;
  v_from public.conference_entities%rowtype;
  v_units integer;
  v_switched integer := 0;
  r record;
  v_per_unit integer;
  v_drop uuid[];
  v_removed integer := 1;
  v_person_removed boolean := false;
begin
  select * into v_seat from public.entity_balance_seats
  where id = p_seat_id and conference_id = p_conference_id
  for update;
  if not found then
    raise exception 'SEAT_NOT_FOUND';
  end if;

  select * into v_from from public.conference_entities where id = v_seat.entity_id;
  if v_from.kind <> 'registration' then
    raise exception 'SEAT_IS_NOT_A_REGISTRATION';
  end if;

  if exists (select 1 from public.conference_funded_conversions where seat_id = v_seat.id) then
    raise exception 'SEAT_WAS_SWITCHED_TO_CANCOLL';
  end if;

  -- Only a schedule that has been activated counts. A draft is regenerated
  -- before it is published, and would otherwise hold every delegate in place.
  if exists (
    select 1 from public.schedules sc
    join public.scheduler_runs sr on sr.id = sc.scheduler_run_id
    where sr.conference_id = p_conference_id
      and sr.activated_at is not null
      and (v_seat.id = any(sc.delegate_seat_ids) or sc.exhibitor_seat_id = v_seat.id)
  ) then
    raise exception 'SEAT_IS_ON_A_SCHEDULE';
  end if;

  if exists (select 1 from public.conference_bursary_applications where delegate_seat_id = v_seat.id) then
    raise exception 'SEAT_HAS_A_BURSARY_REQUEST';
  end if;

  select * into v_balance from public.entity_balances where id = v_seat.balance_id for update;
  if not found or v_balance.purchase_id is null then
    raise exception 'SEAT_HAS_NO_PURCHASE';
  end if;
  -- How many registrations this purchase's included seats were bought for:
  -- the ones still on it, plus any since switched to CANCOLL. A switched seat
  -- leaves the registration balance but its included seats stay here, so
  -- counting only what is left would take a colleague's seats too.
  select count(*) into v_switched
  from public.conference_funded_conversions c
  join public.conference_order_items i on i.order_id = c.source_order_id
  join public.entity_purchases p on p.order_item_id = i.id
  where p.id = v_balance.purchase_id
    and c.organization_id = v_seat.organization_id
    and c.conference_id = p_conference_id;
  v_units := greatest(v_balance.quantity, 1) + v_switched;

  -- One registration's worth of what the purchase included goes: the holder's
  -- own seats first, then empty ones. A seat somebody else holds is never taken.
  for r in
    select b.id, b.quantity, b.entity_id
    from public.entity_balances b
    where b.purchase_id = v_balance.purchase_id
      and b.id <> v_balance.id
      and b.organization_id is not distinct from v_seat.organization_id
    for update
  loop
    v_per_unit := r.quantity / v_units;
    if v_per_unit <= 0 then
      continue;
    end if;
    select array_agg(id) into v_drop from (
      select s.id from public.entity_balance_seats s
      where s.balance_id = r.id
        and (s.holder_person_id is null or s.holder_person_id = v_seat.holder_person_id)
      order by (s.holder_person_id is not distinct from v_seat.holder_person_id
                and v_seat.holder_person_id is not null) desc,
               s.seat_index desc
      limit v_per_unit
    ) picked;
    if coalesce(array_length(v_drop, 1), 0) < v_per_unit then
      raise exception 'INCLUDED_SEAT_HELD_BY_SOMEONE_ELSE:%', r.entity_id;
    end if;
    v_removed := v_removed + v_per_unit;
    if not p_dry_run then
      delete from public.entity_balance_seats where id = any(v_drop);
      if r.quantity - v_per_unit <= 0 then
        delete from public.entity_balances where id = r.id;
      else
        update public.entity_balances set quantity = quantity - v_per_unit where id = r.id;
      end if;
    end if;
  end loop;

  if p_dry_run then
    return jsonb_build_object('ok', true, 'seats', v_removed, 'holder_person_id', v_seat.holder_person_id);
  end if;

  delete from public.entity_balance_seats where id = v_seat.id;
  if v_balance.quantity <= 1 then
    delete from public.entity_balances where id = v_balance.id;
  else
    update public.entity_balances set quantity = quantity - 1 where id = v_balance.id;
  end if;
  if not exists (select 1 from public.entity_balances where purchase_id = v_balance.purchase_id) then
    delete from public.entity_purchases where id = v_balance.purchase_id;
  end if;

  -- Nobody is left at a conference holding nothing.
  if v_seat.holder_person_id is not null and not exists (
    select 1 from public.entity_balance_seats
    where conference_id = p_conference_id and holder_person_id = v_seat.holder_person_id
  ) then
    delete from public.conference_people where id = v_seat.holder_person_id;
    v_person_removed := true;
  end if;

  return jsonb_build_object(
    'ok', true,
    'seats', v_removed,
    'holder_person_id', v_seat.holder_person_id,
    'person_removed', v_person_removed,
    'organization_id', v_seat.organization_id
  );
end;
$$;

revoke execute on function public.cancel_registration_seat(uuid, uuid, uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.cancel_registration_seat(uuid, uuid, uuid, text, boolean)
  to service_role;
