// Apply schema.sql and supabase/migrations against a real Postgres, twice.
// Stand-in anon and authenticated roles stand in for Supabase. No secrets.
//
//   npm run test:sql
//   DATABASE_URL=postgres://postgres@localhost:5432/postgres npm run test:sql
//
// Without DATABASE_URL the script uses local peer auth: sudo -u postgres psql.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDir = join(root, 'supabase', 'migrations')
const scratch = mkdtempSync(join(tmpdir(), 'tanda-sql-'))
const adminUrl = process.env.DATABASE_URL || ''
const OLD_SCHEMA_REV = 'f7fbdc2'

const bootstrap = `
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
-- Supabase ships an empty supabase_realtime publication; mirror it so the N8 guard is meaningful.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;
`

function psqlArgs(database, tuplesOnly) {
  const args = ['-v', 'ON_ERROR_STOP=1']
  if (tuplesOnly) args.push('-tA')
  if (adminUrl) {
    // Pass host and port as flags. A bare -d name after a URI makes psql
    // ignore the URI and dial the local Unix socket.
    const url = new URL(adminUrl)
    args.push(
      '--host', url.hostname,
      '--port', url.port || '5432',
      '--username', decodeURIComponent(url.username || 'postgres'),
      '--dbname', database,
    )
    const env = { ...process.env }
    if (url.password) env.PGPASSWORD = decodeURIComponent(url.password)
    return { cmd: 'psql', args, env }
  }
  args.push('--dbname', database)
  return { cmd: 'sudo', args: ['-u', 'postgres', 'psql', ...args], env: process.env }
}

function psql(database, file) {
  const { cmd, args, env } = psqlArgs(database, false)
  execFileSync(cmd, args, { stdio: ['pipe', 'inherit', 'inherit'], input: readFileSync(file), env })
}

function psqlText(database, sql) {
  const { cmd, args, env } = psqlArgs(database, true)
  return execFileSync(cmd, args, { encoding: 'utf8', input: sql, env })
}

function recreate(name) {
  psqlText('postgres', `
    drop database if exists ${name} with (force);
    create database ${name};
  `)
  const file = join(scratch, `${name}-bootstrap.sql`)
  writeFileSync(file, bootstrap)
  psql(name, file)
}

function migrationFiles() {
  return readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort()
}

function applyFile(database, file) {
  console.log(`  ${database}: ${file}`)
  psql(database, file)
}

function applyMigrations(database, { skip = [], passes = 2 } = {}) {
  const files = migrationFiles().filter(name => !skip.includes(name))
  for (let pass = 1; pass <= passes; pass += 1) {
    console.log(`pass ${pass}`)
    for (const name of files) applyFile(database, join(migrationsDir, name))
  }
}

function assertArchiveLock(database) {
  const count = Number(psqlText(database, `
    select count(*) from pg_policies
    where schemaname = 'public' and policyname like '%when_archived';
  `).trim())
  if (count !== 10) {
    throw new Error(`${database}: expected 10 archived-cycle policies, found ${count}`)
  }
  const deadline = psqlText(database, `
    select pg_get_functiondef('public.get_member_board(text)'::regprocedure);
  `)
  if (!deadline.includes('collect_deadline') || !deadline.includes('v_cycle.timezone')) {
    throw new Error(`${database}: get_member_board is missing the cycle-timezone deadline`)
  }
  const cutoff = psqlText(database, `
    select to_char(public.collect_deadline(date '2099-06-05', 'America/Los_Angeles') at time zone 'UTC',
                   'YYYY-MM-DD HH24:MI');
  `).trim()
  if (cutoff !== '2099-06-06 01:00') {
    throw new Error(`${database}: collect_deadline should be 6 PM Pacific (01:00 UTC next day), got ${cutoff}`)
  }
  if (!deadline.includes('zelle_destination')) {
    throw new Error(`${database}: get_member_board is missing the organizer Zelle destination`)
  }
  if (!/security definer/i.test(deadline) || !deadline.includes('search_path')) {
    throw new Error(`${database}: get_member_board must stay SECURITY DEFINER with search_path`)
  }
  if (!deadline.includes("'rounds'") || !deadline.includes('recipient_first_name')) {
    throw new Error(`${database}: get_member_board is missing the rounds list`)
  }
  const grants = psqlText(database, `
    select has_function_privilege('anon', 'public.get_member_board(text)', 'execute')::text
      || has_function_privilege('authenticated', 'public.get_member_board(text)', 'execute')::text;
  `).trim()
  if (grants !== 'truetrue') {
    throw new Error(`${database}: get_member_board grants changed (${grants})`)
  }
  const boardText = psqlText(database, `
    insert into public.cycles (id, name, start_date, contribution, status, zelle_destination)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Familia Demo', '2099-06-01', 100, 'active', 'familia.demo');
    insert into public.members (id, cycle_id, slot, display_first_name, phone, access_token) values
      ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 1, 'Maria', '5550100199', 'member-token-maria1'),
      ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2, 'Rosa', '5550100102', 'member-token-rosa01');
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id) values
      ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 1, '2099-06-01', '2099-06-02', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
      ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2, '2099-07-03', '2099-07-04', 'cccccccc-cccc-cccc-cccc-cccccccccccc');
    insert into public.payments (round_id, member_id, amount)
      select r.id, m.id, 100 from public.rounds r join public.members m on m.cycle_id = r.cycle_id
      where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    select get_member_board('member-token-maria1');
  `).trim().split('\n').filter(Boolean).pop()
  const board = JSON.parse(boardText)
  const rounds = board.rounds
  if (!Array.isArray(rounds) || rounds.length !== 2) {
    throw new Error(`${database}: expected 2 rounds, got ${JSON.stringify(rounds)}`)
  }
  const keys = Object.keys(rounds[0]).sort().join(',')
  if (keys !== 'collect_date,number,payout_date,recipient_first_name') {
    throw new Error(`${database}: round keys are ${keys}`)
  }
  if (rounds[1].number !== 2 || rounds[1].payout_date !== '2099-07-04' || rounds[1].recipient_first_name !== 'Rosa') {
    throw new Error(`${database}: round payload was rewritten: ${JSON.stringify(rounds[1])}`)
  }
  const dumped = JSON.stringify(board)
  if (dumped.includes('5550100199') || dumped.includes('member-token')) {
    throw new Error(`${database}: get_member_board exposed a phone or token`)
  }
  console.log(`${database}: 10 archive policies, member board keeps Zelle, rounds, and the same grants`)
}

// Xavi skipped round 1 and Yara skipped round 2; both rounds already paid out.
// Round 3 is still ahead, so nobody owes it yet.
function assertMemberOwed(database) {
  psqlText(database, `
    do $$
    declare
      v_today date := (now() at time zone 'America/Los_Angeles')::date;
      v_cycle uuid;
      xavi uuid;
      yara uuid;
    begin
      insert into public.cycles (name, start_date, contribution, status)
      values ('Owed Demo', v_today - 21, 75, 'draft') returning id into v_cycle;
      insert into public.members (cycle_id, slot, display_first_name, phone, access_token)
      values (v_cycle, 1, 'Xavi', '5550100301', 'owed-token-xavi-0001') returning id into xavi;
      insert into public.members (cycle_id, slot, display_first_name, phone, access_token)
      values (v_cycle, 2, 'Yara', '5550100302', 'owed-token-yara-0001') returning id into yara;
      insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id) values
        (v_cycle, 1, v_today - 21, v_today - 20, yara),
        (v_cycle, 2, v_today - 7, v_today - 6, xavi),
        (v_cycle, 3, v_today + 7, v_today + 8, yara);
      insert into public.payments (round_id, member_id, amount)
        select r.id, m.id, 75 from public.rounds r join public.members m on m.cycle_id = r.cycle_id
        where r.cycle_id = v_cycle;
    end $$;
  `)
  const board = token => JSON.parse(psqlText(database, `select get_member_board('${token}');`).trim().split('\n').pop())
  const xavi = board('owed-token-xavi-0001')
  const yara = board('owed-token-yara-0001')
  if (JSON.stringify(xavi.owed.map(o => [o.round_number, Number(o.amount)])) !== '[[1,75]]') {
    throw new Error(`${database}: Xavi should owe round 1 only, got ${JSON.stringify(xavi.owed)}`)
  }
  if (Object.keys(xavi.owed[0]).sort().join(',') !== 'amount,collect_date,round_number') {
    throw new Error(`${database}: owed keys are ${Object.keys(xavi.owed[0])}`)
  }
  if (JSON.stringify(yara.owed.map(o => o.round_number)) !== '[2]') {
    throw new Error(`${database}: Yara should owe round 2 only, got ${JSON.stringify(yara.owed)}`)
  }
  for (const dumped of [JSON.stringify(xavi), JSON.stringify(yara)]) {
    if (dumped.includes('555010030') || dumped.includes('owed-token')) {
      throw new Error(`${database}: get_member_board exposed a phone or token`)
    }
  }
  psqlText(database, `
    update public.payments set paid_at = now(), source = 'manual'
    where member_id = (select id from public.members where access_token = 'owed-token-xavi-0001')
      and round_id = (select r.id from public.rounds r join public.cycles c on c.id = r.cycle_id
                      where c.name = 'Owed Demo' and r.round_number = 1);
  `)
  const cleared = board('owed-token-xavi-0001').owed
  if (cleared.length !== 0) throw new Error(`${database}: a paid round is still owed: ${JSON.stringify(cleared)}`)
  // Later checks count draft cycles.
  psqlText(database, `delete from public.cycles where name = 'Owed Demo';`)
  console.log(`${database}: member board lists owed past rounds, skips the recipient and future rounds, clears once paid`)
}

