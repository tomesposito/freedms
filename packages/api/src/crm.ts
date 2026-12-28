import { captureKey, captureOwner, captureUuid } from './capture.js';
import { addOwnershipMonths, ownershipLead, saleDate, type CustomerTimelineEntry } from '@freedms/shared';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isOverdue, type Activity, type CrmEntity, type Customer, type CustomerInput, type Deal, type Lead, type LeadView, type OutboxEvent, type Principal } from '@freedms/shared';
import type { CrmWrite, RepositoryFactory, TenantRepository } from './repository.js';
import { ApiError, conflict, missing, requireId } from './errors.js';
import { parseBody, response, type ApiRequest, type ApiResponse } from './handler.js';
import { pageNumber, invalid, onlyKeys, text, version } from './validation.js';
import { choice, communicationType, customerInput, normalizedPhone, source, stage, timestamp } from './crm-validation.js';
import { parseAdf } from './adf.js';
const INTAKE_TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const ADF_REPLAY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const ADF_ATTEMPTS_PER_MINUTE = 100;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function context(principal: Principal, now: Date, agent = false) {
  const date = now.toISOString();
  const base = () => ({id: randomUUID(), tenantId: principal.tenantId, version: 1, createdAt: date, updatedAt: date});
  const write = (record: Exclude<CrmEntity, {kind: 'terms-acceptance' | 'signature' | 'parts-return' | 'parts-sale' | 'compliance-check' | 'journal-entry' | 'payoff-quote' | 'share-response'}>, expectedVersion = 0): CrmWrite => ({record, expectedVersion, event: {
    id: randomUUID(), tenantId: principal.tenantId, actorId: principal.userId, ...(agent ? {actorType: 'agent' as const} : {}), aggregateId: record.id,
    aggregateVersion: record.version, type: `${record.kind}.${expectedVersion ? 'updated' : 'created'}`,
    occurredAt: date, deliveryStatus: 'pending'
  } satisfies OutboxEvent});
  const activity = (kind: Activity['kind'], summary: string): Activity => ({id: randomUUID(), kind, actorId: principal.userId, timestamp: date, summary});
  return {date, base, write, activity};
}
async function duplicates(repo: TenantRepository, input: CustomerInput): Promise<string[]> {
  return (await repo.crmList('customer')).filter(c =>
    (input.phone && normalizedPhone(c.phone) === normalizedPhone(input.phone)) || (input.email && c.email.toLowerCase() === input.email.toLowerCase()))
    .map(c => c.id);
}
function publicActivity({captureId: _captureId, ...activity}: Activity) { return activity; }
function publicLead({captureId: _captureId, captureDuplicateCustomerIds: _duplicates, ...lead}: Lead) {
  return {...lead, activities: lead.activities.map(publicActivity)};
}
async function leadView(repo: TenantRepository, lead: Lead, now: Date): Promise<LeadView> {
  const customer = await repo.crmGet('customer', lead.customerId); if (!customer) throw missing();
  return {...publicLead(lead), customer, overdue: lead.followUps.some(t => isOverdue(t, now))};
}
async function references(repo: TenantRepository, vehicle: unknown, assignee: unknown) {
  const vehicleId = vehicle === null || vehicle === undefined || vehicle === '' ? null : requireId(vehicle);
  const assigneeId = assignee === null || assignee === undefined || assignee === '' ? null : requireId(assignee);
  if (vehicleId && !await repo.get(vehicleId)) throw invalid('Vehicle must belong to this workspace.');
  if (assigneeId && !(await repo.membership(assigneeId))?.active) throw invalid('Assignee must be an active workspace user.');
  return {vehicleId, assigneeId};
}
export async function createLead(repo: TenantRepository, principal: Principal, b: Record<string, unknown>, now: Date,
  {agent = false, adfBodyCapture = false, adfLegacyCaptureIds = [], adfVehicle}: {
    agent?: boolean; adfBodyCapture?: boolean; adfLegacyCaptureIds?: string[]; adfVehicle?: () => Promise<string | null>} = {}) {
  onlyKeys(b, ['customerId', 'customer', 'vehicleId', 'vehicleDescription', 'source', 'sourceDetail', 'assigneeId', 'captureId', 'captureOwner', 'capturedAt']);
  captureOwner(b, principal);
  const captureId = b.captureId === undefined ? undefined : captureUuid(b.captureId);
  let repeatOf: string | undefined;
  let id = captureId ? captureKey(principal, captureId) : randomUUID();
  const result = async (lead: Lead, duplicateCustomerIds: string[]) =>
    ({lead: await leadView(repo, lead, now), duplicateCustomerIds, ...(lead.captureId ? {captureId: lead.captureId} : {})});
  if (captureId) {
    let existing = await repo.crmGet('lead', id);
    while (existing?.captureId === captureId) {
      if (!adfBodyCapture || now.getTime() - Date.parse(existing.createdAt) <= ADF_REPLAY_WINDOW_MS) {
        return result(existing, existing.captureDuplicateCustomerIds ?? []);
      }
      // Each expired lead has one deterministic successor, including on concurrent retries.
      repeatOf = existing.createdAt;
      id = hash(`adf-repeat:${existing.id}`);
      existing = await repo.crmGet('lead', id);
    }
    for (const legacyId of adfLegacyCaptureIds) {
      const legacy = await repo.crmGet('lead', captureKey(principal, legacyId));
      if (legacy?.captureId === legacyId) return result(legacy, legacy.captureDuplicateCustomerIds ?? []);
    }
  }
  if (!!b.customerId === !!b.customer) throw invalid('Choose an existing customer or supply a new customer.');
  const ctx = context(principal, now, agent); const writes: CrmWrite[] = []; let customer: Customer; let duplicateIds: string[] = [];
  if (b.customerId) { const existing = await repo.crmGet('customer', requireId(b.customerId)); if (!existing) throw missing(); customer = existing; }
  else { const input = customerInput(b.customer); duplicateIds = await duplicates(repo, input); customer = {...ctx.base(), kind: 'customer', ...input}; writes.push(ctx.write(customer)); }
  const refs = await references(repo, adfVehicle ? await adfVehicle() : b.vehicleId, b.assigneeId);
  const createdAt = captureId && b.capturedAt !== undefined ? timestamp(b.capturedAt, 'Capture timestamp') : ctx.date;
  const lead: Lead = {...ctx.base(), id, createdAt, ...(captureId ? {captureId, captureDuplicateCustomerIds: duplicateIds} : {}), kind: 'lead', customerId: customer.id, ...refs,
    vehicleDescription: text(b.vehicleDescription ?? '', 'Vehicle description', 1000, true), source: source(b.source), sourceDetail: text(b.sourceDetail ?? '', 'Source detail', 500, true),
    stage: 'new', activities: [{...ctx.activity('stage', 'Lead created: new'), timestamp: createdAt}], followUps: []};
  if (repeatOf) {
    lead.activities.push({...ctx.activity('communication', `Repeat of an identical ADF submission from ${repeatOf.slice(0, 10)}.`), type: 'note'});
  }
  writes.push(ctx.write(lead));
  try { await repo.crmWrite(writes); }
  catch (error) {
    if (captureId && error instanceof ApiError && error.status === 409) {
      const existing = await repo.crmGet('lead', id);
      if (existing?.captureId === captureId) return result(existing, existing.captureDuplicateCustomerIds ?? []);
    }
    throw error;
  }
  return result(lead, duplicateIds);
}
function adfCaptureId(body: string, submissionId?: string, providerIdentity?: string): string {
  // UUIDv8 with the standard variant and the remaining bits from SHA-256.
  const namespace = providerIdentity ? `${providerIdentity}:` : '';
  const digest = hash(submissionId ? `adf-submission:${namespace}${submissionId}` : body);
  const variant = ((parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
export async function intake(request: ApiRequest, repositories: RepositoryFactory, now: Date): Promise<ApiResponse> {
  const token = request.intakeToken ?? ''; const [tenantId, secret, extra] = token.split('.');
  const unauthorized = () => new ApiError(401, 'INTAKE_UNAUTHORIZED', 'A valid intake token is required.');
  if (!tenantId || !secret || extra || !/^[\w-]{1,128}$/.test(tenantId) || !/^[a-f0-9]{64}$/.test(secret)) throw unauthorized();
  const repo = repositories.forTenant(tenantId); const credential = await repo.crmGet('intake', 'token');
  if (!credential || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(credential.hash))) throw unauthorized();
  const expiry = credential.expiresAt === undefined
    ? Date.parse(credential.updatedAt) + INTAKE_TOKEN_LIFETIME_MS
    : Date.parse(credential.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now.getTime()) throw unauthorized();
  if (!await repo.consumeAdfIntakeAttempt(Math.floor(now.getTime() / 60000), ADF_ATTEMPTS_PER_MINUTE)) {
    throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
  }
  onlyKeys(request.query ?? {}, []);
  const body = request.body ?? '';
  const parsed = parseAdf(body);
  const captureId = adfCaptureId(body, parsed.submissionId, parsed.providerIdentity);
  const adfLegacyCaptureIds: string[] = [];
  if (parsed.submissionId) {
    // Try the pre-#354 submission ID first, then the exact body used before #337.
    if (parsed.providerIdentity) adfLegacyCaptureIds.push(adfCaptureId(body, parsed.submissionId));
    adfLegacyCaptureIds.push(adfCaptureId(body));
  }
  // Defer inventory reads until createLead has resolved the entire replay chain.
  const data = await createLead(repo, {tenantId, userId: 'intake', role: 'staff'}, {...parsed.input, captureId}, now, {
    // Without a submission ID, old and new captures are indistinguishable.
    // Keep the 30-day window for both so a later inquiry can start a new lead.
    adfBodyCapture: !parsed.submissionId,
    adfLegacyCaptureIds,
    adfVehicle: async () => {
      if (parsed.vin) return repo.uniqueVehicleId('vin', parsed.vin);
      return parsed.stockNumber ? repo.uniqueVehicleId('stockNumber', parsed.stockNumber) : null;
    }
  });
  return response(201, {data});
}
export async function crm(request: ApiRequest, principal: Principal, repo: TenantRepository, now: Date): Promise<ApiResponse> {
  const method = request.method.toUpperCase(); const path = request.path.replace(/\/$/, ''); const parts = path.split('/').slice(1);
  const ctx = context(principal, now, request.agent); const query = request.query ?? {};
  if (path === '/equity-mining' && method === 'GET') {
    onlyKeys(query, ['search']); const search = text(query.search ?? '', 'Search', 200, true).toLowerCase();
    return response(200, await repo.equityMining({search, now}));
  }
  if (path === '/ownership-cycle/generate' && method === 'POST') {
    onlyKeys(query, []); onlyKeys(parseBody(request.body), []);
    const [deals, leads] = await Promise.all([repo.crmList('deal'), repo.crmList('lead')]);
    let created = 0, skippedDeals = 0, leadsUpdated = 0;
    const changed = new Map<string, Lead>();
    for (const deal of deals.filter(d => d.status === 'sold').sort((a, b) => a.id.localeCompare(b.id))) {
      const lead = ownershipLead(deal, leads); if (!lead) { skippedDeals++; continue; }
      for (const [months, type, suffix] of [[11, 'visit', 'service-11'], [35, 'call', 'trade-35']] as const) {
        const cycleKey = `ownership:${deal.id}:${suffix}`;
        if (lead.followUps.some(t => t.cycleKey === cycleKey)) continue;
        const dueAt = addOwnershipMonths(saleDate(deal), months);
        const task = {id: randomUUID(), type, dueAt, done: false, origin: 'ownership-cycle' as const, cycleKey};
        const activity = ctx.activity('follow-up', `Ownership cycle: scheduled ${type}: ${dueAt}`);
        const candidate = {...lead, version: lead.version + 1, updatedAt: ctx.date, followUps: [...lead.followUps, task], activities: [...lead.activities, activity]};
        if (candidate.followUps.length > 200 || candidate.activities.length > 400 || Buffer.byteLength(JSON.stringify(candidate)) > 250000) { skippedDeals++; break; }
        lead.followUps.push(task); lead.activities.push(activity); changed.set(lead.id, lead); created++;
      }
    }
    // One versioned write per changed lead, within the repository's transaction size limit.
    for (const lead of changed.values()) {
      const expected = lead.version; lead.version++; lead.updatedAt = ctx.date;
      await repo.crmWrite([ctx.write(lead, expected)]); leadsUpdated++;
    }
    return response(200, {data: {created, skippedDeals, leadsUpdated}});
  }
  if (path === '/users' && method === 'GET') { onlyKeys(query, []); return response(200, {data: await repo.users()}); }
  if (path === '/intake-token' && method === 'POST') {
    if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can rotate the intake token.');
    onlyKeys(parseBody(request.body), []); onlyKeys(query, []);
    const old = await repo.crmGet('intake', 'token'); const token = `${principal.tenantId}.${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(now.getTime() + INTAKE_TOKEN_LIFETIME_MS).toISOString();
    const record = {...ctx.base(), id: 'token', expiresAt, kind: 'intake' as const, hash: hash(token), version: (old?.version ?? 0) + 1, createdAt: old?.createdAt ?? ctx.date};
    await repo.crmWrite([ctx.write(record, old?.version ?? 0)]); return response(201, {data: {token, expiresAt}});
  }
  const [collection, rawId, action, taskId] = parts;
  if (!['customers', 'leads'].includes(collection) || parts.length > 4) throw missing();
  const id = rawId ? requireId(rawId) : undefined;
  if (method === 'GET' && !action) {
    if (id) {
      onlyKeys(query, []);
      if (collection === 'customers') {
        const customer = await repo.crmGet('customer', id); if (!customer) throw missing();
        const communications = (await repo.crmList('lead')).filter(l => l.customerId === id).flatMap(l => l.activities.filter(a => a.kind === 'communication').map(a => ({...publicActivity(a), leadId: l.id}))).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        const leads = (await repo.crmList('lead')).filter(l => l.customerId === id);
        const timeline: CustomerTimelineEntry[] = leads.flatMap(l => l.activities.map(a => ({timestamp: a.timestamp, kind: a.kind, summary: a.summary, leadId: l.id, ...(a.type ? {type: a.type} : {}), ...(a.direction ? {direction: a.direction} : {})})));
        for (const deal of (await repo.crmList('deal')).filter(d => d.customerId === id)) {
          const vehicle = await repo.get(deal.vehicleId); const label = vehicle ? `${vehicle.year} ${vehicle.make} ${vehicle.model}` : 'vehicle';
          timeline.push(...deal.history.map(h => ({timestamp: h.timestamp, kind: 'deal' as const, summary: `Deal ${h.status}: ${label}`, dealId: deal.id})));
        }
        timeline.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        return response(200, {data: {...customer, communications, timeline}});
      }
      const lead = await repo.crmGet('lead', id); if (!lead) throw missing(); return response(200, {data: await leadView(repo, lead, now)});
    }
    if (collection === 'customers') { onlyKeys(query, ['search']); const search = text(query.search ?? '', 'Search', 200, true).toLowerCase(); return response(200, {data: (await repo.crmList('customer')).filter(c => [c.name, c.email, c.phone].join(' ').toLowerCase().includes(search))}); }
    onlyKeys(query, ['search', 'stage', 'assignee', 'limit', 'offset']);
    const stageFilter = query.stage ? stage(query.stage) : undefined;
    if (query.assignee && query.assignee !== 'unassigned') requireId(query.assignee);
    const search = text(query.search ?? '', 'Search', 200, true).toLowerCase();
    const limit = pageNumber(query.limit, 100, 1, 500), offset = pageNumber(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const {leads, customers, total} = await repo.leadListPage({search, stage: stageFilter,
      assignee: query.assignee === 'unassigned' ? null : query.assignee || undefined, limit, offset});
    return response(200, {data: leads.map((lead, i) => ({...publicLead(lead), customer: customers[i], overdue: lead.followUps.some(t => isOverdue(t, now))})), total, limit, offset});
  }
  onlyKeys(query, []);
  if (!['POST', 'PUT'].includes(method)) throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  const b = parseBody(request.body);
  if (method === 'POST' && !id) {
    if (collection === 'leads') return response(201, {data: await createLead(repo, principal, b, now, {agent: request.agent})});
    const input = customerInput(b); const duplicateCustomerIds = await duplicates(repo, input);
    const customer: Customer = {...ctx.base(), kind: 'customer', ...input}; await repo.crmWrite([ctx.write(customer)]);
    return response(201, {data: {customer, duplicateCustomerIds}});
  }
  if (!id) throw missing();
  if (collection === 'customers' && method === 'PUT' && !action) {
    const old = await repo.crmGet('customer', id); if (!old) throw missing(); const expected = version(b.version); if (old.version !== expected) throw conflict();
    const {version: _, ...fields} = b; const customer = {...old, ...customerInput(fields), version: expected + 1, updatedAt: ctx.date};
    await repo.crmWrite([ctx.write(customer, expected)]); return response(200, {data: customer});
  }
  if (collection !== 'leads') throw missing();
  if (action === 'communications' && method === 'POST' && !taskId && b.captureId !== undefined) {
    onlyKeys(b, ['captureId', 'captureOwner', 'targetIsCapture', 'type', 'direction', 'summary', 'timestamp']);
    captureOwner(b, principal);
    const captureId = captureUuid(b.captureId);
    const key = captureKey(principal, captureId);
    const targetId = b.targetIsCapture === true ? captureKey(principal, captureUuid(id)) : id;
    const activity = {...ctx.activity('communication', text(b.summary, 'Summary', 2000)),
      captureId: key, ...(b.type === 'note' ? {type: 'note' as const} :
        {type: communicationType(b.type), direction: choice(b.direction, ['inbound', 'outbound'] as const, 'direction')}),
      timestamp: timestamp(b.timestamp, 'Communication timestamp')};
    for (let attempt = 0; attempt < 4; attempt++) {
      const lead = await repo.crmGet('lead', targetId);
      if (!lead) throw missing();
      if (lead.activities.some(entry => entry.captureId === key)) return response(201, {data: {captureId}});
      lead.activities.push(activity);
      checkLeadLimits(lead);
      const expected = lead.version++;
      lead.updatedAt = ctx.date;
      try {
        await repo.crmWrite([ctx.write(lead, expected)]);
        return response(201, {data: {captureId}});
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
      }
    }
    throw conflict();
  }
  const lead = await repo.crmGet('lead', id); if (!lead) throw missing(); const expected = version(b.version); if (lead.version !== expected) throw conflict();
  if (!action && method === 'PUT') {
    onlyKeys(b, ['version', 'stage', 'assigneeId', 'vehicleId']);
    const next = stage(b.stage); const refs = await references(repo, b.vehicleId, b.assigneeId);
    if (next !== lead.stage) lead.activities.push(ctx.activity('stage', `${lead.stage} → ${next}`));
    if (refs.assigneeId !== lead.assigneeId) lead.activities.push(ctx.activity('assignment', refs.assigneeId ? `Assigned to ${refs.assigneeId}` : 'Unassigned'));
    Object.assign(lead, refs, {stage: next});
  } else if (action === 'follow-ups' && method === 'POST' && !taskId) {
    onlyKeys(b, ['version', 'type', 'dueAt']); const task = {id: randomUUID(), type: communicationType(b.type), dueAt: timestamp(b.dueAt, 'Due date'), done: false};
    lead.followUps.push(task); lead.activities.push(ctx.activity('follow-up', `Scheduled ${task.type}: ${task.dueAt}`));
  } else if (action === 'follow-ups' && method === 'PUT' && taskId) {
    onlyKeys(b, ['version', 'done', 'dueAt', 'dismissed']);
    if (['done', 'dueAt', 'dismissed'].filter(key => key in b).length !== 1) throw invalid('Supply exactly one follow-up action.');
    const task = lead.followUps.find(t => t.id === requireId(taskId)); if (!task) throw missing();
    if ('done' in b) {
      if (typeof b.done !== 'boolean') throw invalid('Done must be a boolean.');
      if (task.done !== b.done) lead.activities.push(ctx.activity('follow-up', `${b.done ? 'Completed' : 'Reopened'} ${task.type}: ${task.dueAt}`)); task.done = b.done;
    } else if ('dueAt' in b) {
      const dueAt = timestamp(b.dueAt, 'Due date');
      lead.activities.push(ctx.activity('follow-up', `Snoozed ${task.type}: ${task.dueAt} → ${dueAt}`)); task.dueAt = dueAt;
    } else {
      if (typeof b.dismissed !== 'boolean') throw invalid('Dismissed must be a boolean.');
      if (!!task.dismissed !== b.dismissed) lead.activities.push(ctx.activity('follow-up', `${b.dismissed ? 'Dismissed' : 'Restored'} ${task.type}: ${task.dueAt}`)); task.dismissed = b.dismissed;
    }
  } else if (action === 'communications' && method === 'POST' && !taskId) {
    onlyKeys(b, ['version', 'type', 'direction', 'summary', 'timestamp']);
    lead.activities.push({...ctx.activity('communication', text(b.summary, 'Summary', 2000)), type: communicationType(b.type), direction: choice(b.direction, ['inbound', 'outbound'] as const, 'direction'), timestamp: timestamp(b.timestamp, 'Communication timestamp')});
  } else throw missing();
  checkLeadLimits(lead);
  lead.version++; lead.updatedAt = ctx.date; await repo.crmWrite([ctx.write(lead, expected)]);
  return response(200, {data: await leadView(repo, lead, now)});
}

function checkLeadLimits(lead: Lead): void {
  if (lead.activities.length > 400 || lead.followUps.length > 200 || Buffer.byteLength(JSON.stringify(lead)) > 250000) throw invalid('This lead has reached its activity limit.');
}
