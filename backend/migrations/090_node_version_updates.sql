begin;

create table if not exists public.node_version_updates (
  canonical_key text primary key,
  tx_id text not null default '',
  height bigint not null check (height > 0),
  block_time timestamptz,
  event_index integer not null default 0,
  node_address text not null,
  node_operator_address text not null default '',
  node_status text not null default '',
  version text not null,
  origin text not null default 'tx',
  source text not null default 'rpc',
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists node_version_updates_version_time_idx
  on public.node_version_updates (version, block_time asc nulls last, height asc);

create index if not exists node_version_updates_node_time_idx
  on public.node_version_updates (node_address, block_time desc nulls last, height desc);

create index if not exists node_version_updates_time_height_idx
  on public.node_version_updates (block_time desc nulls last, height desc);

comment on table public.node_version_updates is
  'Validator set_version update events (MsgSetVersion), stored separately from node_votes to measure network version update response times per operator and node.';

commit;