// Runs SQL that must fail. Returns psql's error text; throws if it succeeded.
function psqlFails(database, sql) {
  const { cmd, args, env } = psqlArgs(database, true)
  try {
    execFileSync(cmd, args, { encoding: 'utf8', input: sql, env, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (error) {
    return String(error.stderr || error.message)
  }
  throw new Error(`${database}: expected this SQL to fail:\n${sql}`)
}

// Fake data only. Two members, two rounds, four payments (three paid).
function importPlan({ name, dates, tokenPrefix, badPaymentSlot = null }) {
  const [collect1, payout1, collect2, payout2] = dates
  return {
    cycle: {
      name, start_date: collect1, interval_days: 14, contribution: 50, timezone: 'America/Los_Angeles',
      organizer_display_name: 'Org Demo', zelle_destination: '5550100100', archived_at: '2098-12-01T00:00:00Z',
    },
    members: [
      { slot: 1, display_first_name: 'Ana', phone: '5550100111', language_pref: 'en', access_token: `${tokenPrefix}-ana-0001` },
      { slot: 2, display_first_name: 'Beto', phone: '5550100112', language_pref: 'es', access_token: `${tokenPrefix}-beto-001` },
    ],
    rounds: [
      { round_number: 1, collect_date: collect1, payout_date: payout1, recipientSlot: 1, payout_sent: true, payout_sent_at: `${payout1}T12:00:00Z`, notes: '' },
      { round_number: 2, collect_date: collect2, payout_date: payout2, recipientSlot: 2, payout_sent: false, payout_sent_at: null, notes: '' },
    ],
    payments: [
      { roundNumber: 1, slot: 1, amount: 50, paid_at: `${collect1}T18:00:00Z`, source: 'manual' },
      { roundNumber: 1, slot: 2, amount: 50, paid_at: `${collect1}T18:00:00Z`, source: 'manual' },
      { roundNumber: 2, slot: 1, amount: 50, paid_at: `${collect2}T18:00:00Z`, source: 'manual' },
      // With badPaymentSlot set, this row points at a member that does not exist. The cycle,
      // members, and rounds are already written when the payments insert fails.
      { roundNumber: 2, slot: badPaymentSlot ?? 2, amount: 50, paid_at: null, source: null },
    ],
    reminder_templates: [
      { kind: 'friday_noon', lang: 'en', body: 'Hi {{firstName}}, collection is today.' },
      { kind: 'friday_noon', lang: 'es', body: 'Hola {{firstName}}, el cobro es hoy.' },
    ],
  }
}

const callImport = plan => `select public.import_cycle($plan$${JSON.stringify(plan)}$plan$::jsonb);`

function assertAtomicImport(database) {
  const grants = psqlText(database, `
    select has_function_privilege('anon', 'public.import_cycle(jsonb)', 'execute')::text
      || has_function_privilege('authenticated', 'public.import_cycle(jsonb)', 'execute')::text;
  `).trim()
  if (grants !== 'falsetrue') {
    throw new Error(`${database}: import_cycle should run for authenticated only, got ${grants}`)
  }

  const good = importPlan({
    name: 'Atomic Demo', dates: ['2098-01-02', '2098-01-03', '2098-01-16', '2098-01-17'], tokenPrefix: 'import-token',
  })
  const summary = JSON.parse(psqlText(database, callImport(good)).trim().split('\n').filter(Boolean).pop())
  if (summary.members !== 2 || summary.rounds !== 2 || summary.payments !== 4 || summary.paid !== 4) {
    throw new Error(`${database}: import summary was ${JSON.stringify(summary)}`)
  }
  const sources = psqlText(database, `
    select string_agg(r.round_number || ':' || m.slot || ':' || coalesce(p.source, 'none'), ',' order by r.round_number, m.slot)
    from public.payments p
    join public.rounds r on r.id = p.round_id
    join public.members m on m.id = p.member_id
    join public.cycles c on c.id = r.cycle_id
    where c.name = 'Atomic Demo';
  `).trim()
  if (sources !== '1:1:manual,1:2:manual,2:1:manual,2:2:auto_recipient') {
    throw new Error(`${database}: recipient waiver rewrote an existing payment (${sources})`)
  }
  const status = psqlText(database, `select status from public.cycles where start_date = '2098-01-02';`).trim()
  if (status !== 'archived') throw new Error(`${database}: imported cycle status is ${status}`)

  const duplicate = psqlFails(database, callImport(good))
  if (!duplicate.includes('start date already exists')) {
    throw new Error(`${database}: second import with the same start date did not fail cleanly: ${duplicate}`)
  }

  const halfway = importPlan({
    name: 'Halfway Demo', dates: ['2098-05-01', '2098-05-02', '2098-05-15', '2098-05-16'],
    tokenPrefix: 'halfway-token', badPaymentSlot: 9,
  })
  const failure = psqlFails(database, callImport(halfway))
  if (!/null value in column "member_id"/.test(failure)) {
    throw new Error(`${database}: halfway import failed for the wrong reason: ${failure}`)
  }
  const left = psqlText(database, `
    select (select count(*) from public.cycles where start_date = '2098-05-01' or name = 'Halfway Demo')
      || ',' || (select count(*) from public.members where access_token like 'halfway-token-%')
      || ',' || (select count(*) from public.rounds where collect_date in ('2098-05-01', '2098-05-15'))
      || ',' || (select count(*) from public.cycles where status = 'draft');
  `).trim()
  if (left !== '0,0,0,0') {
    throw new Error(`${database}: halfway import left rows behind (cycles,members,rounds,drafts = ${left})`)
  }
  console.log(`${database}: import_cycle is atomic: happy path archived, halfway failure left nothing`)
}

// N7: revoked links and links for cycles archived 30+ days ago return "not found".
// Fake cycles in 2097, fake tokens. Runs after assertArchiveLock, which created the
// active Familia Demo cycle with member-token-maria1 and member-token-rosa01.
function assertLinkRevokeExpiry(database) {
  const board = token => psqlText(database, `select get_member_board('${token}') is not null;`).trim()
  const notFound = token => {
    const error = psqlFails(database, `select get_member_board('${token}');`)
    if (!/not found/.test(error)) throw new Error(`${database}: ${token} failed for the wrong reason: ${error}`)
  }

  if (board('member-token-maria1') !== 't') throw new Error(`${database}: active link stopped working`)
  psqlText(database, `update public.members set token_revoked_at = now() where access_token = 'member-token-rosa01';`)
  notFound('member-token-rosa01')
  if (board('member-token-maria1') !== 't') throw new Error(`${database}: revoking Rosa broke Maria's link`)
  psqlText(database, `update public.members set token_revoked_at = null, access_token = 'member-token-rosa02' where access_token = 'member-token-rosa01';`)
  if (board('member-token-rosa02') !== 't') throw new Error(`${database}: regenerated link does not work`)
  notFound('member-token-rosa01') // the pre-reissue link stays dead

  // Reissue without revoking first (what Regenerate link does): the new link works, the old one dies.
  psqlText(database, `
    insert into public.cycles (id, name, start_date, contribution, status) values
      ('dddddddd-0000-0000-0000-000000000004', 'Reissue Demo', '2097-04-01', 10, 'draft');
    insert into public.members (cycle_id, slot, display_first_name, access_token) values
      ('dddddddd-0000-0000-0000-000000000004', 1, 'Uma', 'reissue-token-old001');
  `)
  if (board('reissue-token-old001') !== 't') throw new Error(`${database}: link did not work before reissue`)
  psqlText(database, `update public.members set access_token = 'reissue-token-new001', token_revoked_at = null where access_token = 'reissue-token-old001';`)
  if (board('reissue-token-new001') !== 't') throw new Error(`${database}: reissued link does not work`)
  notFound('reissue-token-old001')

  psqlText(database, `
    insert into public.cycles (id, name, start_date, contribution, status, archived_at) values
      ('dddddddd-0000-0000-0000-000000000001', 'Recent Archive', '2097-01-01', 10, 'archived', now() - interval '29 days'),
      ('dddddddd-0000-0000-0000-000000000002', 'Old Archive',    '2097-02-01', 10, 'archived', now() - interval '31 days'),
      ('dddddddd-0000-0000-0000-000000000003', 'Undated Archive','2097-03-01', 10, 'archived', null);
    insert into public.members (cycle_id, slot, display_first_name, access_token) values
      ('dddddddd-0000-0000-0000-000000000001', 1, 'Lia', 'expiry-token-recent1'),
      ('dddddddd-0000-0000-0000-000000000002', 1, 'Noe', 'expiry-token-old0001'),
      ('dddddddd-0000-0000-0000-000000000003', 1, 'Ivo', 'expiry-token-undated');
  `)
  if (board('expiry-token-recent1') !== 't') throw new Error(`${database}: link expired before 30 days`)
  notFound('expiry-token-old0001')
  notFound('expiry-token-undated')
  console.log(`${database}: member links revoke, regenerate, and expire 30 days after archive`)
}

// N5: swap_payout_order is atomic, and removed members drop out of the member page.
// Uses the Familia Demo cycle: Maria (member-token-maria1, slot 1) and Rosa
// (member-token-rosa02 after assertLinkRevokeExpiry, slot 2). Fake data only.
function assertSoftDeleteReorder(database) {
  const ids = `
    (select id from public.members where access_token = 'member-token-maria1') as maria,
    (select id from public.members where access_token = 'member-token-rosa02') as rosa`
  const state = () => psqlText(database, `
    select string_agg(m.display_first_name || ':' || m.slot || ':' || r.round_number, ',' order by m.display_first_name)
    from public.members m join public.rounds r on r.recipient_member_id = m.id
    where m.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  `).trim()
  const swap = `select public.swap_payout_order(maria, rosa) from (select ${ids}) x;`

  const grants = psqlText(database, `
    select has_function_privilege('anon', 'public.swap_payout_order(uuid, uuid)', 'execute')::text
      || has_function_privilege('authenticated', 'public.swap_payout_order(uuid, uuid)', 'execute')::text;
  `).trim()
  if (grants !== 'falsetrue') throw new Error(`${database}: swap_payout_order grants are ${grants}`)

  const before = state()
  if (before !== 'Maria:1:1,Rosa:2:2') throw new Error(`${database}: unexpected starting order ${before}`)
  psqlText(database, swap)
  if (state() !== 'Maria:2:2,Rosa:1:1') throw new Error(`${database}: swap did not move slots and rounds together: ${state()}`)

  // Halfway failure: the member slots are already swapped when the rounds update raises.
  psqlText(database, `
    create or replace function public.test_block_round_update() returns trigger language plpgsql as $$
    begin raise exception 'blocked for test'; end $$;
    create trigger test_block_round_update before update on public.rounds
      for each row execute function public.test_block_round_update();
  `)
  const failure = psqlFails(database, swap)
  psqlText(database, `
    drop trigger test_block_round_update on public.rounds;
    drop function public.test_block_round_update();
  `)
  if (!failure.includes('blocked for test')) throw new Error(`${database}: swap failed for the wrong reason: ${failure}`)
  if (state() !== 'Maria:2:2,Rosa:1:1') throw new Error(`${database}: failed swap left a partial change: ${state()}`)

  const otherCycle = psqlFails(database, `
    select public.swap_payout_order(
      (select id from public.members where access_token = 'member-token-maria1'),
      (select id from public.members where access_token = 'expiry-token-recent1'));
  `)
  if (!otherCycle.includes('same cycle')) throw new Error(`${database}: cross-cycle swap was not refused: ${otherCycle}`)

  psqlText(database, `update public.members set removed_at = now() where access_token = 'member-token-rosa02';`)
  const board = JSON.parse(psqlText(database, `select get_member_board('member-token-maria1');`).trim().split('\n').pop())
  if (board.progress.length !== 1 || board.progress[0].display_first_name !== 'Maria') {
    throw new Error(`${database}: removed member still in progress: ${JSON.stringify(board.progress)}`)
  }
  const rosaRound = board.rounds.find(r => r.number === 1)
  if (!rosaRound || rosaRound.recipient_first_name !== null) {
    throw new Error(`${database}: removed member's round should have no recipient name: ${JSON.stringify(board.rounds)}`)
  }
  const removed = psqlFails(database, `select get_member_board('member-token-rosa02');`)
  if (!/not found/.test(removed)) throw new Error(`${database}: removed member's link still works`)
  const kept = psqlText(database, `
    select count(*) from public.payments p join public.members m on m.id = p.member_id
    where m.access_token = 'member-token-rosa02';
  `).trim()
  psqlText(database, `update public.members set removed_at = null where access_token = 'member-token-rosa02';`)
  // Put the payout order back. Later checks use the original rounds, and the waiver follows the recipient.
  psqlText(database, swap)
  if (state() !== 'Maria:1:1,Rosa:2:2') throw new Error(`${database}: could not restore payout order: ${state()}`)
  console.log(`${database}: swap_payout_order is atomic; removed members leave progress, keep rows (${kept} payments)`)
}

// N11: payout on/after collect, collect dates rise with round number, real time zones.
// Familia Demo has rounds 1 (collects 2099-06-01) and 2 (collects 2099-07-03). Fake data only.
function assertScheduleValidation(database) {
  const cycle = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const maria = `(select id from public.members where access_token = 'member-token-maria1')`
  const mustFail = (label, sql, pattern) => {
    const error = psqlFails(database, sql)
    if (!pattern.test(error)) throw new Error(`${database}: ${label} failed for the wrong reason: ${error}`)
  }

  mustFail('payout before collect', `
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id)
    values ('${cycle}', 3, '2099-08-01', '2099-07-31', ${maria});
  `, /rounds_payout_on_or_after_collect/)
  mustFail('round 3 collecting before round 2', `
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id)
    values ('${cycle}', 3, '2099-06-15', '2099-06-16', ${maria});
  `, /out of date order/)
  mustFail('moving round 1 after round 2', `
    update public.rounds set collect_date = '2099-07-10', payout_date = '2099-07-11'
    where cycle_id = '${cycle}' and round_number = 1;
  `, /out of date order/)
  psqlText(database, `
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id)
    values ('${cycle}', 3, '2099-07-17', '2099-07-17', ${maria});
    delete from public.rounds where cycle_id = '${cycle}' and round_number = 3;
  `)

  // 011: payout dates must rise with the round number too (create, update).
  mustFail('round 3 paying out before round 2', `
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id)
    values ('${cycle}', 3, '2099-07-17', '2099-07-04', ${maria});
  `, /rounds_payout_on_or_after_collect|out of payout order/)
  mustFail('round 3 paying out on round 2 payout day', `
    insert into public.rounds (cycle_id, round_number, collect_date, payout_date, recipient_member_id)
    values ('${cycle}', 3, '2099-07-04', '2099-07-04', ${maria});
  `, /out of date order|out of payout order/)
  mustFail('moving round 1 payout after round 2 payout', `
    update public.rounds set payout_date = '2099-07-20'
    where cycle_id = '${cycle}' and round_number = 1;
  `, /out of payout order/)

  mustFail('made-up time zone', `update public.cycles set timezone = 'Mars/Olympus_Mons' where id = '${cycle}';`, /Unknown time zone/)
  mustFail('null time zone', `update public.cycles set timezone = null where id = '${cycle}';`, /Unknown time zone|null value/)
  psqlText(database, `update public.cycles set timezone = 'America/New_York' where id = '${cycle}';`)
  psqlText(database, `update public.cycles set timezone = 'America/Los_Angeles' where id = '${cycle}';`)
  console.log(`${database}: rounds stay in date order with payout on/after collect; time zones must be real`)
}

// N9: rounds and members don't have to match. An import where one member has no payment row
// in round 1 is accepted, and the member page counts only that round's payment rows.
function assertRoundsNotMembers(database) {
  const plan = importPlan({
    name: 'Uneven Demo', dates: ['2098-08-07', '2098-08-08', '2098-08-21', '2098-08-22'], tokenPrefix: 'uneven-token',
  })
  plan.payments = plan.payments.filter(p => !(p.roundNumber === 1 && p.slot === 2)) // Beto skips round 1
  const summary = JSON.parse(psqlText(database, callImport(plan)).trim().split('\n').filter(Boolean).pop())
  if (summary.members !== 2 || summary.rounds !== 2 || summary.payments !== 3) {
    throw new Error(`${database}: uneven import summary was ${JSON.stringify(summary)}`)
  }
  const board = JSON.parse(psqlText(database, `select get_member_board('uneven-token-ana-0001');`).trim().split('\n').pop())
  if (board.current_round?.round_number !== 1) throw new Error(`${database}: expected round 1, got ${JSON.stringify(board.current_round)}`)
  const names = board.progress.map(p => p.display_first_name).join(',')
  if (names !== 'Ana') throw new Error(`${database}: round 1 progress should list only Ana, got ${names}`)

  // A stray payment row linking another cycle's member to this round must not leak their name.
  psqlText(database, `
    insert into public.payments (round_id, member_id, amount)
    select r.id, (select id from public.members where access_token = 'member-token-maria1'), 10
    from public.rounds r join public.cycles c on c.id = r.cycle_id
    where c.name = 'Uneven Demo' and r.round_number = 1;
  `)
  const scoped = JSON.parse(psqlText(database, `select get_member_board('uneven-token-ana-0001');`).trim().split('\n').pop())
  const scopedNames = scoped.progress.map(p => p.display_first_name).join(',')
  if (scopedNames !== 'Ana') throw new Error(`${database}: progress leaked another cycle's member: ${scopedNames}`)
  console.log(`${database}: an uneven import is accepted and progress counts only the round's payment rows`)
}

// N9 follow-up: three members, three rounds, but Ana receives twice (rounds 2 and 3) and
// Cy never does. Round 3 is listed first so it is stored first: the old unordered
// "limit 1" would have shown Ana round 3's date instead of her next payout (round 2).
function assertUnevenRounds(database) {
  const plan = {
    cycle: {
      name: 'Twice Demo', start_date: '2098-09-04', interval_days: 14, contribution: 20,
      timezone: 'America/Los_Angeles', archived_at: '2098-12-01T00:00:00Z',
    },
    members: [
      { slot: 1, display_first_name: 'Ana', access_token: 'twice-token-ana-0001' },
      { slot: 2, display_first_name: 'Beto', access_token: 'twice-token-beto-001' },
      { slot: 3, display_first_name: 'Cy', access_token: 'twice-token-cy-00001' },
    ],
    rounds: [
      { round_number: 3, collect_date: '2098-10-02', payout_date: '2098-10-03', recipientSlot: 1 },
      { round_number: 1, collect_date: '2098-09-04', payout_date: '2098-09-05', recipientSlot: 2 },
      { round_number: 2, collect_date: '2098-09-18', payout_date: '2098-09-19', recipientSlot: 1 },
    ],
    payments: [1, 2, 3].flatMap(roundNumber => [1, 2, 3].map(slot => ({ roundNumber, slot, amount: 20 }))),
  }
  const summary = JSON.parse(psqlText(database, callImport(plan)).trim().split('\n').filter(Boolean).pop())
  if (summary.members !== 3 || summary.rounds !== 3 || summary.payments !== 9) {
    throw new Error(`${database}: uneven-recipient import summary was ${JSON.stringify(summary)}`)
  }
  const board = token => JSON.parse(psqlText(database, `select get_member_board('${token}');`).trim().split('\n').pop())
  const ana = board('twice-token-ana-0001')
  if (ana.me.payout_date !== '2098-09-19') throw new Error(`${database}: Ana's next payout should be round 2, got ${ana.me.payout_date}`)
  if (ana.rounds.map(r => `${r.number}:${r.recipient_first_name}`).join(',') !== '1:Beto,2:Ana,3:Ana') {
    throw new Error(`${database}: rounds list was ${JSON.stringify(ana.rounds)}`)
  }
  const cy = board('twice-token-cy-00001')
  if (cy.me.payout_date !== null) throw new Error(`${database}: Cy has no payout round, got ${cy.me.payout_date}`)
  if (cy.progress.length !== 3) throw new Error(`${database}: Cy's board progress should list 3 payers, got ${cy.progress.length}`)
  console.log(`${database}: a member paid out twice sees their next payout; a member with none still gets a board`)
}

// N8: an anonymous client can't receive payment or member events. Realtime postgres_changes
// only exist for tables in the supabase_realtime publication and are filtered by the
// subscriber's read access, so check both: no app table is published, and anon can't read any.
function assertNoAnonRealtime(database) {
  const published = psqlText(database, `
    select coalesce(string_agg(tablename, ','), '') from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public';
  `).trim()
  if (published) throw new Error(`${database}: tables publish realtime changes: ${published}`)

  const exposed = psqlText(database, `
    select coalesce(string_agg(c.relname, ','), '') from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and (not c.relrowsecurity or has_table_privilege('anon', c.oid, 'select'));
  `).trim()
  if (exposed) throw new Error(`${database}: anon can read, or RLS is off for: ${exposed}`)

  for (const table of ['payments', 'members', 'rounds', 'cycles']) {
    const error = psqlFails(database, `set role anon; select count(*) from public.${table};`)
    if (!/permission denied/.test(error)) throw new Error(`${database}: anon read of ${table} failed for the wrong reason: ${error}`)
  }
  console.log(`${database}: no table publishes realtime changes and anon can't read payments, members, rounds, or cycles`)
}

// Phase 4: the reminder log keeps one row per member, window, round, and mode; opt-outs need
// a real E.164 phone; signed-in non-admins see nothing. Fake data only.
function assertReminderTables(database) {
  const insert = `
    insert into public.reminder_log (cycle_id, round_id, member_id, kind, local_date, dry_run, status)
    select r.cycle_id, r.id, (select id from public.members where cycle_id = r.cycle_id and slot = 2), 'friday_noon', r.collect_date, true, 'dry_run'
    from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    on conflict (round_id, member_id, kind, dry_run) do nothing
    returning id;`
  // psql also prints the "INSERT 0 n" tag, so count only the returned ids.
  const ids = sql => psqlText(database, sql).split('\n').filter(line => /^[0-9a-f-]{36}$/.test(line.trim())).length
  const first = ids(insert)
  const second = ids(insert)
  if (first !== 1 || second !== 0) throw new Error(`${database}: reminder_log dedupe failed (${first}, ${second})`)
  const waived = ids(`
    insert into public.reminder_log (cycle_id, round_id, member_id, kind, local_date, dry_run, status)
    select r.cycle_id, r.id, r.recipient_member_id, 'friday_evening', r.collect_date, true, 'dry_run'
    from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    returning id;`)
  if (waived !== 0) throw new Error(`${database}: a reminder was stored for the recipient (${waived})`)

  const badPhone = psqlFails(database, `insert into public.sms_opt_outs (phone_e164) values ('5550100002');`)
  if (!/check constraint/.test(badPhone)) throw new Error(`${database}: a non-E.164 opt-out was accepted: ${badPhone}`)
  psqlText(database, `insert into public.sms_opt_outs (phone_e164, keyword) values ('+15550100002', 'STOP') on conflict do nothing;`)

  const seen = psqlText(database, `
    set role authenticated;
    select (select count(*) from public.reminder_log) || ',' || (select count(*) from public.sms_opt_outs);
  `).trim().split('\n').pop()
  if (seen !== '0,0') throw new Error(`${database}: a non-admin could read reminder rows (${seen})`)
  console.log(`${database}: reminder_log logs each window once; opt-outs need E.164; non-admins see neither`)
}

// Queue mode (017): channel column, queued status, and admin-only read/update.
// Uses the Familia Demo cycle from assertArchiveLock. Fake data only.
function assertReminderQueue(database) {
  const insert = `
    insert into public.reminder_log (cycle_id, round_id, member_id, kind, local_date, dry_run, status, channel)
    select r.cycle_id, r.id, (select id from public.members where cycle_id = r.cycle_id and slot = 2), 'friday_evening', r.collect_date, false, 'queued', 'queue'
    from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    on conflict (round_id, member_id, kind, dry_run) do nothing
    returning id;`
  const ids = sql => psqlText(database, sql).split('\n').filter(line => /^[0-9a-f-]{36}$/.test(line.trim()))
  const first = ids(insert)
  const second = ids(insert)
  if (first.length !== 1 || second.length !== 0) {
    throw new Error(`${database}: queued reminder dedupe failed (${first.length}, ${second.length})`)
  }
  const id = first[0].trim()

  const columns = psqlText(database, `
    select (select count(*) from information_schema.columns
              where table_schema = 'public' and table_name = 'reminder_log' and column_name = 'channel')
      || ',' || (select count(*) from information_schema.columns
              where table_schema = 'public' and table_name = 'reminder_settings' and column_name = 'channel');
  `).trim()
  if (columns !== '1,1') throw new Error(`${database}: channel columns missing (${columns})`)

  const badStatus = psqlFails(database, `
    insert into public.reminder_log (cycle_id, round_id, member_id, kind, local_date, dry_run, status, channel)
    select r.cycle_id, r.id, (select id from public.members where cycle_id = r.cycle_id and slot = 2), 'thursday_all', r.collect_date, false, 'banana', 'queue'
    from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1;
  `)
  if (!/check constraint/.test(badStatus)) throw new Error(`${database}: a bad reminder status was stored: ${badStatus}`)
  const badChannel = psqlFails(database, `
    insert into public.reminder_log (cycle_id, round_id, member_id, kind, local_date, dry_run, status, channel)
    select r.cycle_id, r.id, (select id from public.members where cycle_id = r.cycle_id and slot = 2), 'thursday_all', r.collect_date, false, 'queued', 'sms'
    from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1;
  `)
  if (!/check constraint/.test(badChannel)) throw new Error(`${database}: a bad reminder channel was stored: ${badChannel}`)

  const seen = psqlText(database, `
    set role authenticated;
    select count(*) from public.reminder_log;
  `).trim().split('\n').pop()
  if (seen !== '0') throw new Error(`${database}: a non-admin could read reminder_log (${seen})`)

  const updated = psqlText(database, `
    set role authenticated;
    with upd as (
      update public.reminder_log set status = 'sent' where id = '${id}' returning id
    )
    select count(*) from upd;
  `).trim().split('\n').pop()
  if (updated !== '0') throw new Error(`${database}: a non-admin updated reminder_log (${updated})`)
  const stillQueued = psqlText(database, `select status from public.reminder_log where id = '${id}';`).trim()
  if (stillQueued !== 'queued') throw new Error(`${database}: reminder status changed to ${stillQueued}`)

  const denied = psqlFails(database, `
    set role authenticated;
    select public.set_reminder_log_status('${id}', 'sent');
  `)
  if (!/not allowed/.test(denied)) throw new Error(`${database}: non-admin status change failed for the wrong reason: ${denied}`)
  const deniedEnqueue = psqlFails(database, `
    set role authenticated;
    select public.enqueue_reminders('[]'::jsonb);
  `)
  if (!/not allowed/.test(deniedEnqueue)) throw new Error(`${database}: non-admin enqueue failed for the wrong reason: ${deniedEnqueue}`)

  const defs = psqlText(database, `
    select pg_get_functiondef('public.set_reminder_log_status(uuid, text)'::regprocedure)
      || pg_get_functiondef('public.enqueue_reminders(jsonb)'::regprocedure);
  `)
  if (!/security definer/i.test(defs) || !/search_path/i.test(defs)) {
    throw new Error(`${database}: reminder RPCs must be security definer with search_path`)
  }
  const grants = psqlText(database, `
    select has_function_privilege('anon', 'public.enqueue_reminders(jsonb)', 'execute')::text
      || has_function_privilege('authenticated', 'public.enqueue_reminders(jsonb)', 'execute')::text
      || has_function_privilege('anon', 'public.set_reminder_log_status(uuid, text)', 'execute')::text
      || has_function_privilege('authenticated', 'public.set_reminder_log_status(uuid, text)', 'execute')::text;
  `).trim()
  if (grants !== 'falsetruefalsetrue') throw new Error(`${database}: reminder RPC grants are ${grants}`)

  const marked = psqlText(database, `
    insert into auth.users (id) values ('11111111-1111-1111-1111-111111111111') on conflict do nothing;
    insert into public.admins (user_id, email)
    values ('11111111-1111-1111-1111-111111111111', 'admin@example.com')
    on conflict (user_id) do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $$
      select '11111111-1111-1111-1111-111111111111'::uuid $$;
    set role authenticated;
    select public.set_reminder_log_status('${id}'::uuid, 'sent');
    select public.enqueue_reminders((
      select jsonb_build_array(jsonb_build_object(
        'cycle_id', r.cycle_id, 'round_id', r.id, 'member_id', (select id from public.members where cycle_id = r.cycle_id and slot = 2),
        'kind', 'thursday_all', 'local_date', r.collect_date))
      from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    ));
    select public.enqueue_reminders((
      select jsonb_build_array(jsonb_build_object(
        'cycle_id', r.cycle_id, 'round_id', r.id, 'member_id', (select id from public.members where cycle_id = r.cycle_id and slot = 2),
        'kind', 'thursday_all', 'local_date', r.collect_date))
      from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    ));
    select public.enqueue_reminders((
      select jsonb_build_array(jsonb_build_object(
        'cycle_id', r.cycle_id, 'round_id', r.id, 'member_id', r.recipient_member_id,
        'kind', 'friday_noon', 'local_date', r.collect_date))
      from public.rounds r where r.cycle_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.round_number = 1
    ));
  `).trim().split('\n').filter(line => line.trim() !== '')
  const enqueued = marked.filter(line => /^\d+$/.test(line.trim())).map(line => line.trim())
  if (enqueued.join(',') !== '1,0,0') throw new Error(`${database}: admin enqueue dedupe returned ${enqueued.join(',')}`)
  psqlText(database, `
    reset role;
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  `)
  const status = psqlText(database, `select status from public.reminder_log where id = '${id}';`).trim()
  if (status !== 'sent') throw new Error(`${database}: admin could not mark a reminder sent (${status})`)
  console.log(`${database}: reminder queue dedupes; non-admins cannot read or update; admins can mark sent`)
}

// Phase 5: a detected Zelle payment only becomes paid through confirm_zelle_match, which is
// all-or-nothing. Uses Familia Demo (Maria and Rosa, payment rows in both rounds). Fake data only.
function assertZelleConfirm(database) {
  const cycle = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const maria = `(select id from public.members where access_token = 'member-token-maria1')`
  const round1 = `(select id from public.rounds where cycle_id = '${cycle}' and round_number = 1)`
  const mustFail = (label, sql, pattern) => {
    const error = psqlFails(database, sql)
    if (!pattern.test(error)) throw new Error(`${database}: ${label} failed for the wrong reason: ${error}`)
  }

  const grants = psqlText(database, `
    select has_function_privilege('anon', 'public.confirm_zelle_match(uuid, uuid, uuid)', 'execute')::text
      || has_function_privilege('authenticated', 'public.confirm_zelle_match(uuid, uuid, uuid)', 'execute')::text
      || ',' || (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname = 'confirm_zelle_match');
  `).trim()
  if (grants !== 'falsetrue,1') throw new Error(`${database}: confirm_zelle_match grants are ${grants}`)

  const paymentSnap = () => psqlText(database, `
    select coalesce(string_agg(coalesce(p.source, 'none') || ':' || coalesce(p.paid_at::text, 'unpaid'), ',' order by m.slot), '')
    from public.payments p
    join public.members m on m.id = p.member_id
    where p.round_id = ${round1};
  `).trim()
  const beforeReview = paymentSnap()
  psqlText(database, `
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, received_at, sender_name, amount, raw_subject, suggested_member_id, match_reason)
    values ('eeeeeeee-0000-0000-0000-000000000001', '${cycle}', ${round1}, 'gmail-fake-001', '2099-06-01T19:00:00Z',
            'Maria Demo', 100, 'Maria Demo sent you $100.00', ${maria}, 'first_name');
  `)
  mustFail('queueing the same email twice', `
    insert into public.pending_review (cycle_id, gmail_message_id, sender_name) values ('${cycle}', 'gmail-fake-001', 'Maria Demo');
  `, /pending_review_gmail_message_id/)

  if (paymentSnap() !== beforeReview) throw new Error(`${database}: queueing a review changed payments`)

  psqlText(database, `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000001', ${maria});`)
  const after = psqlText(database, `
    select (select string_agg(p.source || '@' || to_char(p.paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI'), ',')
              from public.payments p where p.round_id = ${round1} and p.paid_at is not null)
      || '|' || (select status from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000001')
      || '|' || (select count(*) from public.payer_aliases where member_id = ${maria} and alias_name = 'Maria Demo');
  `).trim()
  if (after !== 'auto@2099-06-01T19:00|matched|1') throw new Error(`${database}: confirm result was ${after}`)
  const pot = psqlText(database, `
    select coalesce(sum(p.amount) filter (where p.member_id is distinct from r.recipient_member_id and p.paid_at is not null), 0)
    from public.payments p
    join public.rounds r on r.id = p.round_id
    where r.id = ${round1};
  `).trim()
  if (pot !== '0') throw new Error(`${database}: recipient Zelle was counted in the pot (${pot})`)

  mustFail('matching the same item twice', `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000001', ${maria});`, /already handled/)
  psqlText(database, `
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, sender_name, amount)
    values ('eeeeeeee-0000-0000-0000-000000000002', '${cycle}', ${round1}, 'gmail-fake-002', 'Tess Demo', 100);
    insert into public.members (cycle_id, slot, display_first_name, access_token)
    values ('${cycle}', 99, 'Tess', 'zelle-token-tess-001');
  `)
  mustFail('matching someone from another cycle', `
    select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000002',
      (select id from public.members where access_token = 'expiry-token-recent1'));
  `, /not in this cycle/)
  // Tess has no payment row in round 1: the whole confirm must roll back.
  mustFail('matching a member with no payment row', `
    select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000002',
      (select id from public.members where access_token = 'zelle-token-tess-001'));
  `, /no payment for this round/)
  const untouched = psqlText(database, `
    select (select status from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000002')
      || '|' || (select count(*) from public.payer_aliases a join public.members m on m.id = a.member_id where m.access_token = 'zelle-token-tess-001');
  `).trim()
  if (untouched !== 'pending|0') throw new Error(`${database}: a failed confirm left changes: ${untouched}`)

  // Security review follow-ups: exact amount only, a round from this cycle only, and a payment
  // already marked by hand keeps its manual source.
  const rosa = `(select id from public.members where access_token = 'member-token-rosa02')`
  const round2 = `(select id from public.rounds where cycle_id = '${cycle}' and round_number = 2)`
  psqlText(database, `
    update public.payments set paid_at = '2099-07-03T17:00:00Z', source = 'manual' where round_id = ${round2} and member_id = ${rosa};
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, received_at, sender_name, amount) values
      ('eeeeeeee-0000-0000-0000-000000000003', '${cycle}', ${round1}, 'gmail-fake-003', '2099-06-01T20:00:00Z', 'Rosa Demo', 50),
      ('eeeeeeee-0000-0000-0000-000000000004', '${cycle}', ${round2}, 'gmail-fake-004', '2099-07-03T20:00:00Z', 'Rosa Demo', 100),
      ('eeeeeeee-0000-0000-0000-000000000005', '${cycle}', (select id from public.rounds where cycle_id <> '${cycle}' limit 1),
       'gmail-fake-005', '2099-07-03T20:00:00Z', 'Rosa Demo', 100);
  `)
  mustFail('matching a different amount', `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000003', ${rosa});`, /does not match/)
  mustFail('matching a round from another cycle', `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000005', ${rosa});`, /no round in its cycle/)
  psqlText(database, `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000004', ${rosa});`)
  const kept = psqlText(database, `
    select (select source || '@' || to_char(paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') from public.payments where round_id = ${round2} and member_id = ${rosa})
      || '|' || (select status from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000003')
      || '|' || (select coalesce(paid_at::text, 'unpaid') from public.payments where round_id = ${round1} and member_id = ${rosa});
  `).trim()
  if (kept !== 'manual@2099-07-03T17:00|pending|unpaid') throw new Error(`${database}: amount/manual checks gave ${kept}`)

  // The admin's round replaces the one the scan stored. Maria's round 2 is still unpaid.
  psqlText(database, `
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, received_at, sender_name, amount, round_timing)
    values ('eeeeeeee-0000-0000-0000-000000000006', '${cycle}', ${round1}, 'gmail-fake-006', '2099-07-03T19:00:00Z',
            'Maria Demo', 100, 'late');
  `)
  psqlText(database, `select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000006', ${maria}, ${round2});`)
  const moved = psqlText(database, `
    select (select (round_id = ${round2})::text from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000006')
      || '|' || (select source from public.payments where round_id = ${round2} and member_id = ${maria} and paid_at is not null)
      || '|' || (select count(*) from public.payments where round_id = ${round1} and member_id = ${maria} and source = 'auto');
  `).trim()
  if (moved !== 'true|auto|1') throw new Error(`${database}: chosen round was not applied (${moved})`)

  psqlText(database, `
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, sender_name, amount)
    values ('eeeeeeee-0000-0000-0000-000000000007', '${cycle}', ${round1}, 'gmail-fake-007', 'Maria Demo', 100);
  `)
  mustFail('choosing a round from another cycle', `
    select public.confirm_zelle_match('eeeeeeee-0000-0000-0000-000000000007', ${maria},
      (select id from public.rounds where cycle_id <> '${cycle}' limit 1));
  `, /not in this cycle/)
  const stayed = psqlText(database, `select status from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000007';`).trim()
  if (stayed !== 'pending') throw new Error(`${database}: a rejected round choice changed the review (${stayed})`)

  const badTiming = psqlFails(database, `update public.pending_review set round_timing = 'nope' where id = 'eeeeeeee-0000-0000-0000-000000000007';`)
  if (!/check constraint/.test(badTiming)) throw new Error(`${database}: a bad round_timing was stored: ${badTiming}`)
  psqlText(database, `
    update public.pending_review
    set round_timing = 'late', dismiss_reason = 'partial', status = 'ignored'
    where id = 'eeeeeeee-0000-0000-0000-000000000007';
  `)
  const noted = psqlText(database, `
    select round_timing || '|' || dismiss_reason || '|' || status
    from public.pending_review where id = 'eeeeeeee-0000-0000-0000-000000000007';
  `).trim()
  if (noted !== 'late|partial|ignored') throw new Error(`${database}: timing/dismiss reason was ${noted}`)

  console.log(`${database}: confirm_zelle_match pays only the chosen member, once, at the exact amount, for the round the admin picked`)
}

// Migration 016: an archived cycle refuses Match before any payment write, and an admin
// cannot dismiss a review or edit payer aliases. Viewing the cycle and unarchiving it stay
// allowed. Uses Familia Demo after assertZelleConfirm. Fake names only.
function assertArchivedZelleLock(database) {
  const cycle = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const rosa = `(select id from public.members where access_token = 'member-token-rosa02')`
  const round1 = `(select id from public.rounds where cycle_id = '${cycle}' and round_number = 1)`
  const review = 'eeeeeeee-0000-0000-0000-000000000008'
  const mustFail = (label, sql, pattern) => {
    const error = psqlFails(database, sql)
    if (!pattern.test(error)) throw new Error(`${database}: ${label} failed for the wrong reason: ${error}`)
  }

  const before = psqlText(database, `
    select coalesce(paid_at::text, 'unpaid') from public.payments
    where round_id = ${round1} and member_id = ${rosa};
  `).trim()
  if (before !== 'unpaid') throw new Error(`${database}: Rosa's round 1 was already paid (${before})`)

  psqlText(database, `
    insert into public.pending_review (id, cycle_id, round_id, gmail_message_id, received_at, sender_name, amount, email_from)
    values ('${review}', '${cycle}', ${round1}, 'gmail-fake-008', '2099-06-01T21:00:00Z', 'Rosa Queued', 100, 'alerts@bank.example');
    insert into auth.users (id) values ('ffffffff-0000-0000-0000-0000000000a1') on conflict do nothing;
    insert into public.admins (user_id, email)
    values ('ffffffff-0000-0000-0000-0000000000a1', 'admin@example.com')
    on conflict (user_id) do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $$
      select 'ffffffff-0000-0000-0000-0000000000a1'::uuid
    $$;
  `)

  // While the cycle is active, the same admin can update a review and save an alias.
  psqlText(database, `
    set role authenticated;
    update public.pending_review set email_from = 'alerts@notify.bank.example' where id = '${review}';
    insert into public.payer_aliases (member_id, alias_name) values (${rosa}, 'Rosa Bank');
  `)

  psqlText(database, `
    create or replace function public.test_payment_touch() returns trigger language plpgsql as $$
    begin
      raise exception 'payment was touched';
    end $$;
    create trigger test_payment_touch before update on public.payments
      for each row execute function public.test_payment_touch();
    update public.cycles set status = 'archived' where id = '${cycle}';
  `)

  mustFail('matching a payment on an archived cycle', `
    select public.confirm_zelle_match('${review}', ${rosa}, ${round1});
  `, /cycle is archived/)
  const untouched = psqlText(database, `
    select (select coalesce(paid_at::text, 'unpaid') from public.payments where round_id = ${round1} and member_id = ${rosa})
      || '|' || (select status || '|' || round_id::text from public.pending_review where id = '${review}')
      || '|' || (select count(*) from public.payer_aliases where member_id = ${rosa} and alias_name = 'Rosa Queued');
  `).trim()
  const roundId = psqlText(database, `select ${round1};`).trim()
  if (untouched !== `unpaid|pending|${roundId}|0`) {
    throw new Error(`${database}: archived Match changed rows (${untouched})`)
  }

  mustFail('dismissing a review on an archived cycle', `
    set role authenticated;
    update public.pending_review set status = 'ignored', dismiss_reason = 'not tanda' where id = '${review}';
  `, /row-level security policy .*for table "pending_review"/)
  mustFail('updating a payer alias on an archived cycle', `
    set role authenticated;
    update public.payer_aliases set alias_name = 'Rosa Renamed' where member_id = ${rosa} and alias_name = 'Rosa Bank';
  `, /row-level security policy .*for table "payer_aliases"/)
  mustFail('inserting a payer alias on an archived cycle', `
    set role authenticated;
    insert into public.payer_aliases (member_id, alias_name) values (${rosa}, 'Rosa Other');
  `, /row-level security policy .*for table "payer_aliases"/)

  const deleted = psqlText(database, `
    set role authenticated;
    with gone as (
      delete from public.payer_aliases
      where member_id = ${rosa} and alias_name = 'Rosa Bank'
      returning 1
    )
    select count(*) from gone;
  `).trim().split('\n').filter(Boolean).pop()
  if (deleted !== '0') throw new Error(`${database}: delete removed ${deleted} alias rows on an archived cycle`)

  const visible = psqlText(database, `
    set role authenticated;
    select (select status from public.cycles where id = '${cycle}')
      || '|' || (select status from public.pending_review where id = '${review}')
      || '|' || (select count(*) from public.payer_aliases where member_id = ${rosa} and alias_name = 'Rosa Bank');
  `).trim().split('\n').filter(Boolean).pop()
  if (visible !== 'archived|pending|1') {
    throw new Error(`${database}: archived cycle was hidden or a write slipped through (${visible})`)
  }

  const reopened = psqlText(database, `
    set role authenticated;
    update public.cycles set status = 'active' where id = '${cycle}';
    select status from public.cycles where id = '${cycle}';
  `).trim().split('\n').filter(Boolean).pop()
  if (reopened !== 'active') throw new Error(`${database}: unarchive did not stick (${reopened})`)

  psqlText(database, `
    drop trigger test_payment_touch on public.payments;
    drop function public.test_payment_touch();
    set role authenticated;
    update public.pending_review set dismiss_reason = 'kept' where id = '${review}';
  `)
  psqlText(database, `select public.confirm_zelle_match('${review}', ${rosa});`)
  const paid = psqlText(database, `
    select source from public.payments where round_id = ${round1} and member_id = ${rosa} and paid_at is not null;
  `).trim()
  if (paid !== 'auto') throw new Error(`${database}: Match after unarchive did not pay (${paid})`)

  psqlText(database, `
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  `)
  console.log(`${database}: archived Match, dismiss, and aliases are blocked; the cycle can still be viewed and unarchived`)
}

// Columns, the gmail id index, confirm_zelle_match, and the archive policies for these
// tables. schema.sql alone and both migrated databases should describe the same objects.
function zelleCatalog(database) {
  const rows = psqlText(database, `
    select kind || '|' || detail from (
      select 10 as ord, a.attnum as sub, 'column' as kind,
        a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull
          || '|' || coalesce(pg_get_expr(ad.adbin, ad.adrelid), '') as detail
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum
      where n.nspname = 'public' and c.relname = 'pending_review'
        and a.attnum > 0 and not a.attisdropped
      union all
      select 20, 0, 'index', indexname || '|' || indexdef
      from pg_indexes
      where schemaname = 'public' and tablename = 'pending_review'
      union all
      select 30, 0, 'constraint', conname || '|' || pg_get_constraintdef(oid)
      from pg_constraint
      where conrelid = 'public.pending_review'::regclass
      union all
      select 40, 0, 'policy', tablename || '|' || policyname || '|' || permissive || '|' || roles::text
        || '|' || cmd || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '')
      from pg_policies
      where schemaname = 'public' and tablename in ('pending_review', 'payer_aliases')
      union all
      select 50, 0, 'routine',
        p.proname || '|' || pg_get_function_identity_arguments(p.oid) || '|' || p.prosecdef::text
          || '|' || coalesce(p.proconfig::text, '') || '|' || coalesce(p.proacl::text, '')
          || '|' || (
            select count(*) from pg_proc q
            join pg_namespace nq on nq.oid = q.pronamespace
            where nq.nspname = 'public' and q.proname = 'confirm_zelle_match'
          )::text
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'confirm_zelle_match'
    ) s
    order by ord, sub, detail;
  `).trim()
  const fn = psqlText(database, `
    select pg_get_functiondef('public.confirm_zelle_match(uuid,uuid,uuid)'::regprocedure);
  `).trim()
  return `${rows}\n-- function --\n${fn}\n`
}

// N1/N2: auto_recipient cannot be stored on anyone but the recipient, and a real
// payment on the recipient survives a change of who receives.
function assertRecipientGuards(database) {
  const cycle = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const rosa = `(select id from public.members where access_token = 'member-token-rosa02')`
  const maria = `(select id from public.members where access_token = 'member-token-maria1')`
  const round1 = `(select id from public.rounds where cycle_id = '${cycle}' and round_number = 1)`

  const rejected = psqlFails(database, `
    update public.payments set source = 'auto_recipient'
    where round_id = ${round1} and member_id = ${rosa};
  `)
  if (!/only for the round recipient/.test(rejected)) {
    throw new Error(`${database}: auto_recipient on a non-recipient failed for the wrong reason: ${rejected}`)
  }

  psqlText(database, `
    update public.payments
       set paid_at = '2099-06-01T18:00:00Z', source = 'bot'
     where round_id = ${round1} and member_id = ${rosa};
    update public.rounds set recipient_member_id = ${rosa} where id = ${round1};
    update public.rounds set recipient_member_id = ${maria} where id = ${round1};
  `)
  const kept = psqlText(database, `
    select source || '|' || to_char(paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
    from public.payments where round_id = ${round1} and member_id = ${rosa};
  `).trim()
  if (kept !== 'bot|2099-06-01T18:00:00') {
    throw new Error(`${database}: changing the recipient cleared a real payment (${kept})`)
  }
  console.log(`${database}: auto_recipient is only the waiver; a real payment stays when the recipient changes`)
}

// schema.sql and both migrated databases must describe the same recipient-waiver objects.
function recipientWaiverCatalog(database) {
  return psqlText(database, `
    select kind || '|' || detail from (
      select 10 as ord, 'constraint' as kind, pg_get_constraintdef(c.oid) as detail
      from pg_constraint c
      where c.conrelid = 'public.payments'::regclass and c.contype = 'c'
        and pg_get_constraintdef(c.oid) like '%source%'
      union all
      select 20, 'trigger', pg_get_triggerdef(t.oid)
      from pg_trigger t
      join pg_class rel on rel.oid = t.tgrelid
      join pg_namespace n on n.oid = rel.relnamespace
      where n.nspname = 'public' and not t.tgisinternal
        and t.tgname in (
          'payments_settle_recipient', 'rounds_resettle_recipient', 'reminder_log_skip_recipient'
        )
      union all
      select 30, 'routine', pg_get_functiondef(p.oid)
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in (
        'settle_recipient_payment', 'resettle_round_recipient', 'skip_recipient_reminder',
        'get_member_board', 'collect_cutoff', 'collect_deadline', 'enqueue_reminders', 'bot_round_status', 'bot_mark_paid',
        'confirm_zelle_match'
      )
    ) s
    order by ord, detail;
  `).trim()
}

function assertRecipientWaiverMatch(schemaOnly, migratedFresh, migratedLegacy) {
  const base = recipientWaiverCatalog(schemaOnly)
  const freshCat = recipientWaiverCatalog(migratedFresh)
  const legacyCat = recipientWaiverCatalog(migratedLegacy)
  if (base !== freshCat || base !== legacyCat) {
    const clip = text => text.split('\n').slice(0, 30).join('\n')
    throw new Error(
      'recipient waiver functions, triggers, or payments source check differ\n'
      + `--- schema.sql only ---\n${clip(base)}\n--- fresh + migrations ---\n${clip(freshCat)}\n--- legacy + migrations ---\n${clip(legacyCat)}`,
    )
  }
  if (!base.includes('auto_recipient') || !base.includes('payments_settle_recipient')) {
    throw new Error('recipient waiver catalog is missing the source check or the payment trigger')
  }
  console.log('schema.sql matches migrations-in-order for the recipient waiver')
}

function assertZelleCatalogMatch(schemaOnly, migratedFresh, migratedLegacy) {
  const base = zelleCatalog(schemaOnly)
  const freshCat = zelleCatalog(migratedFresh)
  const legacyCat = zelleCatalog(migratedLegacy)
  if (base !== freshCat || base !== legacyCat) {
    const clip = text => text.split('\n').slice(0, 40).join('\n')
    throw new Error(
      'pending_review / confirm_zelle_match differ between schema.sql and migrations-in-order\n'
      + `--- schema.sql only ---\n${clip(base)}\n--- fresh + migrations ---\n${clip(freshCat)}\n--- legacy + migrations ---\n${clip(legacyCat)}`,
    )
  }
  console.log('schema.sql matches migrations-in-order for pending_review, confirm_zelle_match, and the archive policies')
}

const fresh = 'tanda_sql_fresh'
const legacy = 'tanda_sql_legacy'

console.log('a) fresh schema.sql, then every migration twice')
// Organizer v2 (migration 018): a Grokbot key reads the active round and marks payments,
// nothing else. Keys are stored hashed; only an admin makes or revokes one.
function assertBotKeys(database) {
  const last = text => text.trim().split('\n').filter(Boolean).pop()
  const linkCol = psqlText(database, `
    select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'members' and column_name = 'link_sent_at';
  `).trim()
  if (linkCol !== '1') throw new Error(`${database}: members.link_sent_at is missing`)

  const notAdmin = psqlFails(database, 'set role authenticated; select public.create_bot_key();')
  if (!/not allowed/.test(notAdmin)) throw new Error(`${database}: non-admin create_bot_key failed for the wrong reason: ${notAdmin}`)
  const anonCreate = psqlFails(database, 'set role anon; select public.create_bot_key();')
  if (!/permission denied/.test(anonCreate)) throw new Error(`${database}: anon could reach create_bot_key: ${anonCreate}`)
  const helper = psqlFails(database, "set role anon; select public.bot_key_ok('x');")
  if (!/permission denied/.test(helper)) throw new Error(`${database}: anon could call bot_key_ok: ${helper}`)
  const fake = psqlFails(database, `set role anon; select public.bot_round_status('tbk_${'0'.repeat(64)}');`)
  if (!/not allowed/.test(fake)) throw new Error(`${database}: a made-up key was not refused: ${fake}`)

  // An admin makes a key (rolled back afterwards so other checks see no admin).
  const made = psqlText(database, `
    begin;
    create or replace function auth.uid() returns uuid language sql stable as $f$ select 'bbbbbbbb-0000-0000-0000-00000000b07b'::uuid $f$;
    insert into auth.users (id) values ('bbbbbbbb-0000-0000-0000-00000000b07b') on conflict do nothing;
    insert into public.admins (user_id) values ('bbbbbbbb-0000-0000-0000-00000000b07b') on conflict do nothing;
    select public.create_bot_key();
    rollback;
  `).split('\n').find(line => line.startsWith('tbk_')) || ''
  if (!/^tbk_[0-9a-f]{64}$/.test(made)) throw new Error(`${database}: create_bot_key did not return a key`)

  // A key that exists (inserted by hash) works for anon; the plain key is never stored.
  const key = `tbk_${'7'.repeat(64)}`
  psqlText(database, `
    update public.bot_keys set revoked_at = now() where revoked_at is null;
    insert into public.bot_keys (key_hash) values (encode(digest('${key}', 'sha256'), 'hex'));
  `)
  const stored = psqlText(database, `select count(*) from public.bot_keys where key_hash = '${key}';`).trim()
  if (stored !== '0') throw new Error(`${database}: a plain key was stored`)
  const hidden = last(psqlText(database, 'set role authenticated; select count(*) from public.bot_keys;'))
  if (hidden !== '0') throw new Error(`${database}: a non-admin could read bot_keys (${hidden})`)

  const status = JSON.parse(last(psqlText(database, `set role anon; select public.bot_round_status('${key}');`)))
  if (!status.cycle || !status.round || !Array.isArray(status.members) || status.members.length === 0) {
    throw new Error(`${database}: bot_round_status returned ${JSON.stringify(status)}`)
  }
  const dumped = JSON.stringify(status)
  if (/"phone"/.test(dumped) || dumped.includes('5550100199') || dumped.includes('5550100102')) {
    throw new Error(`${database}: bot_round_status included a phone number`)
  }
  for (const member of status.members) {
    const keys = Object.keys(member).sort().join(',')
    if (keys !== 'amount,first_name,is_recipient,language,paid,slot') {
      throw new Error(`${database}: bot member keys are ${keys}`)
    }
    if (!member.first_name || typeof member.paid !== 'boolean' || member.amount == null) {
      throw new Error(`${database}: bot member is missing a name, paid flag, or amount`)
    }
  }
  const recipient = status.members.find(member => member.is_recipient)
  const others = status.members.filter(member => !member.is_recipient)
  const owed = others.reduce((sum, member) => sum + Number(member.amount), 0)
  const collected = others.filter(member => member.paid).reduce((sum, member) => sum + Number(member.amount), 0)
  if (!recipient || recipient.paid !== true || Number(recipient.amount) !== 0) {
    throw new Error(`${database}: recipient should be settled with no amount: ${JSON.stringify(recipient)}`)
  }
  if (Number(status.round.pot) !== owed || Number(status.round.collected) !== collected) {
    throw new Error(`${database}: pot/collected were ${status.round.pot}/${status.round.collected}, expected ${owed}/${collected}`)
  }
  if (Number(status.round.paid_count) !== status.members.filter(member => member.paid).length
      || Number(status.round.member_count) !== status.members.length) {
    throw new Error(`${database}: paid_count ${status.round.paid_count} of ${status.round.member_count}`)
  }
  if (status.round.number == null) throw new Error(`${database}: bot_round_status is missing the round`)
  const target = status.members.find(m => !m.is_recipient)
  if (!target) throw new Error(`${database}: bot mark test needs someone who is not receiving`)
  const ignored = JSON.parse(last(psqlText(database, `set role anon; select public.bot_mark_paid('${key}', ${recipient.slot}, false);`)))
  if (!ignored.members.find(m => m.slot === recipient.slot).paid) {
    throw new Error(`${database}: bot_mark_paid cleared the recipient`)
  }
  const recorded = JSON.parse(last(psqlText(database, `
    set role anon;
    select public.bot_mark_paid('${key}', ${recipient.slot}, true, null, '2099-06-01T17:30:00Z');
  `)))
  const recordedRecipient = recorded.members.find(m => m.slot === recipient.slot)
  const recordedSource = psqlText(database, `
    select p.source || '|' || to_char(p.paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
    from public.payments p
    join public.members m on m.id = p.member_id
    join public.rounds r on r.id = p.round_id
    where m.slot = ${recipient.slot} and r.round_number = ${status.round.number}
      and m.cycle_id = (select id from public.cycles where status = 'active' order by start_date desc limit 1);
  `).trim()
  if (recordedSource !== 'bot|2099-06-01T17:30:00' || !recordedRecipient.paid || Number(recordedRecipient.amount) !== 0) {
    throw new Error(`${database}: recipient bot payment was swallowed (${recordedSource}, ${JSON.stringify(recordedRecipient)})`)
  }
  if (Number(recorded.round.collected) !== collected) {
    throw new Error(`${database}: recipient bot payment changed collected to ${recorded.round.collected}`)
  }
  const marked = JSON.parse(last(psqlText(database, `set role anon; select public.bot_mark_paid('${key}', ${target.slot});`)))
  if (!marked.members.find(m => m.slot === target.slot).paid) throw new Error(`${database}: bot_mark_paid did not mark slot ${target.slot}`)
  const source = psqlText(database, `
    select p.source from public.payments p join public.members m on m.id = p.member_id
    join public.rounds r on r.id = p.round_id
    where m.slot = ${target.slot} and r.cycle_id = m.cycle_id and r.round_number = ${status.round.number}
      and m.cycle_id = (select id from public.cycles where status = 'active' order by start_date desc limit 1);
  `).trim()
  if (source !== 'bot') throw new Error(`${database}: bot payment source is ${source}`)
  const undone = JSON.parse(last(psqlText(database, `set role anon; select public.bot_mark_paid('${key}', ${target.slot}, false);`)))
  if (undone.members.find(m => m.slot === target.slot).paid) throw new Error(`${database}: bot_mark_paid could not undo`)
  const stamped = last(psqlText(database, `
    select public.bot_mark_paid('${key}', ${target.slot}, true, null, '2099-06-01T17:30:00Z');
    select p.source || '|' || to_char(p.paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
    from public.payments p
    join public.members m on m.id = p.member_id
    join public.rounds r on r.id = p.round_id
    where m.slot = ${target.slot} and r.round_number = ${status.round.number}
      and m.cycle_id = (select id from public.cycles where status = 'active' order by start_date desc limit 1);
  `))
  if (stamped !== 'bot|2099-06-01T17:30:00') throw new Error(`${database}: paid_at was ${stamped}`)
  const defs = psqlText(database, `
    select pg_get_functiondef('public.bot_round_status(text,integer)'::regprocedure)
      || pg_get_functiondef('public.bot_mark_paid(text,integer,boolean,integer,timestamptz)'::regprocedure);
  `)
  const paths = defs.match(/search_path to [^\n]+/gi) || []
  if (!/security definer/i.test(defs) || paths.length < 2 || paths.some(path => /extensions/i.test(path) || !/'public'/i.test(path))) {
    throw new Error(`${database}: bot read/mark functions must be security definer with search_path=public (${paths.join(' || ')})`)
  }
  if (!defs.includes('bot_key_ok') || !defs.includes("'bot'")) {
    throw new Error(`${database}: bot_mark_paid dropped the key check or source bot`)
  }
  if (defs.includes("'phone'")) throw new Error(`${database}: bot_round_status still selects a phone`)
  const overloads = psqlText(database, `
    select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'bot_mark_paid';
  `).trim()
  if (overloads !== '1') throw new Error(`${database}: expected one bot_mark_paid, found ${overloads}`)
  const evening = last(psqlText(database, `
    select (select pg_get_expr(ad.adbin, ad.adrelid)
              from pg_attrdef ad
              join pg_attribute a on a.attrelid = ad.adrelid and a.attnum = ad.adnum
              join pg_class c on c.oid = a.attrelid
              join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relname = 'reminder_settings' and a.attname = 'friday_evening_at')
      || '|' || (select count(*) from public.reminder_settings where friday_evening_at = time '18:00')
      || '|' || (select count(*) from public.reminder_settings where friday_evening_at = time '16:30');
  `))
  const [expr, oldRows, newRows] = evening.split('|')
  if (!String(expr).includes('16:30') || oldRows !== '0' || Number(newRows) < 1) {
    throw new Error(`${database}: last-call default was ${evening}`)
  }
  const imported = psqlText(database, `select pg_get_functiondef('public.import_cycle(jsonb)'::regprocedure);`)
  if (!imported.includes("'16:30'") || imported.includes('18:00')) {
    throw new Error(`${database}: import_cycle still schedules the last call at 6 PM`)
  }
  const noSlot = psqlFails(database, `set role anon; select public.bot_mark_paid('${key}', 999);`)
  if (!/no member in slot/.test(noSlot)) throw new Error(`${database}: bad slot failed for the wrong reason: ${noSlot}`)

  psqlText(database, 'update public.bot_keys set revoked_at = now() where revoked_at is null;')
  const revoked = psqlFails(database, `set role anon; select public.bot_round_status('${key}');`)
  if (!/not allowed/.test(revoked)) throw new Error(`${database}: a revoked key still worked: ${revoked}`)
  console.log(`${database}: bot keys are hashed, admin-only to make, and limited to round status and marking payments`)
}

// Every real payment change leaves one row naming who made it, and the row can't be altered.
function assertPaymentHistory(database) {
  const last = text => text.trim().split('\n').filter(Boolean).pop()
  psqlText(database, `
    update public.cycles set status = 'archived', archived_at = now() where status = 'active';
    insert into auth.users (id) values ('eeeeeeee-0000-4000-8000-000000000001') on conflict do nothing;
    insert into public.admins (user_id, email) values ('eeeeeeee-0000-4000-8000-000000000001', 'history@example.test') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    grant usage on schema auth, public to anon, authenticated;
    grant select, insert, update, delete on public.payments, public.rounds, public.cycles, public.members to authenticated;
    insert into public.cycles (id, name, start_date, contribution, status)
      values ('eeeeeeee-0000-4000-8000-0000000000c1', 'History Demo', '2099-08-01', 60, 'active');
    insert into public.members (id, cycle_id, slot, display_first_name) values
      ('eeeeeeee-0000-4000-8000-0000000000a1', 'eeeeeeee-0000-4000-8000-0000000000c1', 1, 'Ines'),
      ('eeeeeeee-0000-4000-8000-0000000000a2', 'eeeeeeee-0000-4000-8000-0000000000c1', 2, 'Omar');
    insert into public.rounds (id, cycle_id, round_number, collect_date, payout_date, recipient_member_id) values
      ('eeeeeeee-0000-4000-8000-0000000000b1', 'eeeeeeee-0000-4000-8000-0000000000c1', 1, '2099-08-01', '2099-08-02', 'eeeeeeee-0000-4000-8000-0000000000a1');
    insert into public.payments (round_id, member_id, amount)
      select 'eeeeeeee-0000-4000-8000-0000000000b1', id, 60 from public.members where cycle_id = 'eeeeeeee-0000-4000-8000-0000000000c1';
  `)
  const cycle = "cycle_id = 'eeeeeeee-0000-4000-8000-0000000000c1'"
  const omar = "member_id = 'eeeeeeee-0000-4000-8000-0000000000a2'"
  const events = where => psqlText(database, `
    select action || ':' || actor || ':' || coalesce(old_source, '-') || '>' || coalesce(new_source, '-')
    from public.payment_events where ${cycle} and ${where} order by id;
  `).trim().split('\n').filter(Boolean).join(' ')
  const expect = (label, got, want) => {
    if (got !== want) throw new Error(`${database}: payment history ${label}: got "${got}", expected "${want}"`)
  }
  expect('at creation', events('true'), 'paid:system:->auto_recipient')

  const asAdmin = sql => `set test.uid = 'eeeeeeee-0000-4000-8000-000000000001'; set role authenticated; ${sql}`
  psqlText(database, asAdmin(`
    update public.payments set paid_at = '2099-08-01T12:00:00Z', source = 'manual' where ${omar};
    update public.payments set paid_at = '2099-08-01T12:00:00Z', source = 'manual' where ${omar};
    update public.payments set paid_at = null, source = null where ${omar};
  `))
  expect('for the organizer', events(omar), 'paid:organizer:->manual unpaid:organizer:manual>-')
  const kept = last(psqlText(database, `
    select actor_id::text || '|' || to_char(old_paid_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI')
    from public.payment_events where ${cycle} and ${omar} and action = 'unpaid';
  `))
  expect('kept what was undone', kept, 'eeeeeeee-0000-4000-8000-000000000001|2099-08-01 12:00')

  const key = 'h'.repeat(40)
  psqlText(database, `
    update public.bot_keys set revoked_at = now() where revoked_at is null;
    insert into public.bot_keys (key_hash) values (encode(sha256('${key}'::bytea), 'hex')) on conflict (key_hash) do update set revoked_at = null;
    set role anon;
    select public.bot_mark_paid('${key}', 2);
    select public.bot_mark_paid('${key}', 2, false);
  `)
  expect('for the bot', events(omar),
    'paid:organizer:->manual unpaid:organizer:manual>- paid:bot:->bot unpaid:bot:bot>-')
  psqlText(database, `update public.payments set amount = 55 where ${omar};`)
  expect('for a direct edit', events(`${omar} and action = 'changed'`), 'changed:service:->-')

  const count = who => last(psqlText(database, `${who} select count(*) from public.payment_events where ${cycle};`))
  expect('visible to the admin', count(asAdmin('')), '6')
  expect('hidden from other users', count("set test.uid = 'eeeeeeee-0000-4000-8000-000000000099'; set role authenticated;"), '0')
  for (const [sql, reason] of [
    ['set role anon; select 1 from public.payment_events;', /permission denied/],
    [asAdmin('delete from public.payment_events;'), /permission denied/],
    [asAdmin(`insert into public.payment_events (cycle_id, payment_id, round_id, member_id, action, actor) select cycle_id, payment_id, round_id, member_id, action, actor from public.payment_events;`), /permission denied/],
    ["update public.payment_events set actor = 'bot';", /append-only/],
    [`delete from public.payment_events where ${cycle};`, /append-only/],
    ['truncate public.payment_events;', /append-only/],
  ]) {
    const message = psqlFails(database, sql)
    if (!reason.test(message)) throw new Error(`${database}: "${sql}" failed for the wrong reason: ${message}`)
  }

  psqlText(database, "delete from public.cycles where id = 'eeeeeeee-0000-4000-8000-0000000000c1';")
  expect('removed with its cycle', events('true'), '')
  console.log(`${database}: payment history names the actor, keeps undone payments, and is append-only`)
}

recreate(fresh)
applyFile(fresh, join(root, 'supabase', 'schema.sql'))
applyMigrations(fresh)
assertArchiveLock(fresh)
assertMemberOwed(fresh)
assertAtomicImport(fresh)
assertLinkRevokeExpiry(fresh)
assertSoftDeleteReorder(fresh)
assertScheduleValidation(fresh)
assertRoundsNotMembers(fresh)
assertUnevenRounds(fresh)
assertNoAnonRealtime(fresh)
assertReminderTables(fresh)
assertZelleConfirm(fresh)
assertArchivedZelleLock(fresh)
assertReminderQueue(fresh)
assertBotKeys(fresh)
assertRecipientGuards(fresh)
assertPaymentHistory(fresh)

console.log('b) original schema (before review migrations), 003 only, 002 skipped, applied twice')
recreate(legacy)
const oldSchema = join(scratch, 'schema-before-migrations.sql')
writeFileSync(oldSchema, execFileSync('git', ['show', `${OLD_SCHEMA_REV}:supabase/schema.sql`], { cwd: root, encoding: 'utf8' }))
applyFile(legacy, oldSchema)
applyMigrations(legacy, { skip: ['002_review_fixes.sql'] })
assertArchiveLock(legacy)
assertMemberOwed(legacy)
assertAtomicImport(legacy)
assertLinkRevokeExpiry(legacy)
assertSoftDeleteReorder(legacy)
assertScheduleValidation(legacy)
assertRoundsNotMembers(legacy)
assertUnevenRounds(legacy)
assertNoAnonRealtime(legacy)
assertReminderTables(legacy)
assertZelleConfirm(legacy)
assertArchivedZelleLock(legacy)
assertReminderQueue(legacy)
assertBotKeys(legacy)
assertRecipientGuards(legacy)
assertPaymentHistory(legacy)

console.log('c) schema.sql alone, compared with both migrated databases')
const baseline = 'tanda_sql_baseline'
recreate(baseline)
applyFile(baseline, join(root, 'supabase', 'schema.sql'))
assertZelleCatalogMatch(baseline, fresh, legacy)
assertRecipientWaiverMatch(baseline, fresh, legacy)
assertPaymentHistory(baseline)

rmSync(scratch, { recursive: true, force: true })
console.log('SQL ok: fresh schema + migrations x2, legacy schema + 003 onward (002 skipped) x2, and schema.sql matches those objects')
