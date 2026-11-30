// Every read and write the app makes goes through this file.
import { db, must, supabase, uuid } from './db';
import { config } from './config';
import { METRIC_LIBRARY, nextStage, templateByKey } from './ekoa';
import type {
  Adaptation, Application, ApprovalEvent, AuditEntry, BudgetLine, BudgetPathway, Campaign, CampaignParticipant,
  Circle, CircleMember, Cohort, CohortMember, ConsentRecord, EventItem, Evidence, GovernanceStep,
  HandoverPacket, ImplementationRecord, LibraryPolicy, LibraryPolicySubmission, Measurement, MetricDefinition, Obstacle, Organisation, Person,
  Policy, PolicyAmendment, PolicyClause, Post, Project, ProjectFile, ProjectMetric, ProjectScope, Proposal, RoleAssignment, RoleKey,
  SafeguardingReport, StageGate, StageKey, Task, Thread, Tier, UUID, Verification, ContentFlag, PolicyLink, CollaboratorSuggestion, PublicPolicy,
} from './types';
import { screen, screenImage, FLAG_REASONS, type FlagReason } from './moderation';

const nowIso = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);

// ---------------- Audit ----------------
export async function audit(actor: UUID | null, action: string, entity: string, entityId = '', meta: Record<string, unknown> = {}) {
  await db.from('audit_log').insert({ actor_person_id: actor, action, entity, entity_id: entityId, meta, at: nowIso() });
}
export const listAudit = () => must<AuditEntry[]>(db.from('audit_log').select('*').order('at', { ascending: false }).limit(200));

// ---------------- Organisations ----------------
export const listOrgs = (type?: Organisation['org_type']) =>
  type ? must<Organisation[]>(db.from('organisations').select('*').eq('org_type', type).order('name')) : must<Organisation[]>(db.from('organisations').select('*').order('name'));
export const getOrg = (id: UUID) => must<Organisation>(db.from('organisations').select('*').eq('id', id).single());
export const updateOrg = (id: UUID, patch: Partial<Organisation>) => must(db.from('organisations').update(patch).eq('id', id));
export const createOrg = (row: Partial<Organisation>) => must<Organisation>(db.from('organisations').insert(row).select().single());

// ---------------- People, roles, consent ----------------
/** Everyone in your schools. Teachers and stewards get full records; everyone else gets a name and student/adult flag only. */
export async function listPeople(): Promise<Person[]> {
  const [dir, full] = await Promise.all([
    must<{ id: UUID; display_name: string; is_minor: boolean }[]>(db.from('school_directory').select('*').order('display_name')),
    must<Person[]>(db.from('people').select('*')),
  ]);
  const fullById = new Map(full.map((p) => [p.id, p]));
  return dir.map((d) => fullById.get(d.id) ?? ({
    id: d.id, auth_user_id: null, display_name: d.display_name, email: '', age_band: d.is_minor ? '16-17' : '18+', is_minor: d.is_minor,
    locale: 'en', consent_status: 'not_needed', created_at: '',
  } as Person));
}
export const getPerson = (id: UUID) => must<Person>(db.from('people').select('*').eq('id', id).single());
export const listRolesForOrg = (orgId: UUID) => must<RoleAssignment[]>(db.from('role_assignments').select('*').eq('org_id', orgId));
export const listRolesForPerson = (personId: UUID) => must<RoleAssignment[]>(db.from('role_assignments').select('*').eq('person_id', personId));
export const listAllRoles = () => must<RoleAssignment[]>(db.from('role_assignments').select('*'));
export const updateRole = (id: UUID, patch: Partial<RoleAssignment>) => must(db.from('role_assignments').update(patch).eq('id', id));

export async function membersOf(orgId: UUID) {
  const roles = await listRolesForOrg(orgId);
  const people = await listPeople();
  return roles
    .map((r) => ({ role: r, person: people.find((p) => p.id === r.person_id)! }))
    .filter((m) => m.person);
}

/** A start date in the future makes the role 'incoming': the person can read and comment (shadow access) until the handover switches them to active. */
function startFields(startsOn?: string | null): { term_start: string; status: 'active' | 'incoming' } {
  return startsOn && startsOn > today() ? { term_start: startsOn, status: 'incoming' } : { term_start: today(), status: 'active' };
}

export async function inviteMember(
  orgId: UUID,
  input: { name: string; email: string; age_band: Person['age_band']; role: RoleKey; term_end: string | null; starts_on?: string | null; local_title?: string; guardian_name?: string; guardian_email?: string },
  actor: UUID,
) {
  const minor = input.age_band !== '18+';
  // The id is made here because the new person is not readable until their role exists.
  const id = uuid();
  const { error } = await db.from('people').insert({
    id, display_name: input.name.trim(), email: input.email.trim().toLowerCase(), age_band: input.age_band, is_minor: minor,
    locale: 'en', consent_status: minor ? 'pending' : 'not_needed',
  });
  if (error) throw new Error(error.message.includes('duplicate key') ? 'Someone with this email is already on Ekoa. Ask an Ekoa admin to add them to your school.' : error.message);
  await must(db.from('role_assignments').insert({
    person_id: id, org_id: orgId, role: input.role, seat: null, local_title: input.local_title?.trim() || null, ...startFields(input.starts_on), term_end: input.term_end,
  }));
  let consentToken: string | null = null;
  if (minor) {
    // The database makes the token.
    const rec = await must<{ token: string }>(
      db.from('consent_records').insert({
        person_id: id, guardian_name: input.guardian_name?.trim() ?? '', guardian_email: input.guardian_email?.trim().toLowerCase() ?? '',
        scope: { account: false, cross_school: false, photos: false, name_on_records: false }, method: 'email_link', terms_version: config.termsVersion,
      }).select('token').single(),
    );
    consentToken = rec.token;
  }
  await audit(actor, `invited ${input.role}`, 'people', id);
  if (consentToken) {
    // Emails the guardian their consent link once the send-consent function is deployed.
    await supabase.functions.invoke('send-consent', { body: { person_id: id } }).catch(() => undefined);
  }
  const person = await getPerson(id);
  return { person, consentToken };
}

