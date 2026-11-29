-- Ekoa: a simpler structure with four levels.
--
--   Ekoa Admins (steward)  ->  School Admins (faculty_liaison)  ->  Ekoa Representative (ekoa_rep)  ->  Students (student)
--
-- * Every student is an independent student (role 'student'). They start, run and publish their own
--   projects; one or two teachers at their school (the School Admins) verify them.
-- * The School Admin is a teacher. The database key stays 'faculty_liaison' so every existing rule,
--   policy and record keeps working; the app calls the role "School Admin".
-- * The Ekoa Representative is always a student, and only Ekoa Admins hand the role out or take it
--   away. They are the school's first point of contact and keep every student power.
-- * Peer Auditors stay, at the two Ekoa audit schools only.
-- * Project Lead, Board member, Implementation Team, Approver, Partner and Alumni go. People holding
--   them move: student roles become 'student', approvers (adults in the school's governance chain)
--   become School Admins, alumni become former students (status 'alumni'), and partner seats end.
--
-- Guardian consent, cross-school limits and peer-audit rules are unchanged.

-- ---------------------------------------------------------------- Move existing members
alter table public.role_assignments drop constraint role_assignments_role_check;

update public.role_assignments set role = 'student', local_title = nullif(local_title, 'Independent student')
where role in ('project_lead', 'board_member', 'implementation_team');
update public.role_assignments set role = 'faculty_liaison' where role = 'approver';
update public.role_assignments set role = 'student', status = 'alumni' where role = 'alumni';
delete from public.role_assignments where role = 'partner';

-- Someone who held two student roles at one school now has two identical seats: keep the best one.
delete from public.role_assignments r
using public.role_assignments k
where r.person_id = k.person_id and r.org_id = k.org_id and r.role = k.role and r.id <> k.id
  and (array_position(array['active', 'outgoing', 'incoming', 'alumni'], k.status), k.created_at, k.id)
    < (array_position(array['active', 'outgoing', 'incoming', 'alumni'], r.status), r.created_at, r.id);

-- An Ekoa Representative is a student with one more duty, so they do not need a second student seat.
delete from public.role_assignments s
where s.role = 'student' and s.status <> 'alumni'
  and exists (select 1 from public.role_assignments e where e.person_id = s.person_id and e.org_id = s.org_id and e.role = 'ekoa_rep' and e.status <> 'alumni');

alter table public.role_assignments add constraint role_assignments_role_check
  check (role in ('student', 'ekoa_rep', 'faculty_liaison', 'auditor', 'steward'));
comment on column public.role_assignments.role is 'student = independent student; ekoa_rep = Ekoa Representative (a student, appointed by Ekoa Admins); faculty_liaison = School Admin (a teacher); auditor = Peer Auditor at an Ekoa audit school; steward = Ekoa Admin.';

-- Role names stored on tasks, measurements and handovers follow the people.
update public.tasks set owner_role = case when owner_role = 'approver' then 'faculty_liaison' else 'student' end
where owner_role in ('project_lead', 'board_member', 'implementation_team', 'approver', 'partner', 'alumni');
update public.measurements set entered_role = case when entered_role = 'approver' then 'faculty_liaison' else 'student' end
where entered_role in ('project_lead', 'board_member', 'implementation_team', 'approver', 'partner', 'alumni');
update public.handover_packets set role = 'student' where role in ('project_lead', 'board_member', 'implementation_team');
alter table public.projects alter column owner_role set default 'student';

-- ---------------------------------------------------------------- Who may hold and give each role
create or replace function public.guard_role() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  minor boolean := (select is_minor from people where id = new.person_id);
  org organisations;
begin
  select * into org from organisations where id = new.org_id;
  if minor and new.role in ('faculty_liaison', 'steward') then
    raise exception 'The % role is for adults only.', case new.role when 'faculty_liaison' then 'School Admin' else 'Ekoa Admin' end;
  end if;
  if new.role = 'steward' and org.org_type <> 'ekoa' then raise exception 'Ekoa Admins belong to the Ekoa Admins organisation.'; end if;
  if new.role = 'auditor' and not org.audit_school then raise exception 'Peer auditors belong to an Ekoa audit school.'; end if;
  if new.role = 'ekoa_rep' then
    if org.org_type <> 'school' then raise exception 'An Ekoa Representative belongs to a school.'; end if;
    if exists (select 1 from role_assignments r where r.person_id = new.person_id and r.org_id = new.org_id and r.role = 'faculty_liaison' and r.id <> new.id) then
      raise exception 'The Ekoa Representative is always a student, not a School Admin.';
    end if;
  end if;
  if public.is_admin_context() or public.is_steward() then return new; end if;
  if new.role in ('steward', 'ekoa_rep') and (tg_op = 'INSERT' or new.role is distinct from old.role) then
    raise exception 'Only the Ekoa Admins can give the % role.', case new.role when 'steward' then 'Ekoa Admin' else 'Ekoa Representative' end;
  end if;
  if tg_op = 'UPDATE' and old.role = 'ekoa_rep' and new.role is distinct from old.role then
    raise exception 'Only the Ekoa Admins can take away the Ekoa Representative role.';
  end if;
  return new;
end $$;
revoke execute on function public.guard_role() from public, anon, authenticated;

-- An Ekoa Admin makes a student their school's Ekoa Representative, or turns them back into a
-- student. The seat itself changes, so the student keeps every project and record.
create or replace function public.set_ekoa_rep(p_role uuid, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
declare r role_assignments;
begin
  if not public.is_steward() then raise exception 'Only the Ekoa Admins can appoint an Ekoa Representative.'; end if;
  select * into r from role_assignments where id = p_role for update;
  if r.id is null or r.status = 'alumni' then raise exception 'That person no longer has a seat at this school.'; end if;
  if p_on and r.role <> 'student' then raise exception 'Only a student can become the Ekoa Representative.'; end if;
  if not p_on and r.role <> 'ekoa_rep' then raise exception 'This person is not the Ekoa Representative.'; end if;
  update role_assignments set role = case when p_on then 'ekoa_rep' else 'student' end where id = r.id;
  insert into audit_log (actor_person_id, action, entity, entity_id)
  values (public.active_person_id(), case when p_on then 'appointed Ekoa Representative' else 'ended Ekoa Representative' end, 'role_assignments', r.id::text);
end $$;
revoke execute on function public.set_ekoa_rep(uuid, boolean) from public, anon;
grant execute on function public.set_ekoa_rep(uuid, boolean) to authenticated;

-- ---------------------------------------------------------------- Who can work in a workspace
create or replace function public.can_write(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.has_role(p_org, array['student', 'ekoa_rep', 'faculty_liaison'])
$$;

create or replace function public.can_draft(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from role_assignments
    where person_id = working_person_id() and org_id = p_org and status in ('active', 'outgoing')
      and role in ('student', 'ekoa_rep', 'faculty_liaison')
  )
$$;

drop policy if exists policies_insert on public.policies;
create policy policies_insert on public.policies for insert to authenticated
  with check (public.has_role(org_id, array['student', 'ekoa_rep', 'faculty_liaison']));
drop policy if exists policies_update on public.policies;
create policy policies_update on public.policies for update to authenticated
  using (public.has_role(org_id, array['student', 'ekoa_rep', 'faculty_liaison']));
drop policy if exists amendments_insert on public.policy_amendments;
create policy amendments_insert on public.policy_amendments for insert to authenticated
  with check (public.has_role(public.policy_org(policy_id), array['student', 'ekoa_rep', 'faculty_liaison']));
drop policy if exists campaign_participants_join on public.campaign_participants;
create policy campaign_participants_join on public.campaign_participants for insert to authenticated
  with check (public.has_role(org_id, array['student', 'ekoa_rep', 'faculty_liaison']) or public.is_steward());

-- Approvals: the School Admin records decisions for the school's decision-makers.
drop policy if exists proposals_update on public.proposals;
create policy proposals_update on public.proposals for update to authenticated using (public.can_write(public.project_org(project_id)));
drop policy if exists approvals_insert on public.approval_events;
create policy approvals_insert on public.approval_events for insert to authenticated with check (public.can_write(public.proposal_org(proposal_id)));
drop policy if exists approvals_update on public.approval_events;
create policy approvals_update on public.approval_events for update to authenticated using (public.has_role(public.proposal_org(proposal_id), array['faculty_liaison']));

-- ---------------------------------------------------------------- Stage gates
-- Students sign Identify and Implement (on an individual project, the student who leads it).
-- The School Admin signs Design and Measure, and can sign any gate, as can the Ekoa Admins. Collaborate is the Ekoa
-- Representative's, or the School Admin's.
create or replace function public.guard_stage_gate() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  org uuid := public.project_org(new.project_id);
  p projects;
  signer text := case new.stage
    when 'identify' then 'student' when 'design' then 'faculty_liaison' when 'implement' then 'student'
    when 'collaborate' then 'ekoa_rep' when 'measure' then 'faculty_liaison' else null end;
begin
  if public.is_admin_context() then return new; end if;
  if signer is null then raise exception 'The % stage has no manual gate', new.stage; end if;
  if not (public.has_role(org, array['faculty_liaison']) or public.is_steward()) then
    if signer = 'faculty_liaison' then
      raise exception 'Only a School Admin can sign the % gate', new.stage;
    elsif signer = 'ekoa_rep' and not public.has_role(org, array['ekoa_rep']) then
      raise exception 'Only the Ekoa Representative or a School Admin can sign the % gate', new.stage;
    elsif signer = 'student' then
      select * into p from projects where id = new.project_id;
      if p.scope = 'individual' and p.lead_person_id is distinct from public.active_person_id() then
        raise exception 'Only the student who leads this project or a School Admin can sign the % gate', new.stage;
      end if;
      if not public.has_role(org, array['student', 'ekoa_rep']) then
        raise exception 'Only a student or a School Admin can sign the % gate', new.stage;
      end if;
    end if;
  end if;
  new.signed_by := public.active_person_id();
  new.signed_at := now();
  return new;
end $$;
revoke execute on function public.guard_stage_gate() from public, anon, authenticated;

-- Ekoa Admins can do what a School Admin does: sign any gate and verify measurements at any school.
create policy stage_gates_admin_insert on public.stage_gates for insert to authenticated with check (public.is_steward());
create policy measurements_admin_update on public.measurements for update to authenticated using (public.is_steward());

-- ---------------------------------------------------------------- Verification by the School Admin
create or replace function public.guard_measurement() returns trigger
language plpgsql security definer set search_path = public as $$
declare org uuid := public.project_org(new.project_id);
begin
  if public.is_admin_context() then return new; end if;
  if tg_op = 'UPDATE' and (new.value <> old.value or new.raw <> old.raw or new.period_end <> old.period_end or new.metric_code <> old.metric_code) then
    raise exception 'Measurements cannot be edited. Log a correction that replaces this one.';
  end if;
  if new.tier >= 2 and (tg_op = 'INSERT' or new.tier > old.tier)
     and not (public.has_role(org, array['faculty_liaison']) or public.is_steward() or coalesce(current_setting('ekoa.verifying', true), '') = 'on') then
    raise exception 'Only a School Admin can verify measurements (tier T2 or higher).';
  end if;
  if new.tier > 2 and current_setting('ekoa.verifying', true) is distinct from 'on' and not public.is_steward() then
    raise exception 'Tiers T3 and T4 come only from peer audit or the Ekoa Admins.';
  end if;
  if tg_op = 'INSERT' then new.entered_by := public.active_person_id(); end if;
  return new;
end $$;
revoke execute on function public.guard_measurement() from public, anon, authenticated;

create or replace function public.guard_record() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin_context() then new.updated_at := now(); return new; end if;
  if new.status = 'published' and (tg_op = 'INSERT' or old.status <> 'published' or old.visibility <> new.visibility)
     and not (public.has_role(new.org_id, array['faculty_liaison']) or public.is_steward()) then
    raise exception 'Only a School Admin can publish a record.';
  end if;
  if tg_op = 'UPDATE' and old.status = 'published' and new.anonymised is distinct from old.anonymised
     and not (public.has_role(new.org_id, array['faculty_liaison']) or public.is_steward()) then
    raise exception 'Only a School Admin can change whether a published record names the school.';
  end if;
  if new.tier > 2 and (tg_op = 'INSERT' or new.tier > old.tier) and current_setting('ekoa.verifying', true) is distinct from 'on' and not public.is_steward() then
    raise exception 'Tiers T3 and T4 come only from peer audit or the Ekoa Admins.';
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.guard_record() from public, anon, authenticated;

create or replace function public.guard_policy() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  adult boolean := public.has_role(new.org_id, array['faculty_liaison']) or public.is_steward();
begin
  if public.is_admin_context() then new.updated_at := now(); return new; end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' and not adult then
      raise exception 'Only a School Admin or an Ekoa Admin can publish a policy. Save it as a draft.';
    end if;
  else
    if new.org_id is distinct from old.org_id and not public.is_steward() then
      raise exception 'A policy cannot move to another school.';
    end if;
    if new.status in ('approved', 'adopted', 'amended') and not adult
       and (new.status is distinct from old.status or (old.status in ('adopted', 'amended') and (new.sections is distinct from old.sections or new.title is distinct from old.title))) then
      raise exception 'Only a School Admin or an Ekoa Admin can approve, adopt or change a published policy.';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.guard_policy() from public, anon, authenticated;

-- An individual project is the student's own; a School Admin at their school verifies it.
create or replace function public.guard_individual_project() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.scope = 'school' then return new; end if;

  if new.lead_person_id is not null and not exists (
    select 1 from role_assignments where person_id = new.lead_person_id and org_id = new.org_id and status in ('active', 'outgoing', 'incoming')
  ) then raise exception 'The student who leads the project must belong to this school.'; end if;

  if new.mentor_person_id is null then
    if tg_op = 'UPDATE' and new.stage is distinct from old.stage and new.stage <> 'identify' and new.status not in ('completed', 'ended') then
      raise exception 'Choose the teacher who verifies this project before moving on from Identify.';
    end if;
  elsif not exists (
    select 1 from role_assignments r join people p on p.id = r.person_id
    where r.person_id = new.mentor_person_id and r.org_id = new.org_id and r.role = 'faculty_liaison' and r.status in ('active', 'outgoing') and not p.is_minor
  ) then raise exception 'The verifying teacher must be a School Admin at this school.'; end if;

  if new.successor_person_id is not null then
    if new.successor_person_id = new.lead_person_id then raise exception 'The successor must be a different student.'; end if;
    if not exists (
      select 1 from role_assignments where person_id = new.successor_person_id and org_id = new.org_id and status in ('active', 'incoming')
    ) then raise exception 'The successor must belong to this school.'; end if;
  end if;

  if not public.is_admin_context() and not public.is_steward()
     and not public.has_role(new.org_id, array['faculty_liaison'])
     and (tg_op = 'INSERT' or new.lead_person_id is distinct from old.lead_person_id or new.mentor_person_id is distinct from old.mentor_person_id) then
    if tg_op = 'INSERT' then
      if new.lead_person_id is distinct from public.working_person_id() then
        raise exception 'You can only start an individual project as yourself. A School Admin can start one for a student.';
      end if;
    elsif new.lead_person_id is distinct from old.lead_person_id
       or old.mentor_person_id is not null
       or old.lead_person_id is distinct from public.working_person_id() then
      raise exception 'Only a School Admin can change who leads or verifies an individual project. The student can choose their teacher once, if none is set.';
    end if;
  end if;
  return new;
end $$;
revoke execute on function public.guard_individual_project() from public, anon, authenticated;

-- ---------------------------------------------------------------- Peer audit and T4
-- Peer audit is unchanged: T3 comes only from an auditor or School Admin at an Ekoa audit school.
-- There are no partner seats any more, so T4 is completed by the Ekoa Admins.
create or replace function public.audits_record(p_record uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_cross_school() and exists (
    select 1 from verifications v
    where v.record_id = p_record and v.status in ('requested', 'in_progress')
      and public.has_role(v.verifier_org, array['auditor', 'faculty_liaison'])
  )
$$;

create or replace function public.complete_verification(p_id uuid, p_verified boolean, p_notes text) returns void
language plpgsql security definer set search_path = public as $$
declare v verifications;
begin
  select * into v from verifications where id = p_id;
  if v.id is null then raise exception 'Verification request not found'; end if;
  if v.status not in ('requested', 'in_progress') then raise exception 'This request is already closed.'; end if;
  if v.verifier_org = (select org_id from records where id = v.record_id) then raise exception 'A school cannot audit its own records.'; end if;
  if not public.is_steward() then
    if v.requested_tier = 3 and not (public.is_audit_school(v.verifier_org) and public.has_role(v.verifier_org, array['auditor', 'faculty_liaison'])) then
      raise exception 'Only an auditor at the Ekoa audit school can complete a T3 peer audit.';
    end if;
    if v.requested_tier = 4 then
      raise exception 'Only the Ekoa Admins can complete T4 verification.';
    end if;
    if not public.can_cross_school() then raise exception 'Auditing other schools needs guardian consent for cross-school work.'; end if;
  end if;
  if length(trim(coalesce(p_notes, ''))) < 3 then raise exception 'Note what you checked.'; end if;
  update verifications set status = case when p_verified then 'verified' else 'declined' end, notes = p_notes where id = p_id;
  if p_verified then
    perform set_config('ekoa.verifying', 'on', true);
    update records set
      tier = greatest(tier, v.requested_tier),
      outcomes = (select coalesce(jsonb_agg(o || jsonb_build_object('tier', greatest((o ->> 'tier')::int, v.requested_tier))), '[]'::jsonb) from jsonb_array_elements(outcomes) o)
    where id = v.record_id;
  end if;
  insert into audit_log (actor_person_id, action, entity, entity_id)
  values (public.active_person_id(), case when p_verified then format('verified record T%s', v.requested_tier) else 'declined verification' end, 'records', v.record_id::text);
end $$;

-- ---------------------------------------------------------------- Sign-up and joining a school
-- Every student starts as an independent student.
create or replace function public.signup_student(p_name text, p_age_band text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  em text;
  pid uuid := gen_random_uuid();
  wid uuid := gen_random_uuid();
  minor boolean := p_age_band <> '18+';
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from people where auth_user_id = uid) then raise exception 'You already have an account.'; end if;
  if p_age_band is null or p_age_band not in ('13-15', '16-17', '18+') then raise exception 'Choose your age group.'; end if;
  if length(trim(coalesce(p_name, ''))) < 2 or length(trim(p_name)) > 80 then raise exception 'Add your name.'; end if;
  select lower(email) into em from auth.users where id = uid;
  if em is null then raise exception 'Sign in first.'; end if;

  insert into people (id, auth_user_id, display_name, email, age_band, is_minor, locale, consent_status)
  values (pid, uid, trim(p_name), em, p_age_band, minor, 'en', case when minor then 'pending' else 'not_needed' end);
  insert into organisations (id, name, org_type, status, public_visible)
  values (wid, left(trim(p_name), 70) || ' (independent)', 'independent', 'active', false);
  insert into role_assignments (person_id, org_id, role) values (pid, wid, 'student');
  if minor then
    insert into consent_records (person_id, terms_version) values (pid, '2026-10');
  end if;
  insert into audit_log (actor_person_id, action, entity, entity_id) values (pid, 'student signed up', 'people', pid::text);
  return pid;
end $$;

create or replace function public.register_independent_student(p_name text, p_age_band text, p_school text, p_country text, p_city text, p_guardian_name text, p_guardian_email text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_person uuid;
  v_org uuid;
  v_minor boolean := coalesce(p_age_band, '') <> '18+';
begin
  if v_uid is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from people where auth_user_id = v_uid) then raise exception 'You already have an Ekoa account.'; end if;
  select email into v_email from auth.users where id = v_uid;
  if v_email is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from people where lower(email) = lower(v_email)) then
    raise exception 'This email already belongs to an Ekoa account. Ask your teacher or an Ekoa admin.';
  end if;
  if length(trim(coalesce(p_name, ''))) < 2 then raise exception 'Add your name.'; end if;
  if coalesce(p_age_band, '') not in ('13-15', '16-17', '18+') then raise exception 'Choose your age group.'; end if;
  if v_minor and coalesce(p_guardian_email, '') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Students under 18 need a parent''s or guardian''s email.';
  end if;
  insert into people (display_name, email, age_band, is_minor, auth_user_id)
  values (trim(p_name), lower(v_email), p_age_band, v_minor, v_uid) returning id into v_person;
  insert into organisations (name, org_type, country, city, status, public_visible, school_name)
  values (trim(p_name) || ' (independent)', 'independent', coalesce(trim(p_country), ''), coalesce(trim(p_city), ''), 'active', false, coalesce(trim(p_school), ''))
  returning id into v_org;
  insert into role_assignments (person_id, org_id, role, status) values (v_person, v_org, 'student', 'active');
  if v_minor then
    insert into consent_records (person_id, guardian_name, guardian_email, terms_version)
    values (v_person, coalesce(trim(p_guardian_name), ''), lower(trim(p_guardian_email)), '2026-10');
  end if;
  insert into audit_log (actor_person_id, action, entity, entity_id) values (v_person, 'joined as an independent student', 'people', v_person::text);
  return v_person;
end $$;

-- A School Admin confirms a student; the student joins the school as a student.
create or replace function public.decide_join_request(p_request uuid, p_accept boolean) returns int
language plpgsql security definer set search_path = public as $$
declare
  j join_requests;
  w uuid;
  moved int := 0;
begin
  select * into j from join_requests where id = p_request for update;
  if j.id is null or j.status <> 'requested' then raise exception 'This request is no longer waiting.'; end if;
  if not (public.is_steward() or public.has_role(j.org_id, array['faculty_liaison'])) then
    raise exception 'Only a School Admin at this school can decide.';
  end if;
  if j.person_id = public.working_person_id() then raise exception 'You cannot confirm your own request.'; end if;

  if p_accept then
    if not exists (select 1 from role_assignments where person_id = j.person_id and org_id = j.org_id) then
      insert into role_assignments (person_id, org_id, role) values (j.person_id, j.org_id, 'student');
    end if;
    for w in select r.org_id from role_assignments r join organisations o on o.id = r.org_id where r.person_id = j.person_id and o.org_type = 'independent' loop
      with moving as (
        select pr.id from projects pr
        where pr.org_id = w
          and not exists (select 1 from evidence e where e.project_id = pr.id)
          and not exists (select 1 from project_files f where f.project_id = pr.id)
          and not exists (select 1 from records rc where rc.project_id = pr.id)
          and not exists (select 1 from threads t where t.project_id = pr.id)
          and not exists (select 1 from proposals pp where pp.project_id = pr.id)
      ), upd as (
        update projects set org_id = j.org_id where id in (select id from moving) returning id
      ), cmt as (
        update project_comments set org_id = j.org_id where project_id in (select id from upd) returning 1
      )
      select count(*) into moved from upd;
      delete from organisations where id = w and not exists (select 1 from projects where org_id = w);
    end loop;
  end if;

  update join_requests set status = case when p_accept then 'confirmed' else 'declined' end, decided_by = public.working_person_id(), decided_at = now() where id = j.id;
  insert into audit_log (actor_person_id, action, entity, entity_id)
  values (public.working_person_id(), case when p_accept then 'join request confirmed' else 'join request declined' end, 'people', j.person_id::text);
  return moved;
end $$;

-- Ekoa Admins place a student at a school (as a student or, at an audit school, a peer auditor).
-- The Ekoa Representative is appointed afterwards with set_ekoa_rep.
create or replace function public.assign_student(p_email text, p_name text, p_age_band text, p_org uuid, p_role text, p_local_title text, p_guardian_name text, p_guardian_email text, p_move_projects boolean) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_person uuid;
  v_minor boolean;
  v_independent uuid[];
begin
  if not public.is_steward() then raise exception 'Only Ekoa admins can assign roles here.'; end if;
  if (select org_type from organisations where id = p_org) is distinct from 'school' then raise exception 'Choose a school.'; end if;
  if p_role not in ('student', 'auditor') then raise exception 'Choose a student role.'; end if;
  select id into v_person from people where lower(email) = lower(trim(p_email));
  if v_person is null then
    if length(trim(coalesce(p_name, ''))) < 2 then raise exception 'Add the student''s name.'; end if;
    if coalesce(p_age_band, '') not in ('13-15', '16-17', '18+') then raise exception 'Choose the student''s age group.'; end if;
    v_minor := p_age_band <> '18+';
    if v_minor and coalesce(p_guardian_email, '') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      raise exception 'Students under 18 need a parent''s or guardian''s email.';
    end if;
    insert into people (display_name, email, age_band, is_minor) values (trim(p_name), lower(trim(p_email)), p_age_band, v_minor) returning id into v_person;
    if v_minor then
      insert into consent_records (person_id, guardian_name, guardian_email, terms_version)
      values (v_person, coalesce(trim(p_guardian_name), ''), lower(trim(p_guardian_email)), '2026-10');
    end if;
  end if;
  -- A student who already holds a role at the school (for example a teacher confirmed them first) is
  -- not an error: skip adding a second role and carry on, so their own projects can still be moved.
  if not exists (select 1 from role_assignments where person_id = v_person and org_id = p_org and status <> 'alumni') then
    insert into role_assignments (person_id, org_id, role, status, local_title)
    values (v_person, p_org, p_role, 'active', nullif(trim(coalesce(p_local_title, '')), ''));
  end if;
  if coalesce(p_move_projects, false) then
    select array_agg(r.org_id) into v_independent
    from role_assignments r join organisations o on o.id = r.org_id
    where r.person_id = v_person and o.org_type = 'independent' and r.status <> 'alumni';
    if v_independent is not null then
      update projects set org_id = p_org where org_id = any (v_independent);
      update records set org_id = p_org where org_id = any (v_independent);
      update evidence set org_id = p_org where org_id = any (v_independent);
      update role_assignments set status = 'alumni' where person_id = v_person and org_id = any (v_independent);
    end if;
  end if;
  insert into audit_log (actor_person_id, action, entity, entity_id) values (public.active_person_id(), format('assigned %s', p_role), 'role_assignments', v_person::text);
  return v_person;
end $$;
