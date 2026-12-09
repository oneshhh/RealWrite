create extension if not exists pgcrypto;

create table if not exists users (
  id uuid primary key,
  unique_id text unique not null,
  email text unique not null,
  full_name text not null,
  role text not null check (role in ('admin', 'manager', 'writer')),
  avatar_url text,
  organization_id text,
  is_active boolean not null default true,
  last_active_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  created_by uuid references users(id) on delete set null,
  organization_id text,
  title text not null,
  description text,
  status text not null default 'active',
  ai_check_enabled boolean not null default false,
  plagiarism_check_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists project_managers (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  manager_id uuid not null references users(id) on delete cascade,
  role text not null default 'manager',
  status text not null default 'active',
  invited_by uuid references users(id) on delete set null,
  joined_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (project_id, manager_id)
);

create table if not exists project_manager_invites (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  token text not null unique,
  created_by uuid references users(id) on delete set null,
  expires_at timestamptz not null,
  max_uses integer not null default 20,
  used_count integer not null default 0,
  status text not null default 'active',
  created_at timestamptz not null default now()
);

create table if not exists project_writers (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  writer_id uuid not null references users(id) on delete cascade,
  price_per_article numeric(12,2) not null default 0,
  created_at timestamptz not null default now(),
  unique (project_id, writer_id)
);

create table if not exists project_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  created_by uuid references users(id) on delete set null,
  accepted_by uuid references users(id) on delete set null,
  title text not null,
  brief text,
  reference_links jsonb not null default '[]'::jsonb,
  additional_payment numeric(12,2),
  due_at timestamptz,
  send_scope text not null default 'group',
  status text not null default 'open',
  accepted_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists articles (
  id uuid primary key default gen_random_uuid(),
  unique_id text unique not null,
  project_id uuid not null references projects(id) on delete cascade,
  writer_id uuid not null references users(id) on delete cascade,
  request_id uuid references project_requests(id) on delete set null,
  request_title text,
  title text not null,
  short_description text,
  long_description text,
  article_type text,
  seo_tags jsonb not null default '[]'::jsonb,
  status text not null default 'draft',
  manager_note text,
  ai_score numeric(8,4),
  ai_check jsonb,
  plagiarism_score numeric(8,4),
  plagiarism_check jsonb,
  manager_rating smallint constraint articles_manager_rating_range_check check (manager_rating is null or manager_rating between 1 and 10),
  manager_rated_by uuid references users(id) on delete set null,
  manager_rated_at timestamptz,
  writer_notes text,
  writer_self_review_runs smallint not null default 0 constraint articles_writer_self_review_runs_range_check check (writer_self_review_runs between 0 and 2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  reviewed_at timestamptz
);

create table if not exists article_review_comments (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references articles(id) on delete cascade,
  manager_id uuid references users(id) on delete set null,
  review_round integer not null default 1,
  anchor_field text not null default 'long_description',
  anchor_start integer not null,
  anchor_length integer not null,
  selected_text text not null,
  prefix_text text,
  suffix_text text,
  comment_text text not null,
  display_order integer not null default 1,
  status text not null default 'open' check (status in ('open', 'addressed', 'resolved')),
  writer_addressed_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists article_review_comments_article_idx
  on article_review_comments(article_id, review_round, display_order);
create index if not exists article_review_comments_status_idx
  on article_review_comments(article_id, status);

create table if not exists project_request_recipients (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references project_requests(id) on delete cascade,
  writer_id uuid not null references users(id) on delete cascade,
  status text not null default 'pending',
  responded_at timestamptz,
  response_note text,
  submitted_at timestamptz,
  fulfilled_at timestamptz,
  linked_article_id uuid references articles(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (request_id, writer_id)
);

create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  writer_id uuid not null references users(id) on delete cascade,
  article_id uuid references articles(id) on delete set null,
  request_id uuid references project_requests(id) on delete set null,
  request_title text,
  amount numeric(12,2) not null default 0,
  status text not null default 'pending',
  payment_id text,
  proof_url text,
  paid_by uuid references users(id) on delete set null,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  type text not null,
  title text not null,
  body text,
  payload jsonb,
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists calendar_notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  project_id uuid references projects(id) on delete set null,
  title text not null,
  note text,
  event_date date not null,
  created_at timestamptz not null default now()
);

create table if not exists encrypted_messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references users(id) on delete cascade,
  recipient_id uuid references users(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  organization_id text,
  audience text not null default 'direct',
  cipher_text text not null,
  iv text not null default '',
  salt text not null default '',
  algorithm text not null default 'plain',
  encrypted_keys jsonb not null default '{}'::jsonb,
  delivery_status text not null default 'delivered',
  read_by jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_users_role_active on users(role, is_active);
create index if not exists idx_projects_created_by on projects(created_by);
create index if not exists idx_project_managers_manager on project_managers(manager_id, status);
create index if not exists idx_project_writers_writer on project_writers(writer_id);
create index if not exists idx_project_requests_project on project_requests(project_id, created_at desc);
create index if not exists idx_articles_project on articles(project_id, created_at desc);
create index if not exists idx_articles_writer on articles(writer_id, created_at desc);
create index if not exists idx_articles_request on articles(request_id);
create index if not exists idx_articles_status on articles(status, submitted_at desc);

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

create table if not exists ai_writer_self_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id text,
  article_id uuid not null references articles(id) on delete cascade,
  writer_id uuid references users(id) on delete set null,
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
create index if not exists ai_writer_self_reviews_article_idx on ai_writer_self_reviews(article_id, created_at desc);
create index if not exists ai_writer_self_reviews_writer_idx on ai_writer_self_reviews(writer_id, created_at desc);
create index if not exists ai_writer_self_reviews_org_idx on ai_writer_self_reviews(organization_id, created_at desc);
create unique index if not exists ai_writer_self_reviews_one_pending_idx
  on ai_writer_self_reviews(article_id, article_revision_hash)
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
  select * into v_article from public.articles
  where id = p_article_id and writer_id = p_writer_id for update;
  if not found then raise exception 'Article not found for this writer' using errcode = '42501'; end if;
  if v_article.status not in ('draft', 'rework') then raise exception 'Self-Review is only available for drafts and rework articles' using errcode = '22023'; end if;
  v_runs_used := coalesce(v_article.writer_self_review_runs, 0);
  if v_runs_used >= 2 then
    return query select null::uuid, v_runs_used, false;
    return;
  end if;
  v_runs_used := v_runs_used + 1;
  update public.articles set writer_self_review_runs = v_runs_used where id = p_article_id;
  insert into public.ai_writer_self_reviews (
    organization_id, article_id, writer_id, article_revision_hash, model_identifier, prompt_version, review_status
  ) values (
    p_organization_id, p_article_id, p_writer_id, p_article_revision_hash, p_model_identifier, p_prompt_version, 'pending'
  ) returning id into v_review_id;
  return query select v_review_id, v_runs_used, true;
end;
$$;
revoke all on function public.reserve_writer_self_review_attempt(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.reserve_writer_self_review_attempt(uuid, uuid, text, text, text, text) to service_role;
alter table ai_writer_self_reviews enable row level security;
revoke all on table ai_writer_self_reviews from anon, authenticated;
notify pgrst, 'reload schema';
create index if not exists idx_request_recipients_writer on project_request_recipients(writer_id, status);
create index if not exists idx_payments_project on payments(project_id, created_at desc);
create index if not exists idx_payments_writer on payments(writer_id, created_at desc);
create index if not exists idx_notifications_user on notifications(user_id, created_at desc);
create index if not exists idx_calendar_notes_user on calendar_notes(user_id, event_date);
create index if not exists idx_encrypted_messages_project on encrypted_messages(project_id, created_at desc);
create index if not exists idx_encrypted_messages_direct on encrypted_messages(sender_id, recipient_id, created_at desc);