/** Give an existing member another role, e.g. a student at an audit school who is also a Peer Auditor. */
export async function addRole(orgId: UUID, personId: UUID, role: RoleKey, localTitle: string, termEnd: string | null, actor: UUID, startsOn?: string | null) {
  const existing = (await listRolesForOrg(orgId)).find((r) => r.person_id === personId && r.role === role && r.status !== 'alumni');
  if (existing) throw new Error('They already hold this role.');
  await must(db.from('role_assignments').insert({ person_id: personId, org_id: orgId, role, seat: null, local_title: localTitle.trim() || null, ...startFields(startsOn), term_end: termEnd }));
  await audit(actor, `added role ${role}`, 'role_assignments', personId);
}

export const listConsents = () => must<ConsentRecord[]>(db.from('consent_records').select('*'));

/** Guardians are not signed in, so consent goes through two narrow database functions. */
export async function lookupConsent(token: string): Promise<{ firstName: string; scope: ConsentRecord['scope']; granted: boolean } | null> {
  const { data, error } = await supabase.rpc('consent_lookup', { p_token: token });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as { first_name: string; scope: ConsentRecord['scope']; granted: boolean } | undefined;
  return row ? { firstName: row.first_name, scope: row.scope, granted: row.granted } : null;
}

export async function grantConsent(token: string, guardianName: string, scope: ConsentRecord['scope']) {
  const { error } = await supabase.rpc('grant_consent', { p_token: token, p_guardian_name: guardianName, p_scope: scope });
  if (error) throw new Error(error.message.includes('invalid') ? 'This consent link is not valid. Ask the school for a new one.' : error.message);
}
export async function withdrawConsent() {
  const { error } = await supabase.rpc('withdraw_my_consent');
  if (error) throw new Error(error.message);
}

// ---------------- Cohorts ----------------
export const listCohorts = () => must<Cohort[]>(db.from('cohorts').select('*').order('starts_on'));
export const listCohortMembers = () => must<CohortMember[]>(db.from('cohort_members').select('*'));

// ---------------- Projects ----------------
export const listProjects = (orgId?: UUID) =>
  orgId
    ? must<Project[]>(db.from('projects').select('*').eq('org_id', orgId).order('updated_at', { ascending: false }))
    : must<Project[]>(db.from('projects').select('*').order('updated_at', { ascending: false }));
export const getProject = (id: UUID) => must<Project>(db.from('projects').select('*').eq('id', id).single());
export const updateProject = (id: UUID, patch: Partial<Project>) => must(db.from('projects').update({ ...patch, updated_at: nowIso() }).eq('id', id));

export async function createProject(
  orgId: UUID,
  input: { title: string; category: string; template_key: string | null; adapted_from_record_id?: UUID | null; problem?: string; solution?: string; scope?: ProjectScope; lead_person_id?: UUID | null; mentor_person_id?: UUID | null; successor_person_id?: UUID | null },
  actor: UUID,
) {
  const t = templateByKey(input.template_key);
  const project = await must<Project>(
    db.from('projects').insert({
      org_id: orgId, title: input.title, category: input.category, stage: 'identify', status: 'active',
      owner_role: 'project_lead', scope: input.scope ?? 'school', lead_person_id: input.lead_person_id ?? null, mentor_person_id: input.mentor_person_id ?? null, successor_person_id: input.successor_person_id ?? null, template_key: input.template_key, starts_on: today(), ends_on: null,
      adapted_from_record_id: input.adapted_from_record_id ?? null, problem: input.problem ?? '', solution: input.solution ?? '',
      monitoring_plan: t?.monitoring ?? [], risks: t?.risks ?? [], updated_at: nowIso(),
    }).select().single(),
  );
  if (t) {
    const seed = async () => {
      await must(db.from('tasks').insert(t.tasks.map((k) => ({ project_id: project.id, title: k.title, owner_role: k.owner, status: 'todo', due_on: null }))));
      await must(db.from('project_metrics').insert(t.metrics.map((m) => ({ project_id: project.id, metric_code: m, baseline: null, target: null }))));
    };
    // The project row is already saved. Retry the starter to-dos once, then say plainly what happened.
    try { await seed(); } catch {
      const have = await must<{ id: string }[]>(db.from('tasks').select('id').eq('project_id', project.id)).catch(() => []);
      if (have.length) throw new Error('Your project was created, but some starter to-dos did not save. Open it from Projects to check.');
      try { await seed(); } catch { throw new Error('Your project was created, but the starter to-dos did not save. Open it from Projects and add them there.'); }
    }
  }
  await audit(actor, 'created project', 'projects', project.id);
  return project;
}

export const listGates = (projectId: UUID) => must<StageGate[]>(db.from('stage_gates').select('*').eq('project_id', projectId));
export async function signGate(project: Project, stage: StageKey, personId: UUID, checklist: Record<string, boolean>) {
  if (project.scope === 'individual' && !project.mentor_person_id) throw new Error('Choose the teacher who verifies this project first. You can do that on the project Home page.');
  // The database checks who may sign, stamps the signer, and only then lets the stage move on.
  await must(db.from('stage_gates').insert({ project_id: project.id, stage, checklist, signed_by: personId, signed_at: nowIso() }));
  const next = nextStage(stage);
  if (next) await updateProject(project.id, { stage: next });
  await audit(personId, `signed gate: ${stage}`, 'stage_gates', project.id);
}

