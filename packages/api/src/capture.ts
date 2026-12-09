import { createHash } from 'node:crypto';
import type { OutboxEvent, Principal } from '@freedms/shared';
import { ApiError, conflict, missing } from './errors.js';
import { timestamp } from './crm-validation.js';
import type { TenantRepository } from './repository.js';
import { invalid, onlyKeys, text } from './validation.js';

export function captureUuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw invalid('Invalid capture identifier.');
  return value.toLowerCase();
}

export function captureKey(principal: Principal, captureId: string): string {
  return createHash('sha256').update(JSON.stringify([principal.tenantId, principal.userId, captureId])).digest('hex');
}

export function captureOwner(body: Record<string, unknown>, principal: Principal): void {
  if (body.captureOwner === undefined) return;
  const owner = body.captureOwner as {tenantId?: unknown; userId?: unknown} | null;
  if (owner?.tenantId !== principal.tenantId || owner.userId !== principal.userId) {
    throw new ApiError(403, 'CAPTURE_OWNER', 'Sign in as the person who captured this work.');
  }
}

export async function appendVehicleNote(repo: TenantRepository, principal: Principal, id: string,
  body: Record<string, unknown>, event: (version: number) => OutboxEvent) {
  onlyKeys(body, ['captureId', 'captureOwner', 'summary', 'timestamp']);
  captureOwner(body, principal);
  const captureId = captureUuid(body.captureId);
  const key = captureKey(principal, captureId);
  const summary = text(body.summary, 'Note', 2000);
  const capturedAt = timestamp(body.timestamp, 'Note timestamp');
  const user = (await repo.users()).find(candidate => candidate.id === principal.userId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const vehicle = await repo.get(id);
    if (!vehicle) throw missing();
    if (vehicle.noteCaptures?.includes(key)) return {captureId};
    const notes = [vehicle.notes, `${capturedAt} · ${user?.name || principal.userId}\n${summary}`].filter(Boolean).join('\n\n');
    if (notes.length > 10000) throw invalid('This vehicle has reached its notes limit.');
    const update = event(vehicle.version + 1);
    try {
      await repo.update({...vehicle, notes, noteCaptures: [...(vehicle.noteCaptures ?? []), key],
        version: update.aggregateVersion, updatedAt: update.occurredAt}, vehicle.version, update);
      return {captureId};
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
    }
  }
  throw conflict();
}
