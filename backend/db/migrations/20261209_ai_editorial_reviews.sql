create table if not exists ai_editorial_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id text,
  article_id uuid not null references articles(id) on delete cascade,
  article_revision_hash text not null,
  reviewer_id uuid references users(id) on delete set null,
  model_identifier text not null,
  prompt_version text not null,
  rubric_version text not null,
  overall_score integer check (overall_score between 0 and 100),
  category_scores jsonb,
  editorial_summary text,
  issues jsonb not null default '[]'::jsonb,
  review_status text not null default 'pending' check (review_status in ('pending', 'completed', 'failed')),
  error_message text,
  token_usage jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists ai_editorial_reviews_article_idx
  on ai_editorial_reviews(article_id, created_at desc);
create index if not exists ai_editorial_reviews_org_idx
  on ai_editorial_reviews(organization_id, created_at desc);
create index if not exists ai_editorial_reviews_reviewer_idx
  on ai_editorial_reviews(reviewer_id, created_at desc);
create unique index if not exists ai_editorial_reviews_one_pending_idx
  on ai_editorial_reviews(article_id, article_revision_hash)
  where review_status = 'pending';
alter table ai_editorial_reviews enable row level security;
revoke all on table ai_editorial_reviews from anon, authenticated;
notify pgrst, 'reload schema';