export async function setProjectStatus(project: Project, status: Project['status'], actor: UUID) {
  await updateProject(project.id, { status, ends_on: status === 'ended' || status === 'completed' ? today() : null });
  await audit(actor, `project status: ${status}`, 'projects', project.id);
}

// ---------------- Tasks ----------------
export const listTasks = (projectId: UUID) => must<Task[]>(db.from('tasks').select('*').eq('project_id', projectId));
export const addTask = (row: Omit<Task, 'id'>) => must(db.from('tasks').insert(row));
export const updateTask = (id: UUID, patch: Partial<Task>) => must(db.from('tasks').update(patch).eq('id', id));
export const deleteTask = (id: UUID) => must(db.from('tasks').delete().eq('id', id));

// ---------------- Governance ----------------
export const listSteps = (orgId: UUID) => must<GovernanceStep[]>(db.from('governance_steps').select('*').eq('org_id', orgId).order('position'));
/** Updates steps in place so approval history keeps pointing at the right step. */
export async function saveSteps(orgId: UUID, steps: Omit<GovernanceStep, 'id' | 'org_id'>[]) {
  const existing = await listSteps(orgId);
  for (let i = 0; i < steps.length; i++) {
    const row = { body: steps[i].body, decision_rights: steps[i].decision_rights, budget_limit: steps[i].budget_limit, typical_days: steps[i].typical_days, position: i + 1 };
    if (existing[i]) await must(db.from('governance_steps').update(row).eq('id', existing[i].id));
    else await must(db.from('governance_steps').insert({ ...row, org_id: orgId }));
  }
  const events = await listApprovalEvents();
  for (const extra of existing.slice(steps.length)) {
    if (events.some((e) => e.step_id === extra.id)) throw new Error(`“${extra.body}” has approval history, so it cannot be removed. Rename it instead.`);
    await must(db.from('governance_steps').delete().eq('id', extra.id));
  }
}
export const listProposals = () => must<Proposal[]>(db.from('proposals').select('*').order('submitted_at', { ascending: false }));
export const listApprovalEvents = () => must<ApprovalEvent[]>(db.from('approval_events').select('*').order('entered_at'));

export async function createProposal(project: Project, title: string, ask: string, actor: UUID) {
  const steps = await listSteps(project.org_id);
  if (!steps.length) throw new Error('Map your approval chain under My School before submitting a proposal.');
  const proposal = await must<Proposal>(
    db.from('proposals').insert({ project_id: project.id, title, ask, submitted_at: nowIso(), current_step_id: steps[0].id, decision: 'pending', decided_at: null }).select().single(),
  );
  await must(db.from('approval_events').insert({ proposal_id: proposal.id, step_id: steps[0].id, entered_at: nowIso(), decided_at: null, decision: 'pending', notes: '' }));
  await audit(actor, 'submitted proposal', 'proposals', proposal.id);
  return proposal;
}

/** Record a decision at the current step; passing moves the proposal to the next step. */
export async function decideStep(proposal: Proposal, decision: 'passed' | 'returned' | 'rejected', notes: string, actor: UUID) {
  const project = await getProject(proposal.project_id);
  const steps = await listSteps(project.org_id);
  const events = (await listApprovalEvents()).filter((e) => e.proposal_id === proposal.id);
  const open = events.find((e) => e.decision === 'pending');
  if (open) await must(db.from('approval_events').update({ decision, decided_at: nowIso(), notes }).eq('id', open.id));
  const idx = steps.findIndex((s) => s.id === proposal.current_step_id);
  if (decision === 'passed') {
    const next = steps[idx + 1];
    if (next) {
      await must(db.from('approval_events').insert({ proposal_id: proposal.id, step_id: next.id, entered_at: nowIso(), decided_at: null, decision: 'pending', notes: '' }));
      await must(db.from('proposals').update({ current_step_id: next.id }).eq('id', proposal.id));
    } else {
      await must(db.from('proposals').update({ decision: 'approved', decided_at: nowIso(), current_step_id: null }).eq('id', proposal.id));
    }
  } else if (decision === 'rejected') {
    await must(db.from('proposals').update({ decision: 'rejected', decided_at: nowIso(), current_step_id: null }).eq('id', proposal.id));
  } else {
    // Returned: back to the first step for resubmission.
    await must(db.from('approval_events').insert({ proposal_id: proposal.id, step_id: steps[0].id, entered_at: nowIso(), decided_at: null, decision: 'pending', notes: 'Resubmitted after changes' }));
    await must(db.from('proposals').update({ current_step_id: steps[0].id }).eq('id', proposal.id));
  }
  await audit(actor, `approval step ${decision}`, 'proposals', proposal.id);
}

// ---------------- Budget ----------------
export const listBudgetLines = (projectId?: UUID) =>
  must<BudgetLine[]>(projectId ? db.from('budget_lines').select('*').eq('project_id', projectId) : db.from('budget_lines').select('*'));
export async function saveBudgetLine(row: Partial<BudgetLine> & { project_id: UUID }) {
  if (row.id) return must(db.from('budget_lines').update(row).eq('id', row.id));
  return must(db.from('budget_lines').insert(row));
}
export const deleteBudgetLine = (id: UUID) => must(db.from('budget_lines').delete().eq('id', id));
export const listBudgets = () => must<BudgetPathway[]>(db.from('budget_pathways').select('*'));
export async function saveBudget(row: Partial<BudgetPathway> & { project_id: UUID }) {
  if (row.id) return must(db.from('budget_pathways').update(row).eq('id', row.id));
  return must(db.from('budget_pathways').insert(row));
}

