import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

/**
 * The tables of access-layer itself. Better Auth creates the tables for users, organizations,
 * agents and grants. Times are `timestamptz`, and everything belongs to one organization.
 */
const initial = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table al_claim (
    id text primary key,
    claimed_at timestamptz not null default now()
  )`;

  yield* sql`create table al_project (
    org_id text not null,
    slug text not null,
    name text not null,
    note text not null default '',
    created_at timestamptz not null default now(),
    primary key (org_id, slug)
  )`;

  yield* sql`create table al_secret (
    id text primary key,
    org_id text not null,
    project text not null,
    name text not null,
    note text not null default '',
    tags jsonb not null default '[]',
    expires_at timestamptz,
    version integer not null default 1,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (org_id, project, name),
    foreign key (org_id, project) references al_project (org_id, slug)
  )`;

  // Which values an agent knows, so that the audit log can leave them out of its calls.
  yield* sql`create table al_agent_secret (
    agent_id text not null,
    secret_id text not null references al_secret (id) on delete cascade,
    primary key (agent_id, secret_id)
  )`;

  // The default secret store. Another store leaves this table empty.
  yield* sql`create table al_secret_value (
    org_id text not null,
    key text not null,
    value text not null,
    updated_at timestamptz not null default now(),
    primary key (org_id, key)
  )`;

  yield* sql`create table al_server (
    id text primary key,
    org_id text not null,
    slug text not null,
    name text not null,
    url text not null,
    auth text not null,
    headers jsonb not null default '{}',
    oauth jsonb not null default '{}',
    enabled boolean not null default true,
    status text not null default 'unknown',
    status_message text,
    checked_at timestamptz,
    protocol text,
    tools jsonb not null default '[]',
    revision integer not null default 1,
    created_at timestamptz not null default now(),
    unique (org_id, slug)
  )`;

  // The registration and expiry of a server's OAuth sign-in. The tokens are in the secret store.
  yield* sql`create table al_server_oauth (
    server_id text primary key references al_server (id) on delete cascade,
    org_id text not null,
    token_endpoint text not null,
    client_id text not null,
    client_auth text not null,
    resource text not null,
    scope text,
    expires_at timestamptz,
    refreshable boolean not null default false,
    refresh_lock_until timestamptz,
    connected_by text not null,
    updated_at timestamptz not null default now()
  )`;

  yield* sql`create table al_oauth_flow (
    state_hash text primary key,
    org_id text not null,
    server_id text not null references al_server (id) on delete cascade,
    user_id text not null,
    details text not null,
    expires_at timestamptz not null
  )`;

  yield* sql`create table al_agent_token (
    id text primary key,
    org_id text not null,
    agent_id text not null,
    name text not null,
    prefix text not null,
    token_hash text not null unique,
    created_by text not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz,
    last_used_at timestamptz
  )`;
  yield* sql`create index al_agent_token_agent on al_agent_token (agent_id)`;

  yield* sql`create table al_approval (
    id text primary key,
    org_id text not null,
    agent_id text not null,
    grant_id text not null,
    capability text not null,
    args_hash text not null,
    call_ref text not null default '',
    arguments text not null,
    status text not null default 'pending',
    decided_by text,
    reason text,
    created_at timestamptz not null default now(),
    decided_at timestamptz,
    expires_at timestamptz not null
  )`;
  yield* sql`create index al_approval_org on al_approval (org_id, status, created_at desc)`;
  // Two identical calls at once share one open request.
  yield* sql`create unique index al_approval_open on al_approval
    (agent_id, capability, args_hash, call_ref) where status in ('pending', 'approved')`;

  yield* sql`create table al_execution (
    id text primary key,
    org_id text not null,
    agent_id text not null,
    code text not null,
    seed text not null,
    status text not null,
    outcome text,
    running_until timestamptz,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null
  )`;
  yield* sql`create index al_execution_expiry on al_execution (expires_at)`;

  // What each tool call of an execution returned, so a resumed run never repeats a call.
  yield* sql`create table al_execution_call (
    execution_id text not null references al_execution (id) on delete cascade,
    call_ref text not null,
    outcome text,
    primary key (execution_id, call_ref)
  )`;

  yield* sql`create table al_audit_head (
    org_id text primary key,
    seq bigint not null,
    hash text not null
  )`;
  yield* sql`create table al_audit (
    org_id text not null,
    seq bigint not null,
    at timestamptz not null,
    actor_type text not null,
    actor_id text,
    actor_name text not null,
    action text not null,
    target text not null,
    outcome text not null,
    detail jsonb not null,
    hash text not null,
    primary key (org_id, seq)
  )`;
  yield* sql`create index al_audit_action on al_audit (org_id, action, seq desc)`;
  yield* sql`create index al_audit_actor on al_audit (org_id, actor_id, seq desc)`;
  // For the number of calls on the overview, which every open tab asks for.
  yield* sql`create index al_audit_calls on al_audit (org_id, at)
    where action in ('tool.call', 'secret.read')`;

  // IDs of signed agent requests, which may be used once.
  yield* sql`create table al_replay (
    id text primary key,
    expires_at timestamptz not null
  )`;
});

/** The program gets its answers in this order again when it starts again. */
const answerOrder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`alter table al_execution_call add column position integer`;
});

const passkeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table al_passkey (
    id text primary key,
    user_id text not null,
    name text not null,
    public_key text not null,
    counter bigint not null,
    transports jsonb not null,
    created_at timestamptz not null,
    last_used_at timestamptz
  )`;
  yield* sql`create index al_passkey_user on al_passkey (user_id)`;
  // What a passkey has to sign. `purpose` is the hash of the decision that it is for.
  yield* sql`create table al_challenge (
    challenge text primary key,
    user_id text not null,
    purpose text not null,
    expires_at timestamptz not null
  )`;
});

/** The last entry that each audit sink has, and which server sends to it until when. */
const auditSinks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table al_audit_sink (
    sink text not null,
    org_id text not null,
    seq bigint not null,
    lease text,
    leased_until timestamptz,
    -- Writes in a row that took too long. Each one halves the next batch.
    timeouts integer not null default 0,
    primary key (sink, org_id)
  )`;
});

export const runMigrations = Migrator.make({})({
  loader: Migrator.fromRecord({
    "0001_initial": initial,
    "0002_answer_order": answerOrder,
    "0003_passkeys": passkeys,
    "0004_audit_sinks": auditSinks,
  }),
  table: "al_migrations",
});
