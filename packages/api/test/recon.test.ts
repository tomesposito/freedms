import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleInput, VehicleView } from '@freedms/shared';
import { MemoryRepositories } from '../src/memory.js';
import { createHandler, type ApiRequest } from '../src/handler.js';
import { tools } from '../src/mcp/tools.js';
import { executeTool } from '../src/mcp/execute.js';
import { LocalTokens } from '../src/auth.js';
const now = new Date('2026-10-19T12:00:00Z');
const today = '2026-10-19';
// Synthetic test fixtures only; never imported by runtime code or seeded into local storage.
const input: VehicleInput = {mileage: null, stockNumber: 'recon-1', vin: '1HGCM82633A004352', year: 2003, make: 'Test make', model: 'Test model', trim: '', status: 'available', listPrice: 129999, cost: 100000, reconCosts: [{description: 'Test work', amount: 1999}], dateStocked: '2026-10-01', location: '', notes: ''};

async function setup(role: 'admin' | 'staff' = 'admin') {
  const repositories = new MemoryRepositories();
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  for (const tenantId of ['A', 'B']) await repositories.forTenant(tenantId).provision({id: tenantId, name: tenantId, createdAt: now.toISOString()}, {id: 'user', name: 'Test user'}, {tenantId, userId: 'user', role, active: true}, {id: `provision-${tenantId}`, tenantId, actorId: 'user', aggregateId: tenantId, aggregateVersion: 1, type: 'tenant.created', occurredAt: now.toISOString(), deliveryStatus: 'pending'});
  const claims = (tenant: string) => tokens.verify(tokens.issue('user', tenant));
  const handler = createHandler(repositories, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now);
  const call = async (tenant: string, method = 'GET', path = '/vehicles', body?: unknown, query?: ApiRequest['query']) => {
    const result = await handler({method, path, body: body === undefined ? undefined : JSON.stringify(body), query, claims: claims(tenant)});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  const callAgent = async (tenant: string, method = 'GET', path = '/vehicles', body?: unknown, query?: ApiRequest['query']) => {
    const result = await handler({method, path, body: body === undefined ? undefined : JSON.stringify(body), query, claims: claims(tenant), agent: true});
    return {status: result.statusCode, ...JSON.parse(result.body)};
  };
  return {repositories, call, callAgent};
}

test('creating a vehicle in recon seeds the default pipeline and stamps reconStartedAt', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  assert.equal(created.status, 201);
  const v = created.data as VehicleView;
  assert.equal(v.reconStartedAt, today);
  assert.equal(v.readyAt, null);
  assert.deepEqual(v.reconSteps?.map(s => s.name), ['Inspection', 'Mechanical', 'Body & paint', 'Tires', 'Detail', 'Photos']);
  assert.ok(v.reconSteps?.every(s => s.state === 'not-started' && s.ownerId === null && s.startedAt === null));
  assert.deepEqual(v.reconSteps?.map(s => s.sort), [0, 1, 2, 3, 4, 5]);
});

test('a vehicle stocked available has no recon fields; editing it into recon seeds the pipeline', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', input);
  const v = created.data as VehicleView;
  assert.equal(v.reconSteps, undefined);
  assert.equal(v.reconStartedAt, undefined);
  const updated = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', version: 1});
  assert.equal(updated.status, 200);
  assert.equal(updated.data.reconSteps.length, 6);
  assert.equal(updated.data.reconStartedAt, today);
  // A plain edit while in recon preserves the pipeline untouched.
  const edited = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', notes: 'note', version: 2});
  assert.deepEqual(edited.data.reconSteps, updated.data.reconSteps);
  // Leaving to available mid-pipeline does NOT stamp readyAt: the car was
  // pulled out, not finished.
  const pulled = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'available', version: 3});
  assert.equal(pulled.data.readyAt, null);
  // Re-entering keeps the unfinished pipeline and its original start date.
  const back = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', version: 4});
  assert.deepEqual(back.data.reconSteps, updated.data.reconSteps);
  assert.equal(back.data.reconStartedAt, today);
});

