alter table public.articles
  add column if not exists manager_rating smallint,
  add column if not exists manager_rated_by uuid references public.users(id) on delete set null,
  add column if not exists manager_rated_at timestamptz,
  add column if not exists writer_notes text,
  add column if not exists writer_self_review_runs smallint not null default 0;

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

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'articles_writer_self_review_runs_range_check'
      and conrelid = 'public.articles'::regclass
  ) then
    alter table public.articles
      add constraint articles_writer_self_review_runs_range_check
      check (writer_self_review_runs between 0 and 2);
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

create or replace function public.reserve_writer_self_review_attempt(
  p_article_id uuid,
  p_writer_id uuid,
  p_article_revision_hash text,
  p_model_identifier text,
  p_prompt_version text,
  p_organization_id text
)
returns table (review_id uuid, runs_used integer, allowed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_article public.articles%rowtype;
  v_review_id uuid;
  v_runs_used integer;
begin
  select * into v_article
  from public.articles
  where id = p_article_id and writer_id = p_writer_id
  for update;

  if not found then
    raise exception 'Article not found for this writer' using errcode = '42501';
  end if;
  if v_article.status not in ('draft', 'rework') then
    raise exception 'Self-Review is only available for drafts and rework articles' using errcode = '22023';
  end if;

  v_runs_used := coalesce(v_article.writer_self_review_runs, 0);
  if v_runs_used >= 2 then
    return query select null::uuid, v_runs_used, false;
    return;
  end if;

  v_runs_used := v_runs_used + 1;
  update public.articles set writer_self_review_runs = v_runs_used where id = p_article_id;

  insert into public.ai_writer_self_reviews (
    organization_id, article_id, writer_id, article_revision_hash,
    model_identifier, prompt_version, review_status
  ) values (
    p_organization_id, p_article_id, p_writer_id, p_article_revision_hash,
    p_model_identifier, p_prompt_version, 'pending'
  ) returning id into v_review_id;

  return query select v_review_id, v_runs_used, true;
end;
$$;

revoke all on function public.reserve_writer_self_review_attempt(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.reserve_writer_self_review_attempt(uuid, uuid, text, text, text, text) to service_role;

alter table public.ai_writer_self_reviews enable row level security;
revoke all on table public.ai_writer_self_reviews from anon, authenticated;
notify pgrst, 'reload schema';
