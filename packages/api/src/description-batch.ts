import {randomUUID} from 'node:crypto';
import type {CopyDraft, DescriptionBatch, DescriptionBatchIndex, DescriptionOutcome, DescriptionProgress, Principal, Vehicle} from '@freedms/shared';
import {assistantUnavailable} from './assistant-provider.js';
import {ApiError, conflict, missing, requireId} from './errors.js';
import {parseBody, response, type ApiRequest} from './handler.js';
import type {TenantRepository} from './repository.js';
import {invalid, onlyKeys} from './validation.js';

type Item = DescriptionBatch['pending'][number];
interface Operations {
  configured: boolean;
  tick(): Date;
  capture(vehicle: Vehicle, drafts: CopyDraft[]): Item | undefined;
  generate(vehicle: Vehicle, item: Item, batchId: string): Promise<CopyDraft>;
  reconcile(draft: CopyDraft): Promise<CopyDraft>;
}

function progress(batch: DescriptionBatch): DescriptionProgress {
  return {batchId: batch.id, total: batch.vehicleIds.length, complete: !batch.pending.length,
    processing: !!batch.processingSince, outcomes: batch.outcomes,
    creditsCharged: batch.outcomes.reduce((sum, item) => sum + item.creditsCharged, 0)};
}

export async function latestBatch(repo: TenantRepository) {
  const index = await repo.crmGet('description-batch-index', 'latest');
  const batch = index && await repo.crmGet('description-batch', index.batchId);
  return batch && progress(batch);
}

function failed({vehicleId, stockNumber}: Pick<Item, 'vehicleId' | 'stockNumber'>, message: string, creditsCharged = 0): DescriptionOutcome {
  return {vehicleId, stockNumber, creditsCharged, result: {status: 'failed', message}};
}

function drafted(item: Item, draft: CopyDraft): DescriptionOutcome {
  return {vehicleId: item.vehicleId, stockNumber: item.stockNumber, creditsCharged: draft.creditsCharged,
    result: {status: 'drafted', id: draft.id, version: draft.version}};
}

