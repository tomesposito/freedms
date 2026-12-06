import { randomUUID } from 'node:crypto';
import { defaultReconStepNames, maxReconTemplateSteps, reconStepStates, type OutboxEvent, type Principal, type ReconStep, type ReconStepState, type ReconTemplate, type Vehicle } from '@freedms/shared';
import { ApiError, conflict, missing } from './errors.js';
import { parseBody, response, type ApiRequest } from './handler.js';
import { invalid, onlyKeys, text, version } from './validation.js';
import type { CrmWrite, TenantRepository } from './repository.js';

/** Recon pipeline (#230, slice 1 of the ruled design): steps on the vehicle
 * record, a per-tenant step template, and audited step moves. The board,
 * Analytics tie-in, and assistant surface are later slices. */

export const reconTemplateId = 'recon-template';

export async function reconTemplateSteps(repo: TenantRepository): Promise<string[]> {
  const record = await repo.crmGet('recon-template', reconTemplateId);
  return record?.steps ?? [...defaultReconStepNames];
}

/** Copy the tenant's current template onto a vehicle entering recon. The
 * steps are copies, not references: later template edits never change a car
 * already in the pipeline (D-R2). */
export function seedReconSteps(names: string[]): ReconStep[] {
  return names.map((name, index) => ({id: randomUUID(), name, state: 'not-started' as const, ownerId: null, startedAt: null, completedAt: null, blockedNote: null, sort: index}));
}

/** Stamp a vehicle that is entering recon. A vehicle already carrying steps
 * keeps them; reconStartedAt is set once per recon run. */
export function enterRecon(vehicle: Vehicle, names: string[], today: string): Vehicle {
  if (vehicle.reconSteps?.length) return vehicle.reconStartedAt ? vehicle : {...vehicle, reconStartedAt: today};
  return {...vehicle, reconSteps: seedReconSteps(names), reconStartedAt: today, readyAt: null};
}

/** Start a fresh run on a vehicle whose previous run finished (#244): the
 * old steps move to reconHistorySteps so cost lines linked to them stay
 * valid and labelled, and a new template copy becomes the pipeline. */
export function startFreshReconRun(vehicle: Vehicle, names: string[], today: string): Vehicle {
  const history = [...(vehicle.reconHistorySteps ?? []), ...(vehicle.reconSteps ?? [])];
  return {...vehicle, reconSteps: seedReconSteps(names), ...(history.length ? {reconHistorySteps: history} : {}), reconStartedAt: today, readyAt: null};
}

/** A cost line may link to a step of the current run or of any preserved
 * prior run of this same vehicle (#244). */
export function isKnownReconStep(vehicle: Pick<Vehicle, 'reconSteps' | 'reconHistorySteps'>, stepId: string): boolean {
  return (vehicle.reconSteps ?? []).some(s => s.id === stepId) || (vehicle.reconHistorySteps ?? []).some(s => s.id === stepId);
}

/** A previous run is finished when the car was stamped ready, or every
 * step is done or skipped. */
export function reconRunFinished(vehicle: Pick<Vehicle, 'reconSteps' | 'readyAt'>): boolean {
  if (!vehicle.reconSteps?.length) return false;
  return Boolean(vehicle.readyAt) || vehicle.reconSteps.every(s => s.state === 'done' || s.state === 'skipped');
}

function event(principal: Principal, type: OutboxEvent['type'], aggregateId: string, aggregateVersion: number, now: Date, action?: string, agent = false): OutboxEvent {
  return {id: randomUUID(), tenantId: principal.tenantId, actorId: principal.userId, ...(agent ? {actorType: 'agent' as const} : {}), type, aggregateId, aggregateVersion, ...(action ? {action} : {}), occurredAt: now.toISOString(), deliveryStatus: 'pending'};
}

export async function reconTemplate(request: ApiRequest, principal: Principal, repo: TenantRepository, now: Date, agent = false) {
  const method = request.method.toUpperCase();
  const old = await repo.crmGet('recon-template', reconTemplateId);
  if (method === 'GET') {
    return response(200, {data: old ?? {id: reconTemplateId, tenantId: principal.tenantId, kind: 'recon-template', steps: [...defaultReconStepNames], version: 0, createdAt: now.toISOString(), updatedAt: now.toISOString()}});
  }
  if (method !== 'PUT') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can change the recon template.');
  const b = parseBody(request.body); onlyKeys(b, ['version', 'steps']);
  if (b.version !== undefined && (typeof b.version !== 'number' || !Number.isSafeInteger(b.version) || b.version < 0)) throw invalid('A nonnegative record version is required.');
  const expected = b.version === undefined ? 0 : b.version;
  if ((old?.version ?? 0) !== expected) throw conflict();
  if (!Array.isArray(b.steps) || !b.steps.length || b.steps.length > maxReconTemplateSteps) throw invalid(`Recon template needs 1 to ${maxReconTemplateSteps} steps.`);
  const steps = b.steps.map(value => text(value, 'Recon step name', 60));
  if (new Set(steps.map(name => name.toLowerCase())).size !== steps.length) throw invalid('Recon step names must be unique.');
  const date = now.toISOString();
  const record: ReconTemplate = {id: reconTemplateId, tenantId: principal.tenantId, kind: 'recon-template', steps, version: expected + 1, createdAt: old?.createdAt ?? date, updatedAt: date};
  const write: CrmWrite = {record, expectedVersion: expected, event: event(principal, expected ? 'recon-template.updated' : 'recon-template.created', record.id, record.version, now, undefined, agent)};
  await repo.crmWrite([write]);
  return response(200, {data: record});
}