test('a finished car that re-enters recon starts a fresh run', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  let v = created.data as VehicleView;
  for (const step of v.reconSteps!) {
    const moved = await call('A', 'POST', `/vehicles/${v.id}/recon/steps/${step.id}`, {version: v.version, to: 'done'});
    v = moved.data as VehicleView;
  }
  assert.equal(v.readyAt, today);
  const available = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'available', version: v.version});
  assert.equal(available.data.readyAt, today);
  const again = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', version: available.data.version});
  assert.equal(again.status, 200);
  assert.equal(again.data.readyAt, null);
  assert.equal(again.data.reconStartedAt, today);
  assert.ok(again.data.reconSteps.every((s: {state: string}) => s.state === 'not-started'));
  assert.notDeepEqual(again.data.reconSteps.map((s: {id: string}) => s.id), v.reconSteps!.map(s => s.id));
});

test('a step-linked cost survives a second recon run through the edit flow (#244)', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  let v = created.data as VehicleView;
  const firstStepId = v.reconSteps![0].id;
  const linked = [{description: 'Test work', amount: 1999, stepId: firstStepId}];
  const withCost = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, version: v.version});
  assert.equal(withCost.status, 200);
  v = withCost.data as VehicleView;
  for (const step of v.reconSteps!) {
    const moved = await call('A', 'POST', `/vehicles/${v.id}/recon/steps/${step.id}`, {version: v.version, to: 'done'});
    assert.equal(moved.status, 200);
    v = moved.data as VehicleView;
  }
  assert.equal(v.readyAt, today);
  const available = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'available', reconCosts: linked, version: v.version});
  assert.equal(available.status, 200);
  // The edit form resubmits the cost lines as-is: the historical stepId must
  // not block re-entering recon.
  const again = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, version: available.data.version});
  assert.equal(again.status, 200, JSON.stringify(again).slice(0, 300));
  assert.deepEqual(again.data.reconCosts, linked);
  assert.equal(again.data.reconTotal, 1999);
  assert.equal(again.data.readyAt, null);
  assert.equal(again.data.reconStartedAt, today);
  assert.ok(again.data.reconSteps.every((s: {state: string}) => s.state === 'not-started'));
  assert.ok(!again.data.reconSteps.some((s: {id: string}) => s.id === firstStepId));
  assert.deepEqual(again.data.reconHistorySteps.map((s: {id: string}) => s.id), v.reconSteps!.map(s => s.id));
  // A later plain edit resubmitting the same lines still succeeds, and an
  // invented stepId is still rejected.
  const edited = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, notes: 'second pass', version: again.data.version});
  assert.equal(edited.status, 200);
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: [{description: 'x', amount: 1, stepId: 'invented-step'}], version: edited.data.version})).status, 400);
  // A real stepId from another vehicle is rejected too, and the preserved
  // history is server-managed: clients cannot write it directly.
  const other = await call('A', 'POST', '/vehicles', {...input, stockNumber: 'recon-9', vin: '1HGCM82633A004359', status: 'in recon'});
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: [{description: 'x', amount: 1, stepId: other.data.reconSteps[0].id}], version: edited.data.version})).status, 400);
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, reconHistorySteps: [], version: edited.data.version})).status, 400);
  // Tenant B cannot touch the vehicle or its preserved steps.
  assert.equal((await call('B', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, version: edited.data.version})).status, 404);
  assert.equal((await call('B', 'GET', `/vehicles/${v.id}`)).status, 404);
});

test('the start endpoint starts a fresh run on a finished vehicle and preserves its costs (#244)', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  let v = created.data as VehicleView;
  const firstStepId = v.reconSteps![0].id;
  const linked = [{description: 'Test work', amount: 1999, stepId: firstStepId}];
  const withCost = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'in recon', reconCosts: linked, version: v.version});
  v = withCost.data as VehicleView;
  for (const step of v.reconSteps!) {
    const moved = await call('A', 'POST', `/vehicles/${v.id}/recon/steps/${step.id}`, {version: v.version, to: 'done'});
    v = moved.data as VehicleView;
  }
  const available = await call('A', 'PUT', `/vehicles/${v.id}`, {...input, status: 'available', reconCosts: linked, version: v.version});
  assert.equal(available.status, 200);
  const restarted = await call('A', 'POST', `/vehicles/${v.id}/recon/start`, {version: available.data.version});
  assert.equal(restarted.status, 200, JSON.stringify(restarted).slice(0, 300));
  assert.equal(restarted.data.status, 'in recon');
  assert.deepEqual(restarted.data.reconCosts, linked);
  assert.ok(restarted.data.reconSteps.every((s: {state: string}) => s.state === 'not-started'));
  assert.ok(restarted.data.reconHistorySteps.some((s: {id: string}) => s.id === firstStepId));
  // The new run is unfinished, so a second start is rejected again.
  assert.equal((await call('A', 'POST', `/vehicles/${v.id}/recon/start`, {version: restarted.data.version})).status, 400);
});

