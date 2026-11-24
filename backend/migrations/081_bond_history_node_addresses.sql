begin;

-- Record the sorted node addresses summed into each cached bond_history row so
-- scope='current' (and scope='historical') rows invalidate and recompute when
-- the address's node set changes. NULL marks pre-migration rows for one-time
-- verification on the next refresh.
alter table public.bond_history
  add column if not exists node_addresses text[];

comment on column public.bond_history.node_addresses is
  'Sorted lowercase THOR node addresses summed into rune_stack/user_bond for this cached row. NULL means pre-migration/unverified.';

commit;
