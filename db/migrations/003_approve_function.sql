-- 003_approve_function.sql
-- Moves confirmed referrals to "approved" once the hold period has passed.

-- Admin will set this to stop a person's referrals from being approved
alter table signups add column if not exists flagged boolean not null default false;

create or replace function approve_due_referrals()
returns int
language plpgsql
as $$
declare
  v_hold  int;
  v_count int;
begin
  select hold_days into v_hold from program_settings where id = 1;

  with due as (
    update referrals r
    set status = 'approved', approved_at = now()
    from signups ref, signups fr
    where r.status = 'confirmed'
      and r.pool_position is not null
      and r.confirmed_at <= now() - make_interval(days => v_hold)
      and ref.id = r.referrer_id and ref.status = 'active' and not ref.flagged
      and fr.id = r.referred_id  and fr.status = 'active'  and not fr.flagged
    returning r.id
  )
  select count(*) into v_count from due;

  if v_count > 0 then
    insert into audit_log (actor, action, entity_type, details)
    values ('system', 'auto_approve', 'referrals',
            jsonb_build_object('count', v_count));
  end if;

  return v_count;
end;
$$;