test('a sold vehicle cannot start recon', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'sold'});
  assert.equal((await call('A', 'POST', `/vehicles/${created.data.id}/recon/start`, {version: 1})).status, 400);
});

test('start endpoint works for a legacy in-recon vehicle with no steps and sets status from available', async () => {
  const {call, repositories} = await setup();
  const created = await call('A', 'POST', '/vehicles', input);
  const v = created.data as VehicleView;
  const started = await call('A', 'POST', `/vehicles/${v.id}/recon/start`, {version: 1});
  assert.equal(started.status, 200);
  assert.equal(started.data.status, 'in recon');
  assert.equal(started.data.reconSteps.length, 6);
  const again = await call('A', 'POST', `/vehicles/${v.id}/recon/start`, {version: 2});
  assert.equal(again.status, 400);
  const startEvent = repositories.eventsForTest('A').find(e => e.action === 'recon-start');
  assert.ok(startEvent); assert.equal(startEvent.actorId, 'user'); assert.equal(startEvent.type, 'vehicle.updated');
});

test('step moves walk the pipeline, stamp dates, audit from/to, and set readyAt without flipping status', async () => {
  const {call, repositories} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  let v = created.data as VehicleView;
  const move = async (stepId: string, body: Record<string, unknown>) => {
    const result = await call('A', 'POST', `/vehicles/${v.id}/recon/steps/${stepId}`, {version: v.version, ...body});
    if (result.status === 200) v = result.data as VehicleView;
    return result;
  };
  const [inspection, mechanical] = v.reconSteps!;
  // Block requires a note.
  assert.equal((await move(inspection.id, {to: 'blocked'})).status, 400);
  const blocked = await move(inspection.id, {to: 'blocked', blockedNote: 'Waiting on: lift'});
  assert.equal(blocked.data.reconSteps[0].state, 'blocked');
  assert.equal(blocked.data.reconSteps[0].blockedNote, 'Waiting on: lift');
  // Owner assignment rides the same write; a foreign user id is rejected.
  assert.equal((await move(inspection.id, {to: 'in-progress', ownerId: 'nobody'})).status, 400);
  const started = await move(inspection.id, {to: 'in-progress', ownerId: 'user'});
  assert.equal(started.data.reconSteps[0].startedAt, today);
  assert.equal(started.data.reconSteps[0].ownerId, 'user');
  assert.equal(started.data.reconSteps[0].blockedNote, null);
  // Invalid jump: done cannot go back to in-progress.
  const done = await move(inspection.id, {to: 'done'});
  assert.equal(done.data.reconSteps[0].completedAt, today);
  assert.equal((await move(inspection.id, {to: 'in-progress'})).status, 400);
  // Finish or skip every remaining step; readyAt stamps, status stays in recon.
  for (const step of [...v.reconSteps!.slice(1)]) await move(step.id, {to: step.id === mechanical.id ? 'skipped' : 'done'});
  assert.equal(v.readyAt, today);
  assert.equal(v.status, 'in recon');
  // Reopening a step clears readyAt.
  const reopened = await move(mechanical.id, {to: 'not-started'});
  assert.equal(reopened.data.readyAt, null);
  assert.equal(reopened.data.reconSteps[1].completedAt, null);
  // The audit trail names who, when, and from/to for each move.
  const actions = repositories.eventsForTest('A').map(e => e.action).filter(Boolean);
  assert.ok(actions.includes('recon-step:Inspection:blocked->in-progress'));
  assert.ok(actions.includes('recon-step:Inspection:in-progress->done'));
  assert.ok(repositories.eventsForTest('A').every(e => e.actorId === 'user'));
});

