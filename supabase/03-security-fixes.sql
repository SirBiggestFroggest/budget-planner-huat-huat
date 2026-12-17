-- Huat Huat · security fixes.
--
-- Run AFTER schema.sql and 02-join-codes.sql. Paste the whole file into the
-- Supabase SQL editor and press Run. Safe to run more than once.
--
-- What it closes:
--   1. Anyone could invite any email address and, because the page accepted
--      every pending invitation automatically, pull that person's shared
--      entries into a ledger they control. Invitations are now only a request:
--      the invited person sees who sent it and chooses Join or Decline.
--   2. An owner could insert someone ELSE's user id as an active member. The
--      insert policy now allows only a pending invite, or the owner's own row
--      under their own verified email.
--   3. A member row or shared entry could be edited to point at a different
--      ledger (rejoining after removal, getting past the member cap, writing
--      into a ledger you are not in). A row can no longer change ledger.
--   4. Guessing join codes was unlimited and the two failure messages said
--      which codes exist. Attempts are now limited and the answer is the same.
--
-- The page (web/bridge.js) must be the matching version: it no longer claims
-- invitations by itself and it calls the functions created below.
--
-- BEFORE running, to see whether anyone has already been added to a ledger they
-- did not choose to join (the editor bypasses row security, so you see all):
--
--   select h.name       as ledger,
--          cu.email     as created_by,
--          h.created_at as ledger_made,
--          m.email      as member,
--          m.status,
--          m.created_at as added
--     from public.households h
--     join public.household_members m on m.household_id = h.id
--     join auth.users cu              on cu.id = h.created_by
--    order by h.created_at, m.created_at;
--
-- What a problem looks like: your own address, or your partner's, sitting
-- 'active' in a ledger created by an address you do not recognise. Because the
-- old page accepted every invitation by itself, a membership nobody agreed to
-- looks exactly like one they did -- the giveaway is whose ledger it is, not
-- the row. Read before deleting: removing a row removes a real person's access.
--
-- To roll back the policy changes, re-run the two policies from schema.sql
-- ("owner invites" and "claim own invite") and drop the new triggers.

-- ===========================================================================
-- 1. Who the caller is, verified
-- ===========================================================================
--
-- The email of the signed-in account, but only once that address is confirmed.
-- An unconfirmed sign-up could otherwise type someone else's address and
-- collect their invitations.

create or replace function public.caller_confirmed_email()
returns text
language sql
security definer
stable
set search_path = public
as $$
  select lower(u.email::text)
    from auth.users u
   where u.id = auth.uid()
     and u.email_confirmed_at is not null;
$$;

revoke all on function public.caller_confirmed_email() from public, anon;
grant execute on function public.caller_confirmed_email() to authenticated;

-- ===========================================================================
-- 2. Invitations are a request, not a membership
-- ===========================================================================

-- Owners may add a PENDING invite, or their own row under their own email.
-- They may not write another person's user id into a ledger.
drop policy if exists "owner invites" on public.household_members;
create policy "owner invites" on public.household_members for insert
  with check (
    exists (select 1 from public.households h where h.id = household_id and h.created_by = auth.uid())
    and (
      (user_id is null and status = 'invited')
      or (
        user_id = auth.uid()
        and status = 'active'
        and lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
      )
    )
  );

-- Nobody edits membership rows from the page any more. Joining happens only
-- through the functions below, which run with checks the caller cannot skip.
drop policy if exists "claim own invite" on public.household_members;

-- Invitations addressed to the caller. The inviter is named by the address
-- their sign-in proves (auth.users), not by anything they typed.
create or replace function public.pending_invites()
returns table (id uuid, inviter_email text, created_at timestamptz)
language sql
security definer
stable
set search_path = public
as $$
  select m.id, u.email::text, m.created_at
    from household_members m
    join households h on h.id = m.household_id
    join auth.users u on u.id = h.created_by
   where m.user_id is null
     and m.status = 'invited'
     and lower(m.email) = public.caller_confirmed_email()
   order by m.created_at;
$$;