// ---------------- Metrics and measurements ----------------
export async function listMetricDefs(): Promise<MetricDefinition[]> {
  const rows = await must<MetricDefinition[]>(db.from('metric_definitions').select('*').order('code'));
  return rows.length ? rows : METRIC_LIBRARY;
}
export const upsertMetricDef = (m: MetricDefinition) => must(db.from('metric_definitions').upsert(m));
export const listProjectMetrics = () => must<ProjectMetric[]>(db.from('project_metrics').select('*'));
export async function setProjectMetric(projectId: UUID, code: string, patch: { baseline?: number | null; target?: number | null }) {
  const rows = (await listProjectMetrics()).filter((r) => r.project_id === projectId && r.metric_code === code);
  if (rows.length) return must(db.from('project_metrics').update(patch).eq('id', rows[0].id));
  return must(db.from('project_metrics').insert({ project_id: projectId, metric_code: code, baseline: null, target: null, ...patch }));
}
export const removeProjectMetric = (id: UUID) => must(db.from('project_metrics').delete().eq('id', id));
export const listMeasurements = () => must<Measurement[]>(db.from('measurements').select('*').order('period_end'));
export async function addMeasurement(row: Omit<Measurement, 'id' | 'created_at'>) {
  const m = await must<Measurement>(db.from('measurements').insert(row).select().single());
  if (row.is_baseline) await setProjectMetric(row.project_id, row.metric_code, { baseline: row.value });
  await updateProject(row.project_id, {});
  return m;
}
export async function verifyMeasurements(ids: UUID[], tier: Tier, actor: UUID) {
  for (const id of ids) await must(db.from('measurements').update({ tier }).eq('id', id));
  await audit(actor, `verified ${ids.length} measurements to T${tier}`, 'measurements');
}

// ---------------- Obstacles ----------------
export const listObstacles = () => must<Obstacle[]>(db.from('obstacles').select('*').order('started_on', { ascending: false }));
export const addObstacle = (row: Omit<Obstacle, 'id'>) => must(db.from('obstacles').insert(row));
export const updateObstacle = (id: UUID, patch: Partial<Obstacle>) => must(db.from('obstacles').update(patch).eq('id', id));

// ---------------- Library policies ----------------
/** Approved policies only. Visitors can read this without signing in. */
export const listSharedPolicyLinks = () => must<LibraryPolicy[]>(db.from('public_policy_links').select('*').order('created_at', { ascending: false }));
/** Your own submissions, or every submission for a steward. */
export const listPolicySubmissions = () => must<LibraryPolicySubmission[]>(db.from('library_policies').select('*').order('created_at', { ascending: false }));
export const submitPolicy = (row: Pick<LibraryPolicySubmission, 'title' | 'school_name' | 'topic' | 'category' | 'summary' | 'url' | 'submitted_by'>) => must(db.from('library_policies').insert(row));
export const reviewPolicy = (id: UUID, status: 'approved' | 'rejected') => must(db.from('library_policies').update({ status }).eq('id', id));

// ---------------- Records, library, adaptations ----------------
export const listRecords = () => must<ImplementationRecord[]>(db.from('records').select('*').order('updated_at', { ascending: false }));
export const getRecord = (id: UUID) => must<ImplementationRecord>(db.from('records').select('*').eq('id', id).single());
/** Public pages read a view that drops the school and city from anonymised records. */
export const listPublicRecords = () => must<ImplementationRecord[]>(db.from('public_records').select('*').order('published_at', { ascending: false }));
export const getPublicRecord = async (id: UUID) => {
  const r = await must<ImplementationRecord | null>(db.from('public_records').select('*').eq('id', id).maybeSingle());
  if (!r) throw new Error('not public');
  return r;
};
export async function saveRecord(row: Partial<ImplementationRecord> & { org_id: UUID }) {
  if (row.id) {
    await must(db.from('records').update({ ...row, updated_at: nowIso() }).eq('id', row.id));
    return getRecord(row.id);
  }
  return must<ImplementationRecord>(db.from('records').insert({ version: 1, status: 'draft', visibility: 'school', ...row, updated_at: nowIso() }).select().single());
}
/** Start a record from work that was not run as a project on Ekoa. It stays a private draft until the teacher publishes it. */
export async function createPastWorkRecord(org: Organisation, input: { title: string; category: string; summary: string }) {
  return saveRecord({
    org_id: org.id, title: input.title.trim(), category: input.category, summary: input.summary.trim(),
    context: { country: org.country, city: org.city, descriptor: '', budget_band: 'low' } as ImplementationRecord['context'],
    problem: '', intervention: '', timeline: '', budget_summary: '', outcome_class: 'too_early', tier: 0,
    lessons: '', materials: [], contributors: [], obstacles: [], outcomes: [], anonymised: false,
  });
}
export async function publishRecord(rec: ImplementationRecord, visibility: 'network' | 'public', actor: UUID) {
  await must(db.from('records').update({ status: 'published', visibility, published_at: nowIso(), version: rec.status === 'published' ? rec.version + 1 : rec.version, updated_at: nowIso() }).eq('id', rec.id));
  await audit(actor, `published record (${visibility})`, 'records', rec.id);
}
export const listAdaptations = () => must<Adaptation[]>(db.from('adaptations').select('*'));
export async function adaptRecord(rec: ImplementationRecord, orgId: UUID, differences: Record<string, string>, notes: string, actor: UUID) {
  const project = await createProject(orgId, { title: `${rec.title} (adapted)`, category: rec.category, template_key: null, adapted_from_record_id: rec.id, problem: '' }, actor);
  await updateProject(project.id, { solution: `Adapted from “${rec.title}”. ${rec.intervention}` });
  for (const o of rec.outcomes) await setProjectMetric(project.id, o.metric_code, {});
  await must(db.from('adaptations').insert({ source_record_id: rec.id, project_id: project.id, org_id: orgId, differences, notes, result: null }));
  await audit(actor, 'adapted record', 'records', rec.id);
  return project;
}