test('step moves enforce optimistic concurrency and tenant isolation', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  const v = created.data as VehicleView;
  const stepId = v.reconSteps![0].id;
  assert.equal((await call('A', 'POST', `/vehicles/${v.id}/recon/steps/${stepId}`, {version: 99, to: 'done'})).status, 409);
  assert.equal((await call('B', 'POST', `/vehicles/${v.id}/recon/steps/${stepId}`, {version: 1, to: 'done'})).status, 404);
  assert.equal((await call('B', 'GET', `/vehicles/${v.id}`)).status, 404);
  assert.equal((await call('A', 'POST', `/vehicles/${v.id}/recon/steps/nope`, {version: 1, to: 'done'})).status, 404);
});

test('template is per-tenant, versioned, admin-written, and copied at start only', async () => {
  const {call} = await setup();
  const initial = await call('A', 'GET', '/settings/recon-template');
  assert.deepEqual(initial.data.steps, ['Inspection', 'Mechanical', 'Body & paint', 'Tires', 'Detail', 'Photos']);
  assert.equal(initial.data.version, 0);
  // Tenant B sees its own default, unaffected by A's edit below.
  const saved = await call('A', 'PUT', '/settings/recon-template', {version: 0, steps: ['Check-in', 'Wash']});
  assert.equal(saved.status, 200); assert.equal(saved.data.version, 1);
  assert.equal((await call('A', 'PUT', '/settings/recon-template', {version: 0, steps: ['X']})).status, 409);
  assert.deepEqual((await call('B', 'GET', '/settings/recon-template')).data.steps, ['Inspection', 'Mechanical', 'Body & paint', 'Tires', 'Detail', 'Photos']);
  // A car started now copies the custom template.
  const custom = await call('A', 'POST', '/vehicles', {...input, stockNumber: 'recon-2', vin: '1HGCM82633A004353', status: 'in recon'});
  assert.deepEqual(custom.data.reconSteps.map((s: {name: string}) => s.name), ['Check-in', 'Wash']);
  // Editing the template afterwards does not change the car in flight.
  await call('A', 'PUT', '/settings/recon-template', {version: 1, steps: ['Only step']});
  const reread = await call('A', 'GET', `/vehicles/${custom.data.id}`);
  assert.deepEqual(reread.data.reconSteps.map((s: {name: string}) => s.name), ['Check-in', 'Wash']);
  // Validation: duplicates and empty lists are rejected.
  assert.equal((await call('A', 'PUT', '/settings/recon-template', {version: 2, steps: ['Wash', 'wash']})).status, 400);
  assert.equal((await call('A', 'PUT', '/settings/recon-template', {version: 2, steps: []})).status, 400);
});

test('staff can move steps but cannot edit the template (D-R3)', async () => {
  const {call} = await setup('staff');
  assert.equal((await call('A', 'PUT', '/settings/recon-template', {version: 0, steps: ['X']})).status, 403);
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  assert.equal(created.status, 201);
  const stepId = created.data.reconSteps[0].id;
  const moved = await call('A', 'POST', `/vehicles/${created.data.id}/recon/steps/${stepId}`, {version: 1, to: 'done'});
  assert.equal(moved.status, 200);
});

test('recon cost lines accept an optional stepId and reconTotal is unchanged', async () => {
  const {call} = await setup();
  const created = await call('A', 'POST', '/vehicles', {...input, status: 'in recon'});
  const v = created.data as VehicleView;
  const stepId = v.reconSteps![0].id;
  const withLink = {...input, status: 'in recon' as const, reconCosts: [{description: 'Test work', amount: 1999, stepId}, {description: 'Unlinked', amount: 1}], version: 1};
  const updated = await call('A', 'PUT', `/vehicles/${v.id}`, withLink);
  assert.equal(updated.status, 200);
  assert.equal(updated.data.reconTotal, 2000);
  assert.equal(updated.data.reconCosts[0].stepId, stepId);
  assert.equal(updated.data.reconCosts[1].stepId, undefined);
  // Bad stepId shapes are rejected; recon fields cannot be forged on a write.
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...withLink, version: 2, reconCosts: [{description: 'x', amount: 1, stepId: 42}]})).status, 400);
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...withLink, version: 2, reconSteps: []})).status, 400);
  // A stepId from another vehicle (or nowhere) is rejected too.
  assert.equal((await call('A', 'PUT', `/vehicles/${v.id}`, {...withLink, version: 2, reconCosts: [{description: 'x', amount: 1, stepId: 'some-other-vehicle-step'}]})).status, 400);
});

