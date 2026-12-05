-- mind: 혼자 쓰는 두 번째 두뇌. 로그인한 본인만 읽고 쓸 수 있다.

create table if not exists public.cards (
  id          text primary key,
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  text        text not null default '',
  image_path  text,
  x           double precision not null default 0,
  y           double precision not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.links (
  id          text primary key,
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  a           text not null references public.cards (id) on delete cascade,
  b           text not null references public.cards (id) on delete cascade,
  created_at  timestamptz not null default now(),
  check (a < b)
);

create index if not exists cards_user_idx on public.cards (user_id);
create index if not exists links_user_idx on public.links (user_id);
create index if not exists links_a_idx on public.links (a);
create index if not exists links_b_idx on public.links (b);

alter table public.cards enable row level security;
alter table public.links enable row level security;

create policy "own cards" on public.cards for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own links" on public.links for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- 사진: 비공개 버킷, 각자 자기 폴더({user_id}/...)만
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy "own photos read" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own photos insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own photos delete" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