// ---------------- Verifications ----------------
export const listVerifications = () => must<Verification[]>(db.from('verifications').select('*').order('created_at', { ascending: false }));
/** The database enforces these rules too; checking first gives clearer messages. */
export async function requestVerification(row: Omit<Verification, 'id' | 'created_at' | 'status'>) {
  if (!row.verifier_org) throw new Error('Choose who verifies.');
  if (row.verifier_org === row.requested_by_org) throw new Error('A school cannot audit its own records.');
  const verifier = await getOrg(row.verifier_org);
  if (row.requested_tier === 3 && !verifier.audit_school) throw new Error('T3 peer audits are carried out by Ekoa audit schools only.');
  if (row.requested_tier === 4 && verifier.org_type !== 'partner') throw new Error('T4 verification comes from a partner organisation.');
  const open = (await listVerifications()).some((v) => v.record_id === row.record_id && v.requested_tier === row.requested_tier && (v.status === 'requested' || v.status === 'in_progress'));
  if (open) throw new Error(`A T${row.requested_tier} request for this record is already open.`);
  return must(db.from('verifications').insert({ ...row, status: 'requested' }));
}
export async function completeVerification(v: Verification, verified: boolean, notes: string) {
  if (notes.trim().length < 3) throw new Error(verified ? 'Note what you checked.' : 'Give the school a reason.');
  // Runs in the database: auditors verify another school's record without write access to it.
  const { error } = await supabase.rpc('complete_verification', { p_id: v.id, p_verified: verified, p_notes: notes });
  if (error) throw new Error(error.message);
}

// ---------------- Policies ----------------
export const listPolicies = () => must<Policy[]>(db.from('policies').select('*').order('updated_at', { ascending: false }));
export const getPolicy = (id: UUID) => must<Policy>(db.from('policies').select('*').eq('id', id).single());
/** The public Policy library: every adopted policy, plus the Ekoa model policies. */
export const listPublicPolicies = () => must<PublicPolicy[]>(db.from('public_policies').select('*').order('updated_at', { ascending: false }));
export const getPublicPolicy = (id: UUID) => must<PublicPolicy>(db.from('public_policies').select('*').eq('id', id).single());
/** Start a draft at your own school from any policy in the library. */
export const copyPolicy = (from: PublicPolicy, orgId: UUID) =>
  savePolicy({ org_id: orgId, title: from.title, sections: from.sections.map((s) => ({ ...s })) });
export const deletePolicy = (id: UUID) => must(db.from('policies').delete().eq('id', id));
export async function savePolicy(row: Partial<Policy> & { org_id: UUID }) {
  if (row.id) {
    await must(db.from('policies').update({ ...row, updated_at: nowIso() }).eq('id', row.id));
    return getPolicy(row.id);
  }
  return must<Policy>(db.from('policies').insert({ version: 1, status: 'draft', adopted_at: null, ...row, updated_at: nowIso() }).select().single());
}
export const listClauses = () => must<PolicyClause[]>(db.from('policy_clauses').select('*').order('adoption_count', { ascending: false }));
export const listAmendments = () => must<PolicyAmendment[]>(db.from('policy_amendments').select('*').order('adopted_on', { ascending: false }));
export const addAmendment = (row: Omit<PolicyAmendment, 'id'>) => must(db.from('policy_amendments').insert(row));
export async function bumpClauseAdoptions(ids: UUID[]) {
  const { error } = await supabase.rpc('bump_clause_adoptions', { p_ids: ids });
  if (error) throw new Error(error.message);
}

// ---------------- Evidence ----------------
export const listEvidence = () => must<Evidence[]>(db.from('evidence').select('*').order('created_at', { ascending: false }));

/** Re-encode images through a canvas: this strips EXIF data, including GPS location. */
export async function stripExif(file: File, maxSide = 1600): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file;
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ?? file), 'image/jpeg', 0.82));
}