export async function descriptionBatch(request: ApiRequest, actor: Principal, repo: TenantRepository, ops: Operations) {
  const {tenantId, userId: actorId} = actor;
  const write = (record: DescriptionBatch | DescriptionBatchIndex) => ({
    record, expectedVersion: record.version - 1,
    event: {id: randomUUID(), tenantId, actorId, aggregateId: record.id, aggregateVersion: record.version,
      type: `${record.kind}.${record.version === 1 ? 'created' : 'updated'}` as const,
      occurredAt: record.updatedAt, deliveryStatus: 'pending' as const}
  });
  const read = request.method.toUpperCase() === 'GET';
  const body = read ? request.query ?? {} : parseBody(request.body);
  onlyKeys(body, read ? ['batchId'] : ['batchId', 'vehicleIds']);
  const id = requireId(body.batchId);
  const existing = await repo.crmGet('description-batch', id);
  const reply = (batch: DescriptionBatch) => response(200, {data: progress(batch)});
  if (body.vehicleIds !== undefined) {
    const ids = body.vehicleIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length)
      throw invalid('Choose the vehicles to draft.');
    const vehicleIds = ids.map(requireId);
    const replay = (batch: DescriptionBatch) => {
      if (batch.vehicleIds.some((v, i) => v !== vehicleIds[i]) || batch.vehicleIds.length !== vehicleIds.length) throw conflict();
      return reply(batch);
    };
    if (existing) return replay(existing);
    if (!ops.configured) throw assistantUnavailable();
    // Keep the current run discoverable on reload without reading historical batches.
    const index = await repo.crmGet('description-batch-index', 'latest');
    if (index) {
      const current = await repo.crmGet('description-batch', index.batchId);
      if (current?.id === id) return replay(current);
      if (current?.pending.length) throw new ApiError(409, 'BATCH_ACTIVE', 'Reload Website copy to resume the current batch.');
    }
    const date = ops.tick().toISOString();
    const batch: DescriptionBatch = {kind: 'description-batch', tenantId, id, vehicleIds, pending: [], outcomes: [],
      version: 1, createdAt: date, updatedAt: date};
    // Bound both the number of inventory reads and their concurrency.
    const vehicles = new Map<string, Vehicle>();
    for (let offset = 0; offset < vehicleIds.length; offset += 10) {
      const rows = await Promise.all(vehicleIds.slice(offset, offset + 10).map(key => repo.get(key)));
      for (const vehicle of rows) if (vehicle) vehicles.set(vehicle.id, vehicle);
    }
    const drafts = await repo.crmList('copy-draft');
    for (const vehicleId of vehicleIds) {
      const vehicle = vehicles.get(vehicleId);
      const item = vehicle && ops.capture(vehicle, drafts);
      if (item) batch.pending.push(item);
      else batch.outcomes.push(failed({vehicleId, stockNumber: vehicle?.stockNumber ?? ''},
        'Vehicle unavailable or already drafted from these facts.'));
    }
    try {
      await repo.crmWrite([write(batch), write({kind: 'description-batch-index', tenantId, id: 'latest', batchId: id,
        version: (index?.version ?? 0) + 1, createdAt: index?.createdAt ?? date, updatedAt: date})]);
    } catch (error) {
      const concurrent = await repo.crmGet('description-batch', id);
      if (concurrent) return replay(concurrent);
      throw error;
    }
    return response(201, {data: progress(batch)});
  }

  if (!existing) throw missing();
  const [item, ...remaining] = existing.pending;
  if (read || !item) return reply(existing);
  const save = async (previous: DescriptionBatch, changes: Partial<DescriptionBatch>) => {
    const next = {...previous, ...changes, version: previous.version + 1, updatedAt: ops.tick().toISOString()};
    await repo.crmWrite([write(next)]);
    return next;
  };
  const finish = async (batch: DescriptionBatch, outcome: DescriptionOutcome, exhausted = false) => {
    const outcomes = [...batch.outcomes, outcome];
    if (exhausted) for (const rest of remaining) outcomes.push(failed(rest, 'The assistant credit pool ran out. No credit was charged.'));
    return reply(await save(batch, {processingSince: null, pending: exhausted ? [] : remaining, outcomes}));
  };

  // A started item is never generated again. Allow the original Lambda to
  // exit, then recover only this batch's draft (a competing solo claim can
  // have the same deterministic id). Settling claims use #286's ledger check.
  if (existing.processingSince) {
    if (ops.tick().getTime() - Date.parse(existing.processingSince) < 90_000) return reply(existing);
    const claim = await repo.crmGet('copy-draft', item.claimId);
    if (claim?.batchId === id) {
      const settled = await ops.reconcile(claim);
      if (settled.status === 'settling') return reply(existing);
      if (settled.creditsCharged) return finish(existing, drafted(item, settled));
    }
    return finish(existing, failed(item, 'Drafting was interrupted. No credit was charged.'));
  }
  if (!ops.configured) throw assistantUnavailable();
  const vehicle = await repo.get(item.vehicleId);
  // Conditional version write before inference excludes competing resumes.
  let running: DescriptionBatch;
  try { running = await save(existing, {processingSince: ops.tick().toISOString()}); }
  catch (error) {
    if (error instanceof ApiError && error.code === 'CONFLICT') return reply(await repo.crmGet('description-batch', id) ?? existing);
    throw error;
  }
  if (!vehicle) return finish(running, failed(item, 'Vehicle unavailable.'));
  let draft: CopyDraft;
  try { draft = await ops.generate(vehicle, item, id); }
  catch (error) {
    const code = error instanceof ApiError ? error.code : '';
    if (code === 'ASSISTANT_SETTLEMENT_UNCONFIRMED') return reply(running);
    const message = error instanceof ApiError ? error.message : 'The draft could not be written.';
    return finish(running, failed(item, message, code === 'ASSISTANT_SETTLEMENT_FAILED' ? 1 : 0),
      code === 'ASSISTANT_CREDITS_EXHAUSTED');
  }
  return finish(running, drafted(item, draft));
}
