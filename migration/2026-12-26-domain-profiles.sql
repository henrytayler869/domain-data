-- Hồ sơ domain cho Niche Builder (/api/profiles) và anchor giữ lại sau khi chấm rating.
-- Chỉ service_role đọc/ghi. Chạy lại an toàn.
begin;

create table if not exists public.domain_profiles (
  domain            text primary key,
  derived           jsonb,
  purpose           jsonb,
  -- checked_at của wayback_results lúc phân loại; khác hiện tại = đã quét lại, cần phân loại lại.
  source_checked_at timestamptz,
  registration      jsonb,
  registration_at   timestamptz,
  updated_at        timestamptz not null default now()
);

create table if not exists public.domain_anchors (
  domain     text primary key,
  anchors    jsonb not null,
  source     text not null,
  checked_at timestamptz not null default now()
);

alter table public.domain_profiles enable row level security;
alter table public.domain_anchors enable row level security;
revoke all on public.domain_profiles, public.domain_anchors from public, anon, authenticated;
grant select, insert, update, delete on public.domain_profiles, public.domain_anchors to service_role;

commit;
notify pgrst, 'reload schema';
