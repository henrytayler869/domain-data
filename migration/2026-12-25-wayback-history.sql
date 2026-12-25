-- Giữ lịch sử các lần quét Wayback: trước khi 1 dòng wayback_results bị ghi đè hoặc xoá,
-- chép bản cũ sang wayback_results_history. Kết quả tại lúc mua = bản mới nhất có
-- checked_at <= purchased_at (tìm trong cả hai bảng). Chạy lại an toàn.
begin;

create table if not exists public.wayback_results_history (
  id            bigint generated always as identity primary key,
  target_domain text not null,
  checked_at    timestamptz,
  replaced_at   timestamptz not null default now(),
  result        jsonb not null
);
create index if not exists wayback_results_history_domain_idx
  on public.wayback_results_history (target_domain, checked_at desc);

create or replace function public.wayback_results_keep_history() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' or (to_jsonb(old) - 'checked_at') is distinct from (to_jsonb(new) - 'checked_at') then
    insert into public.wayback_results_history (target_domain, checked_at, result)
    values (old.target_domain, old.checked_at, to_jsonb(old));
  end if;
  return null;
end $$;

drop trigger if exists wayback_results_keep_history on public.wayback_results;
create trigger wayback_results_keep_history after update or delete on public.wayback_results
  for each row execute function public.wayback_results_keep_history();

-- Domain đã bị gắn cờ cờ bạc/người lớn mà rating (chấm theo backlink) còn TỐT/TRUNG BÌNH.
create table if not exists public.target_assessment_bak_20261225 as
  select t.* from public.target_assessment t join public.wayback_results w using (target_domain)
  where (w.has_betting or w.has_adult) and (t.rating like '%TỐT%' or t.rating like '%TRUNG BÌNH%');
update public.target_assessment t set rating = '❌ XẤU'
  from public.wayback_results w
  where w.target_domain = t.target_domain and (w.has_betting or w.has_adult)
    and (t.rating like '%TỐT%' or t.rating like '%TRUNG BÌNH%');

alter table public.wayback_results_history enable row level security;
alter table public.target_assessment_bak_20261225 enable row level security;
revoke all on public.wayback_results_history, public.target_assessment_bak_20261225 from public, anon, authenticated;
grant select on public.wayback_results_history to service_role;

commit;
notify pgrst, 'reload schema';