const transitions: Record<ReconStepState, ReconStepState[]> = {
  'not-started': ['in-progress', 'done', 'skipped', 'blocked'],
  'in-progress': ['done', 'skipped', 'blocked', 'not-started'],
  'blocked': ['in-progress', 'done', 'skipped', 'not-started'],
  'done': ['not-started'],
  'skipped': ['not-started'],
};

/** Apply one step move (D-R3: any staff member may move any car; the move is
 * audited on the outbox event). Completing the last open step stamps readyAt;
 * recon never changes the vehicle's status on its own — a dealer marks the
 * car available. Reopening a step on a ready car clears readyAt. */
export async function reconVehicle(request: ApiRequest, principal: Principal, repo: TenantRepository, now: Date, vehicleId: string, stepId: string | undefined, agent = false) {
  const method = request.method.toUpperCase();
  if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  const existing = await repo.get(vehicleId); if (!existing) throw missing();
  const b = parseBody(request.body);
  const today = now.toISOString().slice(0, 10);
  if (stepId === undefined) {
    onlyKeys(b, ['version']);
    const expected = version(b.version); if (existing.version !== expected) throw conflict();
    if (existing.status === 'sold') throw invalid('A sold vehicle cannot enter recon.');
    if (existing.reconSteps?.length && !reconRunFinished(existing)) throw invalid('Recon has already started for this vehicle.');
    const names = await reconTemplateSteps(repo);
    const base = existing.reconSteps?.length ? startFreshReconRun(existing, names, today) : enterRecon(existing, names, today);
    const started: Vehicle = {...base, status: 'in recon', version: expected + 1, updatedAt: now.toISOString()};
    await repo.update(started, expected, event(principal, 'vehicle.updated', started.id, started.version, now, 'recon-start', agent));
    return started;
  }
  onlyKeys(b, ['version', 'to', 'ownerId', 'blockedNote']);
  const expected = version(b.version); if (existing.version !== expected) throw conflict();
  const steps = existing.reconSteps ?? [];
  const step = steps.find(candidate => candidate.id === stepId); if (!step) throw missing();
  const to = b.to as ReconStepState;
  if (!reconStepStates.includes(to)) throw invalid(`Invalid step state: expected one of ${reconStepStates.join(', ')}.`);
  if (to !== step.state && !transitions[step.state].includes(to)) throw invalid(`A step that is ${step.state} cannot move to ${to}.`);
  let ownerId = step.ownerId;
  if ('ownerId' in b) {
    if (b.ownerId === null) ownerId = null;
    else {
      const owner = (await repo.users()).find(user => user.id === b.ownerId);
      if (!owner) throw invalid('Step owner must be a user of this workspace.');
      ownerId = owner.id;
    }
  }
  let blockedNote = step.blockedNote;
  if (to === 'blocked') {
    blockedNote = b.blockedNote === undefined ? step.blockedNote : text(b.blockedNote, 'Blocked note', 500);
    if (!blockedNote) throw invalid('A blocked step needs a note saying what it is waiting on.');
  } else if (to !== step.state) blockedNote = null;
  const changed = to !== step.state;
  const moved: ReconStep = {...step, ownerId,
    state: to,
    startedAt: !changed ? step.startedAt : to === 'not-started' ? null : step.startedAt ?? today,
    completedAt: !changed ? step.completedAt : to === 'done' || to === 'skipped' ? today : null,
    blockedNote};
  const nextSteps = steps.map(candidate => candidate.id === stepId ? moved : candidate);
  const allClosed = nextSteps.every(candidate => candidate.state === 'done' || candidate.state === 'skipped');
  const next: Vehicle = {...existing, reconSteps: nextSteps,
    readyAt: allClosed ? existing.readyAt ?? today : null,
    version: expected + 1, updatedAt: now.toISOString()};
  await repo.update(next, expected, event(principal, 'vehicle.updated', next.id, next.version, now, `recon-step:${step.name}:${step.state}->${to}`, agent));
  return next;
}