test('a CSV import in recon seeds the pipeline', async () => {
  const {call} = await setup();
  const csv = 'year,make,model,vin,stock #,cost,price,mileage,notes,trim,status,date stocked,location\n2003,Honda,Accord,1HGCM82633A004352,IMP1,10000,15000,,,,in recon,2026-10-01,';
  const imported = await call('A', 'POST', '/vehicles/import', {csv});
  assert.equal(imported.status, 201, JSON.stringify(imported).slice(0, 200));
  assert.equal(imported.data.importedCount, 1);
  const listed = await call('A', 'GET', '/vehicles');
  const v = listed.data[0] as VehicleView;
  assert.equal(v.reconSteps?.length, 6);
  assert.equal(v.reconStartedAt, today);
});

test('move_recon_step via the tool registry lands identically to the UI move, and get_recon_board matches the board route (#233)', async () => {
  const {call, repositories} = await setup();
  const a = (await call('A', 'POST', '/vehicles', {...input, status: 'in recon'})).data as VehicleView;
  const b = (await call('A', 'POST', '/vehicles', {...input, stockNumber: 'recon-2', vin: '1HGCM82633A004353', status: 'in recon'})).data as VehicleView;
  // UI move on A.
  const ui = await call('A', 'POST', `/vehicles/${a.id}/recon/steps/${a.reconSteps![0].id}`, {version: 1, to: 'done'});
  assert.equal(ui.status, 200);
  // Tool move on B, through the registry/executor the assistant and MCP share.
  const handlerClaims = repositories.forTenant('A');
  void handlerClaims;
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  const claimsA = tokens.verify(tokens.issue('user', 'A'));
  const handler2 = createHandler(repositories, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now);
  const execute = async (req: ApiRequest) => handler2({...req, claims: claimsA});
  const tool = tools.find(x => x.name === 'move_recon_step')!;
  const moved = await executeTool(tool, {id: b.id, stepId: b.reconSteps![0].id, version: 1, to: 'done'}, claimsA, execute);
  assert.equal(moved.isError, false, moved.content[0]?.text);
  const bAfter = (await call('A', 'GET', `/vehicles/${b.id}`)).data as VehicleView;
  const aAfter = (await call('A', 'GET', `/vehicles/${a.id}`)).data as VehicleView;
  assert.deepEqual(bAfter.reconSteps, aAfter.reconSteps!.map((s, i) => ({...s, id: bAfter.reconSteps![i].id})));
  assert.equal(bAfter.version, aAfter.version); assert.equal(bAfter.readyAt, aAfter.readyAt);
  const actions = repositories.eventsForTest('A').map(e => e.action).filter(Boolean);
  assert.equal(actions.filter(x => x === 'recon-step:Inspection:not-started->done').length, 2);
  // A stale version through the tool fails the same way as the UI (409 conflict).
  const stale = await executeTool(tool, {id: b.id, stepId: b.reconSteps![1].id, version: 1, to: 'done'}, claimsA, execute);
  assert.equal(stale.isError, true); assert.match(stale.content[0].text, /CONFLICT/);
  // get_recon_board returns the same payload as GET /recon/board.
  const boardTool = tools.find(x => x.name === 'get_recon_board')!;
  const viaTool = await executeTool(boardTool, {}, claimsA, execute);
  assert.equal(viaTool.isError, false);
  const viaRoute = await call('A', 'GET', '/recon/board');
  assert.deepEqual((viaTool.structuredContent as {data: unknown}).data, viaRoute.data);
});