export async function uploadEvidence(orgId: UUID, projectId: UUID | null, file: File, caption: string, containsPeople: boolean, consentChecked: boolean) {
  if (containsPeople && !consentChecked) throw new Error('Photos showing people need confirmed guardian consent. Choose a photo of the bins or the site instead.');
  // Checked in the browser before anything leaves the device. A blocked photo is never uploaded,
  // and the school's teacher is told an upload was stopped.
  let blocked: 'sexual' | null = null;
  try {
    blocked = await screenImage(file);
  } catch {
    blocked = null; // The check could not run (an old browser, for example); reports still work.
  }
  if (blocked) {
    await db.from('content_flags').insert({ target_kind: 'upload', target_id: uuid(), reason: 'sexual', excerpt: `Photo upload stopped: ${file.name}` });
    throw new Error('This photo can’t be uploaded because it looks like it may contain nudity. If that’s a mistake, ask your teacher.');
  }
  const caption_hit = screen(caption);
  if (caption_hit && caption_hit.reason !== 'contact') throw new Error(`Please change the caption: it looks like it contains ${caption_hit.detail}.`);
  const clean = await stripExif(file);
  // Files sit in a private bucket, in a folder named after the school.
  const storage_path = `${orgId}/${uuid()}.jpg`;
  const { error } = await supabase.storage.from('evidence').upload(storage_path, clean, { contentType: 'image/jpeg' });
  if (error) throw new Error(error.message);
  return must<Evidence>(
    db.from('evidence').insert({
      org_id: orgId, project_id: projectId, file_name: file.name, file_type: 'image/jpeg', data_url: null, storage_path,
      contains_people: containsPeople, consent_checked: consentChecked, exif_stripped: true, caption,
    }).select().single(),
  );
}
// ---------------- Project files: documents, slides, spreadsheets and links ----------------
export const FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  odt: 'application/vnd.oasis.opendocument.text', odp: 'application/vnd.oasis.opendocument.presentation', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv', txt: 'text/plain',
};
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const listProjectFiles = (projectId: UUID) => must<ProjectFile[]>(db.from('project_files').select('*').eq('project_id', projectId).order('created_at', { ascending: false }));
export async function uploadProjectFile(orgId: UUID, projectId: UUID, file: File, title: string) {
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  if (!FILE_TYPES[ext]) throw new Error('That file type is not accepted. Use PDF, Word, PowerPoint, Excel, CSV or text. For Keynote or Pages, export to PDF first. Photos go in Evidence.');
  if (file.size > MAX_FILE_BYTES) throw new Error('That file is over 25 MB. Make it smaller, or add a link to it instead.');
  const storage_path = `${orgId}/${projectId}/${uuid()}.${ext}`;
  const { error } = await supabase.storage.from('project-files').upload(storage_path, file, { contentType: FILE_TYPES[ext] });
  if (error) throw new Error(error.message);
  try {
    return await must<ProjectFile>(db.from('project_files').insert({ org_id: orgId, project_id: projectId, title: title.trim() || file.name, file_name: file.name, file_type: FILE_TYPES[ext], size_bytes: file.size, storage_path }).select().single());
  } catch (e) {
    await supabase.storage.from('project-files').remove([storage_path]);
    throw e;
  }
}
export async function addProjectLink(orgId: UUID, projectId: UUID, title: string, url: string) {
  const clean = url.trim();
  if (!/^https:\/\/[^\s]+$/i.test(clean)) throw new Error('Paste a full link that starts with https://');
  if (!title.trim()) throw new Error('Give the link a short name.');
  return must<ProjectFile>(db.from('project_files').insert({ org_id: orgId, project_id: projectId, title: title.trim(), link_url: clean }).select().single());
}
export async function projectFileUrl(f: ProjectFile): Promise<string | null> {
  if (f.link_url) return f.link_url;
  if (!f.storage_path) return null;
  const { data } = await supabase.storage.from('project-files').createSignedUrl(f.storage_path, 3600, { download: f.file_name ?? true });
  return data?.signedUrl ?? null;
}
export async function deleteProjectFile(f: ProjectFile) {
  await must(db.from('project_files').delete().eq('id', f.id));
  if (f.storage_path) await supabase.storage.from('project-files').remove([f.storage_path]);
}

/** Signed links last an hour, so evidence never sits at a public address. */
export async function evidenceUrl(e: Evidence): Promise<string | null> {
  if (!e.storage_path) return e.data_url;
  const { data } = await supabase.storage.from('evidence').createSignedUrl(e.storage_path, 3600);
  return data?.signedUrl ?? null;
}

// ---------------- Handover ----------------
export const listHandovers = () => must<HandoverPacket[]>(db.from('handover_packets').select('*').order('created_at', { ascending: false }));
export async function saveHandover(row: Partial<HandoverPacket> & { org_id: UUID }) {
  if (row.id) return must(db.from('handover_packets').update(row).eq('id', row.id));
  return must(db.from('handover_packets').insert(row));
}

// ---------------- Circles, threads, posts ----------------
export const listCircles = () => must<Circle[]>(db.from('circles').select('*').order('name'));
export const listCircleMembers = () => must<CircleMember[]>(db.from('circle_members').select('*'));
export const joinCircle = (circleId: UUID, personId: UUID) => must(db.from('circle_members').insert({ circle_id: circleId, person_id: personId }));
export const listThreads = () => must<Thread[]>(db.from('threads').select('*').order('created_at', { ascending: false }));
export const getThread = (id: UUID) => must<Thread>(db.from('threads').select('*').eq('id', id).single());
export const listPosts = () => must<Post[]>(db.from('posts').select('*').order('created_at'));
export const updateThread = (id: UUID, patch: Partial<Thread>) => must(db.from('threads').update(patch).eq('id', id));

/** What the safety filter would stop in a piece of text, if anything (see moderation.ts). */
export const screenText = (text: string) => screen(text);

export async function addPost(thread: Thread, author: Person, body: string, meta: { role?: string; org?: string } = {}) {
  const hit = screen(body);
  // A database trigger fills the author fields and screens the text again. A held post cannot be
  // read back by its author, so it is inserted without asking for the row.
  const id = uuid();
  await must(
    db.from('posts').insert({
      id, thread_id: thread.id, person_id: author.id, body, flagged: !!hit, hidden: !!hit, flag_reason: hit?.reason ?? null,
      author_name: author.display_name, author_role: meta.role ?? '', author_org: meta.org ?? '', author_is_minor: author.is_minor,
    }),
  );
  const back = await must<{ hidden: boolean; flag_reason?: string | null } | null>(db.from('posts').select('hidden').eq('id', id).maybeSingle());
  const reason = (back && !back.hidden ? null : (hit?.reason ?? 'other')) as FlagReason | null;
  return { held: reason ? FLAG_REASONS[reason].author : null, reason };
}
export async function createThread(row: Pick<Thread, 'kind' | 'title' | 'circle_id' | 'org_id' | 'record_id'> & { org_b?: UUID | null; project_id?: UUID | null }, author: Person, body: string, meta: { role?: string; org?: string } = {}) {
  const titleHit = screen(row.title);
  if (titleHit && titleHit.reason !== 'contact') throw new Error(`Please choose a different title. This one looks like it contains ${titleHit.detail}.`);
  const t = await must<Thread>(db.from('threads').insert({ org_b: null, ...row, created_by: author.id, created_at: nowIso(), status: 'open' }).select().single()).catch((e: Error) => {
    // Conversations with another school need cross-school consent (a guardian's, for under-18s).
    if (row.kind !== 'circle' && /row-level security|permission/i.test(e.message))
      throw new Error('Only members cleared for cross-school contact can start a conversation with another school. Ask a School Admin to start it.');
    throw e;
  });
  const res = await addPost(t, author, body, meta);
  return { thread: t, held: res.held };
}
export const moderatePost = (id: UUID, patch: Partial<Post>) => must(db.from('posts').update(patch).eq('id', id));

