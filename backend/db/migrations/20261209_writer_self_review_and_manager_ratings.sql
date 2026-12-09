alter table public.articles
  add column if not exists manager_rating smallint,
  add column if not exists manager_rated_by uuid references public.users(id) on delete set null,
  add column if not exists manager_rated_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'articles_manager_rating_range_check'
      and conrelid = 'public.articles'::regclass
  ) then
    alter table public.articles
      add constraint articles_manager_rating_range_check
      check (manager_rating is null or manager_rating between 1 and 10);
  end if;
end $$;

create table if not exists public.ai_writer_self_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id text,
  article_id uuid not null references public.articles(id) on delete cascade,
  writer_id uuid references public.users(id) on delete set null,
  article_revision_hash text not null,
  model_identifier text not null,
  prompt_version text not null,
  overall_score numeric(3,1) check (overall_score between 0 and 10),
  category_scores jsonb,
  summary text,
  issues jsonb not null default '[]'::jsonb,
  review_status text not null default 'pending' check (review_status in ('pending', 'completed', 'failed')),
  error_message text,
  token_usage jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists ai_writer_self_reviews_article_idx
  on public.ai_writer_self_reviews(article_id, created_at desc);
create index if not exists ai_writer_self_reviews_writer_idx
  on public.ai_writer_self_reviews(writer_id, created_at desc);
create index if not exists ai_writer_self_reviews_org_idx
  on public.ai_writer_self_reviews(organization_id, created_at desc);
create unique index if not exists ai_writer_self_reviews_one_pending_idx
  on public.ai_writer_self_reviews(article_id, article_revision_hash)
  where review_status = 'pending';

alter table public.ai_writer_self_reviews enable row level security;
revoke all on table public.ai_writer_self_reviews from anon, authenticated;
notify pgrst, 'reload schema';
