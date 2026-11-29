-- Run in a fresh, disposable PostgreSQL database as its owner.
-- Reuse the repository's migrations that define the build_jobs contract.
\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create role service_role bypassrls;

\ir ../migrations/20260105000100_build_jobs.sql
\ir ../migrations/20260125000100_build_jobs_artifacts.sql
\ir ../migrations/20260212000000_build_jobs_rls_hardening.sql
\ir ../migrations/20260306000100_build_jobs_source_commit_sha.sql

insert into public.build_jobs (github_repo, branch, status)
values ('fixture/test', 'legacy', 'completed');
\ir ../migrations/20261124090000_build_dispatch_lifecycle.sql

do $$
declare
  actor constant text := 'fixture-actor';
  request constant uuid := '10000000-0000-4000-8000-000000000001';
  approved constant text := repeat('a', 40);
  claim_count integer;
begin
  if not exists (
    select from public.build_jobs
    where branch = 'legacy' and status = 'completed' and approved_commit_sha is null
  ) then
    raise exception 'Build migration lost a legacy row';
  end if;

  if has_table_privilege('anon', 'public.build_jobs', 'SELECT')
    or has_table_privilege('authenticated', 'public.build_jobs', 'SELECT')
    or not has_table_privilege('service_role', 'public.build_jobs', 'SELECT')
    or not has_table_privilege('service_role', 'public.build_jobs', 'INSERT')
    or not has_table_privilege('service_role', 'public.build_jobs', 'UPDATE') then
    raise exception 'Build job table privileges changed';
  end if;

  insert into public.build_jobs (owner_actor, request_id, approved_commit_sha, github_repo, branch, status)
  values (actor, request, approved, 'fixture/test', 'work', 'dispatching');

  begin
    insert into public.build_jobs (owner_actor, request_id, approved_commit_sha, github_repo, branch, status)
    values (actor, request, approved, 'fixture/test', 'another-branch', 'dispatching');
    raise exception 'Accepted duplicate request identity';
  exception when unique_violation then null;
  end;

  begin
    insert into public.build_jobs (owner_actor, request_id, approved_commit_sha, github_repo, branch, status)
    values (actor, gen_random_uuid(), approved, 'fixture/test', 'work', 'queued');
    raise exception 'Accepted competing job for the same selection and commit';
  exception when unique_violation then null;
  end;

  begin
    update public.build_jobs set source_commit_sha = repeat('b', 40) where request_id = request;
    raise exception 'Accepted a source SHA different from the approved commit';
  exception when check_violation then null;
  end;

  update public.build_jobs set status = 'building', github_run_id = '42', source_commit_sha = approved
  where request_id = request and status in ('dispatching', 'dispatch_unknown', 'queued') and github_run_id is null;
  get diagnostics claim_count = row_count;
  if claim_count <> 1 then raise exception 'Could not claim a fresh job'; end if;

  update public.build_jobs set status = 'building', github_run_id = '43', source_commit_sha = approved
  where request_id = request and status in ('dispatching', 'dispatch_unknown', 'queued') and github_run_id is null;
  get diagnostics claim_count = row_count;
  if claim_count <> 0 then raise exception 'Accepted a repeat claim'; end if;

  update public.build_jobs set status = 'failed' where request_id = request;
  insert into public.build_jobs (owner_actor, request_id, approved_commit_sha, github_repo, branch, status)
  values (actor, gen_random_uuid(), approved, 'fixture/test', 'work', 'dispatching');
end
$$;

rollback;
