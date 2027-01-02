-- Track verified direct bond slashes (bond_cost) per churn row and ensure
-- Midgard bond-action watermarks include unbond/rebond events before slashing
-- math runs. NULL bond_slash means not yet verified, not zero slashes.
alter table public.bond_history
  add column if not exists bond_slash bigint
  check (bond_slash >= 0);

comment on column public.bond_history.bond_slash is
  'Direct bond slashes (bond_cost) deducted from this provider''s bond during this churn window, in RUNE base units (1e8).';

alter table public.bond_tx_event_sync_state
  add column if not exists includes_unbonds boolean not null default false;

comment on column public.bond_tx_event_sync_state.includes_unbonds is
  'True once bond_tx_events has completed a Midgard scan covering bond, unbond, and rebond actions.';