create or replace function public.accept_invite(invite_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  who text := public.caller_confirmed_email();
  inv household_members;
begin
  if auth.uid() is null then
    raise exception 'Sign in before joining a ledger.' using errcode = 'insufficient_privilege';
  end if;
  if who is null then
    raise exception 'Confirm your email address before joining a ledger.' using errcode = 'insufficient_privilege';
  end if;

  select * into inv
    from household_members
   where id = invite_id
     and user_id is null
     and status = 'invited'
     and lower(email) = who
   for update;

  if not found then
    raise exception 'That invitation is no longer available.' using errcode = 'no_data_found';
  end if;

  -- Already in that ledger another way (a join code): drop the stale invite.
  if exists (
    select 1 from household_members
     where household_id = inv.household_id and user_id = auth.uid()
  ) then
    delete from household_members where id = inv.id;
    return inv.household_id;
  end if;

  update household_members
     set user_id = auth.uid(), status = 'active'
   where id = inv.id;

  return inv.household_id;
end;
$$;

create or replace function public.decline_invite(invite_id uuid)
returns void
language sql
security definer
set search_path = public
as $$
  delete from household_members
   where id = invite_id
     and user_id is null
     and status = 'invited'
     and lower(email) = public.caller_confirmed_email();
$$;

revoke all on function public.pending_invites()         from public, anon;
revoke all on function public.accept_invite(uuid)       from public, anon;
revoke all on function public.decline_invite(uuid)      from public, anon;
grant execute on function public.pending_invites()      to authenticated;
grant execute on function public.accept_invite(uuid)    to authenticated;
grant execute on function public.decline_invite(uuid)   to authenticated;

-- ===========================================================================
-- 3. A row can never move to another ledger
-- ===========================================================================

create or replace function public.lock_household_id()
returns trigger
language plpgsql
as $$
begin
  if new.household_id is distinct from old.household_id then
    raise exception 'A row cannot move to another ledger.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists household_members_lock on public.household_members;
create trigger household_members_lock
  before update on public.household_members
  for each row execute function public.lock_household_id();

drop trigger if exists shared_entries_lock on public.shared_entries;
create trigger shared_entries_lock
  before update on public.shared_entries
  for each row execute function public.lock_household_id();

-- You can only change an entry you wrote, in a ledger you are still in.
drop policy if exists "update own entries" on public.shared_entries;
create policy "update own entries" on public.shared_entries for update
  using (author_id = auth.uid() and public.is_household_member(household_id))
  with check (author_id = auth.uid() and public.is_household_member(household_id));

-- ===========================================================================
-- 4. Join codes: limited guessing, one answer
-- ===========================================================================
--
-- A failed guess returns NULL instead of raising, because a raised exception
-- rolls back the attempt it was meant to record. The page shows one message
-- for "no such code" and "ledger is full".

create table if not exists public.join_attempts (
  user_id uuid        not null references auth.users (id) on delete cascade,
  at      timestamptz not null default now()
);

create index if not exists join_attempts_user_at_idx on public.join_attempts (user_id, at);
create index if not exists join_attempts_at_idx      on public.join_attempts (at);

-- No policies on purpose: the page can neither read nor write this table.
alter table public.join_attempts enable row level security;
revoke all on public.join_attempts from anon, authenticated;

create or replace function public.join_household_with_code(code text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target  households;
  taken   integer;
  recent  integer;
  claimed integer;
  who     text := public.caller_confirmed_email();
begin
  if auth.uid() is null then
    raise exception 'Sign in before joining a ledger.' using errcode = 'insufficient_privilege';
  end if;
  if who is null then
    raise exception 'Confirm your email address before joining a ledger.' using errcode = 'insufficient_privilege';
  end if;

  delete from join_attempts where at < now() - interval '1 day';
  select count(*) into recent
    from join_attempts
   where user_id = auth.uid() and at > now() - interval '10 minutes';
  if recent >= 10 then
    raise exception 'Too many attempts. Wait a few minutes and try again.' using errcode = 'check_violation';
  end if;

  select * into target
    from households
   where join_code = upper(regexp_replace(coalesce(code, ''), '[^A-Za-z0-9]', '', 'g'));

  if not found then
    insert into join_attempts (user_id) values (auth.uid());
    return null;
  end if;

  -- Already in it: say yes, so a second attempt is safe.
  if exists (
    select 1 from household_members
     where household_id = target.id and user_id = auth.uid()
  ) then
    return target.id;
  end if;

  select count(*) into taken from household_members where household_id = target.id;
  if taken >= target.max_members then
    insert into join_attempts (user_id) values (auth.uid());
    return null;
  end if;

  -- A pending invitation for this address is claimed rather than duplicated.
  update household_members
     set user_id = auth.uid(), status = 'active'
   where household_id = target.id
     and user_id is null
     and lower(email) = who;

  get diagnostics claimed = row_count;

  if claimed = 0 then
    insert into household_members (household_id, user_id, email, display_name, status)
    values (target.id, auth.uid(), who, split_part(who, '@', 1), 'active');
  end if;

  return target.id;
end;
$$;

revoke all on function public.join_household_with_code(text) from public, anon;
grant execute on function public.join_household_with_code(text) to authenticated;

-- ===========================================================================
-- Check it worked
-- ===========================================================================
--
-- Expect: household_members has NO "claim own invite" policy and an "owner
-- invites" policy mentioning 'invited'; both lock triggers present; the
-- invitation functions present.

select tablename, policyname, cmd
  from pg_policies
 where schemaname = 'public' and tablename in ('household_members', 'shared_entries')
 order by tablename, cmd, policyname;

select
  (select count(*) from pg_trigger where tgname in ('household_members_lock', 'shared_entries_lock')) as lock_triggers,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('pending_invites', 'accept_invite', 'decline_invite', 'caller_confirmed_email')) as invite_functions;
