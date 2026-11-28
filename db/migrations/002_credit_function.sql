-- 002_credit_function.sql
-- Credits a referral once the referred person has confirmed BOTH
-- email and WhatsApp. Safe to call more than once for the same person.
-- Returns one row: out_result is one of
--   credited      the referral took a spot in the pool
--   not_rewarded  confirmed, but pool full/closed or referrer at the cap
--   already_done  nothing to do, it was handled before
--   not_ready     one of the two confirmations is still missing
--   no_referral   this signup was not referred by anyone

create or replace function credit_referral(p_referred_id uuid)
returns table (out_result text, out_position int)
language plpgsql
as $$
declare
  v_ref      referrals%rowtype;
  v_settings program_settings%rowtype;
  v_referrer signups%rowtype;
  v_position int;
begin
  select * into v_ref from referrals where referred_id = p_referred_id for update;
  if not found then
    return query select 'no_referral'::text, null::int;
    return;
  end if;

  if v_ref.status <> 'pending' then
    return query select 'already_done'::text, v_ref.pool_position;
    return;
  end if;

  if not exists (
    select 1 from signups
    where id = p_referred_id
      and email_confirmed_at is not null
      and whatsapp_confirmed_at is not null
  ) then
    return query select 'not_ready'::text, null::int;
    return;
  end if;

  -- Lock in a fixed order (settings first, then the referrer) so that
  -- simultaneous confirmations queue up instead of both taking the last spot.
  select * into v_settings from program_settings where id = 1 for update;
  select * into v_referrer from signups where id = v_ref.referrer_id for update;

  if v_settings.is_open
     and v_settings.pool_credited < v_settings.pool_limit
     and v_referrer.status = 'active'
     and v_referrer.credited_count < v_settings.per_person_cap then

    v_position := v_settings.pool_credited + 1;

    update program_settings
      set pool_credited = v_position, updated_at = now()
      where id = 1;
    update signups
      set credited_count = credited_count + 1
      where id = v_referrer.id;
    update referrals
      set status = 'confirmed', confirmed_at = now(), pool_position = v_position
      where id = v_ref.id;

    return query select 'credited'::text, v_position;
  else
    update referrals
      set status = 'confirmed', confirmed_at = now()
      where id = v_ref.id;

    return query select 'not_rewarded'::text, null::int;
  end if;
end;
$$;