test('agent recon writes stamp actorType agent on the outbox; manual writes do not (#245)', async () => {
  const {call, callAgent, repositories} = await setup();
  // Manual start + step move: no actorType on either event.
  const manual = (await call('A', 'POST', '/vehicles', input)).data as VehicleView;
  const mStart = await call('A', 'POST', `/vehicles/${manual.id}/recon/start`, {version: 1});
  assert.equal(mStart.status, 200);
  const mStep = await call('A', 'POST', `/vehicles/${manual.id}/recon/steps/${mStart.data.reconSteps[0].id}`, {version: mStart.data.version, to: 'done'});
  assert.equal(mStep.status, 200);
  const manualEvents = repositories.eventsForTest('A').filter(e => e.aggregateId === manual.id && (e.action === 'recon-start' || e.action?.startsWith('recon-step:')));
  assert.equal(manualEvents.length, 2);
  assert.ok(manualEvents.every(e => !('actorType' in e) && e.actorId === 'user'));
  // Agent start + step move (the internal request shape MCP/assistant execution uses): both stamped.
  const agentCar = (await call('A', 'POST', '/vehicles', {...input, stockNumber: 'recon-agent', vin: '1HGCM82633A004360'})).data as VehicleView;
  const aStart = await callAgent('A', 'POST', `/vehicles/${agentCar.id}/recon/start`, {version: 1});
  assert.equal(aStart.status, 200, JSON.stringify(aStart).slice(0, 300));
  const aStep = await callAgent('A', 'POST', `/vehicles/${agentCar.id}/recon/steps/${aStart.data.reconSteps[0].id}`, {version: aStart.data.version, to: 'done'});
  assert.equal(aStep.status, 200, JSON.stringify(aStep).slice(0, 300));
  const agentEvents = repositories.eventsForTest('A').filter(e => e.aggregateId === agentCar.id && (e.action === 'recon-start' || e.action?.startsWith('recon-step:')));
  assert.equal(agentEvents.length, 2);
  assert.ok(agentEvents.every(e => e.actorType === 'agent' && e.actorId === 'user' && e.tenantId === 'A'));
  // Agent template write is stamped at the recon layer too.
  const before = repositories.eventsForTest('A').length;
  const tpl = await callAgent('A', 'PUT', '/settings/recon-template', {version: 0, steps: ['Check-in', 'Wash']});
  assert.equal(tpl.status, 200);
  const tplEvents = repositories.eventsForTest('A').slice(before).filter(e => e.type.startsWith('recon-template.'));
  assert.equal(tplEvents.length, 1);
  assert.equal(tplEvents[0].actorType, 'agent'); assert.equal(tplEvents[0].actorId, 'user');
  // Manual template write stays unstamped.
  const before2 = repositories.eventsForTest('A').length;
  const tpl2 = await call('A', 'PUT', '/settings/recon-template', {version: 1, steps: ['Check-in']});
  assert.equal(tpl2.status, 200);
  const tpl2Events = repositories.eventsForTest('A').slice(before2).filter(e => e.type.startsWith('recon-template.'));
  assert.equal(tpl2Events.length, 1);
  assert.ok(!('actorType' in tpl2Events[0]));
});

test('move_recon_step through the MCP tool registry persists an agent-stamped event (#245)', async () => {
  const {call, repositories} = await setup();
  const created = (await call('A', 'POST', '/vehicles', {...input, status: 'in recon'})).data as VehicleView;
  const tokens = new LocalTokens('test-secret-must-be-at-least-32-characters', () => now.getTime());
  const claimsA = tokens.verify(tokens.issue('user', 'A'));
  const handler2 = createHandler(repositories, {decode: async vin => ({vin, year: 2003, make: 'Test make', model: 'Test model', trim: '', warnings: []})}, () => now);
  const execute = async (req: ApiRequest) => handler2({...req, claims: claimsA});
  const tool = tools.find(x => x.name === 'move_recon_step')!;
  const before = repositories.eventsForTest('A').length;
  const moved = await executeTool(tool, {id: created.id, stepId: created.reconSteps![0].id, version: 1, to: 'done'}, claimsA, execute);
  assert.equal(moved.isError, false, moved.content[0]?.text);
  const events = repositories.eventsForTest('A').slice(before).filter(e => e.action?.startsWith('recon-step:'));
  assert.equal(events.length, 1);
  assert.equal(events[0].actorType, 'agent'); assert.equal(events[0].actorId, 'user'); assert.equal(events[0].tenantId, 'A');
});
