begin;

alter table public.stuck_transaction_lookup_cache
  drop constraint if exists stuck_transaction_lookup_cache_lookup_type_check;

alter table public.stuck_transaction_lookup_cache
  add constraint stuck_transaction_lookup_cache_lookup_type_check
  check (lookup_type in ('status', 'details', 'swap_queue', 'seen'));

commit;
