-- Append-only payment history.
--
-- payments holds only the current state, so undoing a payment used to erase when it was
-- made and how. payment_events keeps one row per real change: who made it, and the
-- amount, paid_at, and source before and after.
--
-- actor:
--   organizer  a signed-in admin (actor_id is their user id)
--   bot        bot_mark_paid
--   system     the recipient waiver from 020 (auto_recipient)
--   service    the SQL editor, a script, or an edge function
--
-- Unpaid rows created with a cycle, and updates that change nothing, are not logged.
-- History starts when this file runs. Earlier changes were never stored, so none are invented.
-- Only admins can read it. Nobody can edit it; it is removed only with its whole cycle.
-- Safe to run more than once.

begin;

create table if not exists public.payment_events (
  id bigint generated always as identity primary key,
  cycle_id uuid not null references public.cycles(id) on delete cascade,
  -- No foreign keys on these three: the history outlives the rows it describes.
  payment_id uuid not null,
  round_id uuid not null,
  member_id uuid not null,
  action text not null check (action in ('paid', 'unpaid', 'changed', 'deleted')),
  actor text not null check (actor in ('organizer', 'bot', 'system', 'service')),
  actor_id uuid,
  old_amount numeric,
  new_amount numeric,
  old_paid_at timestamptz,
  new_paid_at timestamptz,
  old_source text,
  new_source text,
  created_at timestamptz not null default now()
);
create index if not exists payment_events_cycle_idx on public.payment_events (cycle_id, id desc);
create index if not exists payment_events_payment_idx on public.payment_events (payment_id, id desc);

alter table public.payment_events enable row level security;
drop policy if exists admin_read_payment_events on public.payment_events;
create policy admin_read_payment_events on public.payment_events
  for select to authenticated using ((select public.is_admin()));
-- No insert/update/delete policies: rows come only from the trigger below.
revoke all on public.payment_events from anon, authenticated;
grant select on public.payment_events to authenticated;

-- SECURITY DEFINER so the log can be written by callers who cannot write to it directly.
create or replace function public.log_payment_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.payments%rowtype;
  v_cycle uuid;
  v_action text;
  v_actor text;
  v_old_amount numeric;
  v_old_paid_at timestamptz;
  v_old_source text;
  v_new_amount numeric;
  v_new_paid_at timestamptz;
  v_new_source text;
begin
  if tg_op <> 'INSERT' then
    v_row := old;
    v_old_amount := old.amount;
    v_old_paid_at := old.paid_at;
    v_old_source := old.source;
  end if;
  if tg_op <> 'DELETE' then
    v_row := new;
    v_new_amount := new.amount;
    v_new_paid_at := new.paid_at;
    v_new_source := new.source;
  end if;

  if tg_op = 'UPDATE' then
    if (old.amount, old.paid_at, old.source) is not distinct from (new.amount, new.paid_at, new.source) then
      return null;
    end if;
    v_action := case
      when old.paid_at is null and new.paid_at is not null then 'paid'
      when old.paid_at is not null and new.paid_at is null then 'unpaid'
      else 'changed'
    end;
  elsif v_row.paid_at is null then
    return null;
  else
    v_action := case tg_op when 'INSERT' then 'paid' else 'deleted' end;
  end if;

  -- Gone when the whole cycle is being deleted; its history goes with it.
  select c.id into v_cycle
  from public.rounds r join public.cycles c on c.id = r.cycle_id
  where r.id = v_row.round_id;
  if v_cycle is null then
    return null;
  end if;

  -- The role setting still names the API caller inside SECURITY DEFINER functions, and
  -- bot_mark_paid is the only way anon can reach payments.
  v_actor := case
    when 'auto_recipient' in (v_new_source, case when v_action = 'unpaid' then v_old_source end) then 'system'
    when current_setting('role', true) = 'anon' then 'bot'
    when tg_op <> 'DELETE' and v_new_source = 'bot' then 'bot'
    when auth.uid() is not null then 'organizer'
    else 'service'
  end;

  insert into public.payment_events (
    cycle_id, payment_id, round_id, member_id, action, actor, actor_id,
    old_amount, new_amount, old_paid_at, new_paid_at, old_source, new_source
  ) values (
    v_cycle, v_row.id, v_row.round_id, v_row.member_id, v_action, v_actor, auth.uid(),
    v_old_amount, v_new_amount, v_old_paid_at, v_new_paid_at, v_old_source, v_new_source
  );
  return null;
end;
$$;
revoke all on function public.log_payment_event() from public, anon, authenticated;

drop trigger if exists payments_log_event on public.payments;
create trigger payments_log_event
  after insert or update or delete on public.payments
  for each row execute function public.log_payment_event();

-- Grants do not stop the service role or the SQL editor, so the table refuses changes itself.
create or replace function public.protect_payment_events()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.cycles where id = old.cycle_id) then
    return old;
  end if;
  raise exception 'payment history is append-only' using errcode = '42501';
end;
$$;
revoke all on function public.protect_payment_events() from public, anon, authenticated;

drop trigger if exists payment_events_append_only on public.payment_events;
create trigger payment_events_append_only
  before update or delete on public.payment_events
  for each row execute function public.protect_payment_events();
drop trigger if exists payment_events_no_truncate on public.payment_events;
create trigger payment_events_no_truncate
  before truncate on public.payment_events
  for each statement execute function public.protect_payment_events();

commit;
