-- 교무수첩: 잠긴(암호화된) 내용만 저장하는 표. 내용은 기기에서 암호화된 뒤에 들어온다.
-- Supabase 프로젝트 gyomu-diary에 2026-12-20 적용함 (마이그레이션 이름: create_diary_tables)
-- 이 파일은 기록용입니다. 표를 바꿀 때는 새 번호의 파일을 만들어 추가합니다.

-- 1) 사용자별 열쇠 재료: salt(비밀 아님)와 비밀번호 확인용 암호문
create table public.diary_keys (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  salt text not null check (char_length(salt) between 16 and 64),
  verifier_iv text not null check (char_length(verifier_iv) <= 64),
  verifier_data text not null check (char_length(verifier_data) <= 1024),
  created_at timestamptz not null default now()
);

-- 2) 쪽마다 한 줄: 날짜 메모, 월간, 상담기록 등
create table public.diary_entries (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  entry_id text not null check (char_length(entry_id) between 1 and 200),
  iv text not null check (char_length(iv) <= 64),
  data text not null check (octet_length(data) <= 2000000),
  updated_at timestamptz not null default now(),
  primary key (user_id, entry_id)
);

create index diary_entries_user_updated_idx on public.diary_entries (user_id, updated_at);

-- 고칠 때마다 서버 시각으로 updated_at 갱신
create or replace function public.diary_touch_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger diary_entries_touch
before insert or update on public.diary_entries
for each row execute function public.diary_touch_updated_at();

-- 3) 행 단위 보안: 자기 줄만
alter table public.diary_keys enable row level security;
alter table public.diary_entries enable row level security;

create policy "own keys select" on public.diary_keys for select to authenticated using ((select auth.uid()) = user_id);
create policy "own keys insert" on public.diary_keys for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own keys update" on public.diary_keys for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy "own entries select" on public.diary_entries for select to authenticated using ((select auth.uid()) = user_id);
create policy "own entries insert" on public.diary_entries for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own entries update" on public.diary_entries for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own entries delete" on public.diary_entries for delete to authenticated using ((select auth.uid()) = user_id);

-- 4) 접근 권한: 로그인한 사람에게만, 로그인 안 한 사람(anon)은 막기
revoke all on public.diary_keys from anon, public;
revoke all on public.diary_entries from anon, public;
grant select, insert, update on public.diary_keys to authenticated;
grant select, insert, update, delete on public.diary_entries to authenticated;
revoke execute on function public.diary_touch_updated_at() from anon, public, authenticated;
