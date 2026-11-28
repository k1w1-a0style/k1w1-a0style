alter table public.build_jobs
  add column if not exists owner_actor text,
  add column if not exists request_id uuid,
  add column if not exists approved_commit_sha text,
  add column if not exists started_at timestamptz,
  add column if not exists completed_at timestamptz;

create unique index build_jobs_owner_request_idx on public.build_jobs (owner_actor, request_id);
create unique index build_jobs_active_selection_idx
  on public.build_jobs (owner_actor, github_repo, branch, build_profile, approved_commit_sha)
  where owner_actor is not null
    and status in ('dispatching', 'dispatch_unknown', 'queued', 'building');

alter table public.build_jobs
  add constraint build_jobs_approved_source_commit_match
  check (approved_commit_sha is null or source_commit_sha is null or approved_commit_sha = source_commit_sha);