// ---------------- Content safety: reports and the review queue ----------------
/** Report a post, photo or link. It is hidden for everyone else at once; the author's teacher
 *  and the Ekoa admins review it. */
export async function reportContent(kind: 'post' | 'evidence' | 'policy_link', targetId: UUID, reason: FlagReason, note = '') {
  await must(db.from('content_flags').insert({ target_kind: kind, target_id: targetId, reason, note: note.trim().slice(0, 1000) }));
}
/** Flags the signed-in person may see: their school's (teachers), everything (stewards), or their own reports. */
export const listFlags = () => must<ContentFlag[]>(db.from('content_flags').select('*').order('created_at', { ascending: false }));
/** Remove for good, or restore if the filter or the report was wrong. Settles every open report on the same item. */
export async function decideFlag(flag: ContentFlag, status: 'removed' | 'restored', actor: UUID) {
  await must(db.from('content_flags').update({ status }).eq('id', flag.id));
  await audit(actor, `${status} flagged ${flag.target_kind.replace('_', ' ')}`, 'content_flags', flag.id);
}

// ---------------- Helpful links on policies ----------------
export const listPolicyLinks = (policyId: UUID) => must<PolicyLink[]>(db.from('policy_links').select('*').eq('policy_id', policyId).order('created_at'));
/** Any member of the school can add a link. Returns whether the safety filter hid it. */
export async function addPolicyLink(row: { policy_id: UUID; url: string; title: string; note: string }) {
  const url = row.url.trim();
  if (!/^https:\/\/[^\s<>"]+$/i.test(url)) throw new Error('Paste a full link that starts with https://');
  if (row.title.trim().length < 2) throw new Error('Give the link a short title.');
  const id = uuid();
  await must(db.from('policy_links').insert({ id, policy_id: row.policy_id, url, title: row.title.trim(), note: row.note.trim() }));
  const back = await must<{ hidden: boolean } | null>(db.from('policy_links').select('hidden').eq('id', id).maybeSingle());
  return { hidden: !back || back.hidden };
}
export const removePolicyLink = (id: UUID) => must(db.from('policy_links').delete().eq('id', id));

// ---------------- Collaborator schools ----------------
/** Schools whose policies are most like this school's, worked out in the database so no school's
 *  policy text is shared. */
export async function collaboratorSuggestions(orgId: UUID): Promise<CollaboratorSuggestion[]> {
  const { data, error } = await supabase.rpc('collaborator_suggestions', { p_org: orgId });
  if (error) throw new Error(error.message);
  return ((data ?? []) as CollaboratorSuggestion[]).map((r) => ({ ...r, score: Number(r.score) }));
}

// ---------------- Independent students ----------------
export interface IndependentSignup { name: string; age_band: Person['age_band']; school: string; country: string; city: string; guardian_name: string; guardian_email: string }
/** A student joins without their school: they get a private workspace to lead their own projects.
 *  Under-18s stay switched off until a guardian consents. */
export async function registerIndependentStudent(f: IndependentSignup) {
  const { data, error } = await supabase.rpc('register_independent_student', {
    p_name: f.name.trim(), p_age_band: f.age_band, p_school: f.school.trim(), p_country: f.country.trim(), p_city: f.city.trim(),
    p_guardian_name: f.guardian_name.trim(), p_guardian_email: f.guardian_email.trim().toLowerCase(),
  });
  if (error) throw new Error(error.message);
  if (f.age_band !== '18+') await supabase.functions.invoke('send-consent', { body: { person_id: data } }).catch(() => undefined);
  return data as UUID;
}
export interface AssignStudent { email: string; name: string; age_band: Person['age_band'] | ''; org_id: UUID; role: RoleKey; local_title: string; guardian_name: string; guardian_email: string; move_projects: boolean }
/** Ekoa admins (stewards) give a student a role in a school. */
export async function assignStudent(f: AssignStudent) {
  const { data, error } = await supabase.rpc('assign_student', {
    p_email: f.email.trim().toLowerCase(), p_name: f.name.trim(), p_age_band: f.age_band, p_org: f.org_id, p_role: f.role,
    p_local_title: f.local_title, p_guardian_name: f.guardian_name, p_guardian_email: f.guardian_email.trim().toLowerCase(), p_move_projects: f.move_projects,
  });
  if (error) throw new Error(error.message);
  return data as UUID;
}

/** Ekoa admins appoint a student as their school's Ekoa Representative, or end the role. The seat changes in place. */
export async function setEkoaRep(roleId: UUID, on: boolean) {
  const { error } = await supabase.rpc('set_ekoa_rep', { p_role: roleId, p_on: on });
  if (error) throw new Error(error.message);
}

// ---------------- Campaigns and events ----------------
export const listCampaigns = () => must<Campaign[]>(db.from('campaigns').select('*').order('starts_on', { ascending: false }));
export const saveCampaign = (row: Omit<Campaign, 'id'>) => must(db.from('campaigns').insert(row));
export const listCampaignParticipants = () => must<CampaignParticipant[]>(db.from('campaign_participants').select('*'));
export const joinCampaign = (campaignId: UUID, orgId: UUID) => must(db.from('campaign_participants').insert({ campaign_id: campaignId, org_id: orgId, baseline: null, latest: null }));
export const listEvents = () => must<EventItem[]>(db.from('events').select('*').order('starts_at'));
export const saveEvent = (row: Omit<EventItem, 'id'>) => must(db.from('events').insert(row));

// ---------------- Applications (public intake) ----------------
export async function submitApplication(row: Pick<Application, 'name' | 'email' | 'organisation' | 'country' | 'role' | 'message' | 'has_lead' | 'lead_plan'> & Pick<Application, 'kind' | 'org_id' | 'student_emails'>) {
  // Insert only: the public can create an application but never read the table.
  await must(db.from('applications').insert({ ...row, status: 'new', notes: '' }));
  // Emails the Ekoa admins once the notify-application function is deployed.
  await supabase.functions.invoke('notify-application', { body: row }).catch(() => undefined);
}
/** Pull email addresses out of whatever a school pasted: commas, spaces, new lines, names. */
export function parseEmails(text: string): string[] {
  return [...new Set((text.match(/[^\s,;<>()"']+@[^\s,;<>()"']+\.[a-z]{2,}/gi) ?? []).map((e) => e.toLowerCase()))];
}
export const listApplications = () => must<Application[]>(db.from('applications').select('*').order('created_at', { ascending: false }));
export const updateApplication = (id: UUID, patch: Partial<Application>) => must(db.from('applications').update(patch).eq('id', id));

// ---------------- School leaderboard ----------------
export interface LeaderboardRow {
  org_id: UUID; name: string; country: string; city: string;
  verified_records: number; audited_records: number; adopting_schools: number; adoptions_that_worked: number;
  score: number; position: number;
}
/** Read from the public_school_ranking view, which holds the formula. */
export const listSchoolLeaderboard = () => must<LeaderboardRow[]>(db.from('public_school_ranking').select('*').order('position'));

// ---------------- Safeguarding ----------------
export async function submitConcern(row: Pick<SafeguardingReport, 'reporter_person_id' | 'reporter_contact' | 'subject_ref' | 'category' | 'details'>) {
  await must(db.from('safeguarding_reports').insert({ ...row, status: 'new', assigned_to: 'Ekoa safeguarding lead', actions: [{ at: nowIso(), note: 'Report received.' }] }));
}
export const listReports = () => must<SafeguardingReport[]>(db.from('safeguarding_reports').select('*').order('created_at', { ascending: false }));
export const updateReport = (id: UUID, patch: Partial<SafeguardingReport>) => must(db.from('safeguarding_reports').update(patch).eq('id', id));

// ---------------- Published reports ----------------
export interface PublishedReport { id: UUID; slug: string; title: string; data: unknown; published_at: string }
export const getPublishedReport = (slug: string) => must<PublishedReport | null>(db.from('reports').select('*').eq('slug', slug).maybeSingle());
export async function publishReport(slug: string, title: string, data: unknown, actor: UUID) {
  const existing = await getPublishedReport(slug);
  if (existing) await must(db.from('reports').update({ data, title, published_at: nowIso() }).eq('id', existing.id));
  else await must(db.from('reports').insert({ slug, title, data, published_at: nowIso() }));
  await audit(actor, `published report ${slug}`, 'reports', slug);
}

// ---------------- Direct sign-up and joining a school ----------------
export interface SchoolHit { id: UUID; name: string; city: string; country: string }
export interface JoinRequest { id: UUID; person_id: UUID; org_id: UUID; status: 'requested' | 'confirmed' | 'declined'; requested_at: string }
export interface PendingJoin { request_id: UUID; display_name: string; age_band: string; requested_at: string }

const rpc = async <T,>(fn: string, args: Record<string, unknown>) => {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
};
export const signupStudent = (name: string, ageBand: string, school: string, country = '', city = '') => rpc<string>('signup_student', { p_name: name, p_age_band: ageBand, p_school_name: school, p_country: country, p_city: city });
export const signupSchool = (name: string, school: string, country: string, city: string) => rpc<string>('signup_school', { p_name: name, p_school: school, p_country: country, p_city: city });
export const findSchools = (q: string) => rpc<SchoolHit[]>('find_schools', { p_query: q });
export const schoolByCode = (code: string) => rpc<SchoolHit[]>('school_by_code', { p_code: code });
export const requestToJoinSchool = (orgId: UUID, code?: string) => rpc<string>('request_to_join_school', { p_org: orgId, p_code: code ?? null });
export const pendingJoinRequests = (orgId: UUID) => rpc<PendingJoin[]>('pending_join_requests', { p_org: orgId });
export const decideJoinRequest = (requestId: UUID, accept: boolean) => rpc<number>('decide_join_request', { p_request: requestId, p_accept: accept });
export const myJoinRequests = () => must<JoinRequest[]>(db.from('join_requests').select('*').eq('status', 'requested'));

// ---------------- Feedback on drafts ----------------
export interface ProjectComment { id: UUID; org_id: UUID; project_id: UUID; person_id: UUID | null; author_name: string; author_role: string; body: string; created_at: string }
export const listProjectComments = (projectId: UUID) => must<ProjectComment[]>(db.from('project_comments').select('*').eq('project_id', projectId).order('created_at'));
export const addProjectComment = (orgId: UUID, projectId: UUID, body: string) => must(db.from('project_comments').insert({ org_id: orgId, project_id: projectId, body: body.trim() }));
export const deleteProjectComment = (id: UUID) => must(db.from('project_comments').delete().eq('id', id));
/** A teacher at the student's school, or a steward, keeps a paused account working a little longer. */
export const extendDraftAccess = (personId: UUID, days = 30) => rpc<null>('extend_draft_access', { p_person: personId, p_days: days });

/** An admin removes a student who is not at a school (a suspension; the work is kept) or restores them. */
export const removeStudent = (personId: UUID) => rpc<null>('remove_student', { p_person: personId });
export const restoreStudent = (personId: UUID) => rpc<null>('restore_student', { p_person: personId });
