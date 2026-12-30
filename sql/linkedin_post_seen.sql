-- Remembers every LinkedIn post URL the posts scraper has screened (saved or rejected)
-- so rejected posts are not re-fetched and re-screened by GPT on every run.
create table if not exists public."LinkedinPostSeen" (
  url text primary key,
  created_at timestamptz not null default now()
);

create index if not exists linkedin_post_seen_created_at_idx
  on public."LinkedinPostSeen" (created_at);

-- Service role bypasses RLS; with RLS on and no policies, anon/authenticated users get no access.
alter table public."LinkedinPostSeen" enable row level security;
