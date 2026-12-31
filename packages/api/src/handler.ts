import { appendVehicleNote, captureKey, captureUuid } from './capture.js';
import { clearVehiclePhotoParts, preparePhotoApproval, projectedPhotoUrls, publicBaseUrl, readVehiclePhotoUpload, removeVehiclePhotos, requireVehiclePhotoStore, selectVehiclePhotos, serveVehiclePhoto, stageVehiclePhotoPart, VEHICLE_PHOTO_BODY_LIMIT, vehiclePhotoBase, vehiclePhotoPartKeys } from './vehicle-photos.js';
import { createDealerSiteHandler, websiteSettings, type RateLimitBuckets as DealerRateLimitBuckets } from './dealer-site.js';
import { siteCopy } from './site-copy.js';
import { createPublicInventoryHandler, type RateLimitBuckets as PublicRateLimitBuckets } from './public-inventory.js';
export interface SharedRateLimitBuckets { dealerSite?: DealerRateLimitBuckets; publicInventory?: PublicRateLimitBuckets }
import { searchRecords } from './repository.js';
import { enterRecon, isKnownReconStep, reconTemplate, reconTemplateSteps, reconVehicle, startFreshReconRun } from './recon.js';
import { reconBoard } from './recon-board.js';
import { assistantSkillsEndpoint } from './assistant-skills.js';
import { billingAction, billingReturnUrl, stripeWebhook } from './assistant-stripe.js';
import { UnconfiguredStripeBilling, type StripeBilling } from './stripe.js';
import { AssistantBilling } from './assistant-billing.js';
import { assistantChat, type AssistantEntitlement } from './assistant.js';
import { UnconfiguredAssistantProvider, type AssistantProvider, type PhotoPrepImageEditor } from './assistant-provider.js';
import { registerMcpClient, deleteMcpRegistration, type RegistrationConfig } from './mcp/registration.js';
import { aiConnections } from './ai-connections.js';
import { ideas } from './ideas.js';
import type { TurnstileVerifier } from './turnstile.js';
import { submitAccessRequest, manageAccessRequests, canManageAccessRequests, type PilotOperator, type AccessRequestMail } from './access-requests.js';
import { oauthPaths, type McpOAuth } from './mcp/oauth.js';
import { createMcpHandler, isMcpPath } from './mcp/server.js';
import { mcpConfig, type McpConfig } from './mcp/auth.js';
import { compressResponse } from './compression.js';
import { signatures } from './signatures.js';
import { reportsP3 } from './reports-p3.js';
import { manageInvites, publicInvite } from './invites.js';
import { parts } from './parts.js';
import { service } from './service.js';
import { compliance } from './compliance.js';
import { reportsP2 } from './reports-p2.js';
import { dealerShare, publicShare } from './retail.js';
import { manageUsers } from './users.js';
import { credit, listCreditApplications } from './credit.js';
import { accounting } from './accounting.js';
import { fiProducts } from './fi.js';
import { documentControls } from './documents.js';
import { mfa } from './mfa.js';
import { dispatchWebhooks, scheduleWebhookDispatch, hostedWebhookSender, publicWebhookSender, guardWebhookSender, webhooks, type WebhookSender } from './webhooks.js';
import { feeds } from './feed.js';
import { inventoryImport } from './import.js';
import { migrationImport } from './migration.js';
import { analytics, analyticsFromEnv, track, type AnalyticsVendor } from './analytics.js';
import { quickEntry } from './quick-entry.js';
import { UnconfiguredProvider, type QuickEntryProvider } from './ai-provider.js';
import { reports } from './reports.js';
import { jacket, observeJacketCompletion } from './jacket.js';
import type { DocumentStore } from './document-store.js';
import { desking } from './desking.js';
import { crm, intake } from './crm.js';
import { randomUUID } from 'node:crypto';
import { effectiveVehiclePhotos, MAX_VEHICLE_PHOTOS, PHOTO_PREP_BODY_LIMIT, vehicleStatuses, type Session, type AuthClaims, type OutboxEvent, type Vehicle } from '@freedms/shared';
import { authorize, requireWrite } from './auth.js';
import { ApiError, conflict, missing, requireId } from './errors.js';
import { OPERATOR_TENANT_ID, type RepositoryFactory, type TenantRepository } from './repository.js';
import type { VinDecoder } from './vin.js';
import { pageNumber, invalid, object, onlyKeys, text, vehicleInput, version, view, vin } from './validation.js';
export interface ApiRequest { contentType?: string; cookie?: string; stripeSignature?: string; origin?: string; sourceIp?: string; authorization?: string; agent?: boolean; method: string; path: string; query?: Record<string, string | undefined>; body?: string; claims?: AuthClaims; intakeToken?: string; acceptEncoding?: string }
export interface ApiResponse { cookies?: string[]; statusCode: number; headers: Record<string, string>; body: string; isBase64Encoded?: boolean; /** Internal only, never serialized: the tenant a public site request bound to (#267 — the path segment may be a slug). */ resolvedTenantId?: string }
export function response(statusCode: number, body: unknown): ApiResponse {
  return {statusCode, headers: {'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'}, body: JSON.stringify(body)};
}
export function csvResponse(filename: string, body: string): ApiResponse {
  return {statusCode: 200, headers: {'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'}, body};
}
export function errorResponse(error: unknown): ApiResponse {
  if (error instanceof ApiError) return response(error.status, {error: {code: error.code, message: error.message}});
  // Do not log bodies, tokens, VINs, notes or provider responses.
  console.error('API operation failed', error instanceof Error ? error.name : 'UnknownError');
  return response(500, {error: {code: 'INTERNAL', message: 'The operation could not be completed.'}});
}
export function parseBody(body?: string, limit = 64 * 1024): Record<string, unknown> {
  if (!body || Buffer.byteLength(body) > limit) throw invalid(`A JSON body of at most ${limit} bytes is required.`);
  try { return object(JSON.parse(body)); } catch (error) { if (error instanceof ApiError) throw error; throw invalid('Invalid JSON body.'); }
}
export function createHandler(repositories: RepositoryFactory, decoder: VinDecoder, now = () => new Date(), documents?: DocumentStore, provider: QuickEntryProvider = new UnconfiguredProvider(), vendor: AnalyticsVendor = analyticsFromEnv({}), webhookSender: WebhookSender | undefined = undefined, options: {oauth?: McpOAuth; stripe?: StripeBilling; appBaseUrl?: string; assistantSeedLocalPlan?: boolean; assistantProvider?: AssistantProvider; photoPrepImageEditor?: PhotoPrepImageEditor; assistantEntitlement?: AssistantEntitlement; registration?: RegistrationConfig; pilotOperator?: PilotOperator; hosted?: boolean; mcp?: McpConfig; mail?: AccessRequestMail; turnstile?: TurnstileVerifier; rateLimitBuckets?: SharedRateLimitBuckets} = {}) {
  const photoBase = vehiclePhotoBase(options.appBaseUrl);
  const publicBase = publicBaseUrl(options.appBaseUrl);
  const publicInventory = createPublicInventoryHandler(documents, photoBase, publicBase, options.rateLimitBuckets?.publicInventory);
  const dealerSite = createDealerSiteHandler(photoBase, {provider: options.assistantProvider ?? new UnconfiguredAssistantProvider(), seedLocalPlan: options.assistantSeedLocalPlan === true && !options.hosted}, options.rateLimitBuckets?.dealerSite);
  const sender = guardWebhookSender(webhookSender ?? (options.hosted ? hostedWebhookSender() : publicWebhookSender()), options.hosted === true);
  const postCommit = async (repo: TenantRepository, defer = false) => {
    try {
      // Mutations already committed their outbox atomically. Dispatch claims deliveries
      // durably; the scheduled EventBridge drain covers missed in-process schedules.
      if (options.hosted && !defer) await dispatchWebhooks(repo, sender, now(), {maxDeliveries: 5});
      else scheduleWebhookDispatch(repo, sender, now());
    } catch (error) { console.error('Webhook dispatch failed', error instanceof Error ? error.name : 'UnknownError'); }
  };
  // A failed secret load must not reopen test entitlements to other users.
  const sandboxRestricted = options.hosted === true && options.stripe?.testMode !== false;
  const sandboxDenied = () => new ApiError(403, 'ASSISTANT_SANDBOX_RESTRICTED', 'Paid AI plans are not available yet. Join the waiting list in Account → AI assistant.');
  const handle = async (request: ApiRequest): Promise<ApiResponse> => {
    if (request.path.replace(/\/$/, '') === '/mcp/register') return registerMcpClient(request, repositories, now(), options.registration);
    if (oauthPaths.includes(request.path.replace(/\/$/, ''))) return options.oauth ? options.oauth.handle(request) : response(503, {error: 'temporarily_unavailable'});
    if (isMcpPath(request.path)) return mcp(request);
    try {
      if (request.method.toUpperCase() === 'POST' && request.path.replace(/\/$/, '') === '/intake/adf') {
        const result = await intake(request, repositories, now());
        // Intake has authenticated its tenant token before returning a successful mutation.
        if (result.statusCode >= 200 && result.statusCode < 300) {
          try { await postCommit(repositories.forTenant(request.intakeToken!.split('.')[0])); } catch { /* Preserve the committed intake. */ }
        }
        return compressResponse(result, request.acceptEncoding);
      }
      if (request.path.replace(/\/$/, '').startsWith('/share/')) {
        const {result, tenantId} = await publicShare(request, repositories, now(), documents);
        if (request.method.toUpperCase() === 'POST' && result.statusCode >= 200 && result.statusCode < 300) {
          try { await postCommit(repositories.forTenant(tenantId)); } catch { /* Preserve the committed buyer mutation. */ }
        }
        return compressResponse(result, request.acceptEncoding);
      }
      if (/^\/public\/[^/]+\/site(?:\/|$)/.test(request.path)) {
        const result = await dealerSite(request, repositories, now());
        // #267 trap: dispatch for the tenant the site handler actually
        // bound (reported on the response), never the raw path segment —
        // a slug or alias segment is not a tenant id. The internal field
        // is consumed here and stripped before the response leaves.
        const resolvedTenantId = result.resolvedTenantId;
        delete result.resolvedTenantId;
        if (request.method.toUpperCase() === 'POST' && result.statusCode === 200 && resolvedTenantId) {
          try { await postCommit(repositories.forTenant(resolvedTenantId)); } catch { /* Keep committed lead successful. */ }
        }
        return compressResponse(result, request.acceptEncoding);
      }
      if (request.path.startsWith('/public/')) return compressResponse(await publicInventory(request, repositories, now()), request.acceptEncoding);
      if (request.path.startsWith('/invite/')) return compressResponse(await publicInvite(request, repositories, now(), options.hosted), request.acceptEncoding);
      if (request.path.replace(/\/$/, '') === '/access-requests') return compressResponse(await submitAccessRequest(request, repositories, now(), options.mail, options.turnstile), request.acceptEncoding);
      if (request.path.replace(/\/$/, '') === '/assistant/billing/webhook' && request.method.toUpperCase() === 'POST') {
        await stripeWebhook(repositories, options.stripe ?? new UnconfiguredStripeBilling(), request.body ?? '', request.stripeSignature, now(), sandboxRestricted ? options.pilotOperator ?? null : undefined);
        return response(200, {received: true});
      }
      if (!request.claims) throw new ApiError(401, 'UNAUTHORIZED', 'Sign in to continue.');
      const {principal, repository} = await authorize(request.claims, repositories);
      const method = request.method.toUpperCase(); const path = request.path.replace(/\/$/, '');
      const sandboxAllowed = !sandboxRestricted || canManageAccessRequests(principal, options.pilotOperator);
      const billingConfigured = sandboxAllowed && (options.stripe?.configured ?? false) && (options.assistantProvider?.configured ?? false);
      const billingTestMode = sandboxAllowed && (options.stripe?.testMode ?? false);
      // Attribute atomic writes from MCP to the connecting user without changing REST events.
      const agentEvent = (event: OutboxEvent): OutboxEvent => ({...event, actorType: 'agent'});
      const agentWrites: Pick<TenantRepository, 'crmWrite' | 'saveMember' | 'saveWebhookEndpoint' | 'saveFeedConfig' | 'appendFeedRun'> = {
        crmWrite: (writes, vehicles) => repository.crmWrite(writes.map(write => ({...write, event: agentEvent(write.event)})), vehicles),
        saveMember: (user, member, expected, event) => repository.saveMember(user, member, expected, agentEvent(event)),
        saveWebhookEndpoint: (record, expected, event) => repository.saveWebhookEndpoint(record, expected, agentEvent(event)),
        saveFeedConfig: (record, expected, event) => repository.saveFeedConfig(record, expected, agentEvent(event)),
        appendFeedRun: (record, event) => repository.appendFeedRun(record, agentEvent(event)),
      };
      const repo = request.agent ? new Proxy(repository, {get(target, key) {
        if (Object.hasOwn(agentWrites, key)) return agentWrites[key as keyof typeof agentWrites];
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }}) : repository;

      const photoRoute = /^\/vehicles\/([^/]+)\/photos$/.exec(path);
      const execute = async (): Promise<ApiResponse> => {
        if (path === '/settings/website') return websiteSettings(request, principal, repo, now(), repositories);
        if (path === '/settings/website-copy' || path.startsWith('/settings/website-copy/')) {
          // Drafting spends on the provider: the hosted sandbox gate that
          // covers /assistant/ paths covers this spend too.
          if (!sandboxAllowed && (path === '/settings/website-copy/draft' || path === '/settings/website-copy/draft-batch') && method === 'POST') throw sandboxDenied();
          return siteCopy(request, principal, repo, now(), {provider: options.assistantProvider ?? new UnconfiguredAssistantProvider(), billing: new AssistantBilling(repository, now, options.assistantSeedLocalPlan === true && !options.hosted)});
        }
        if (path === '/settings/recon-template') return reconTemplate(request, principal, repo, now(), request.agent);
        if (path === '/recon/board') {
          if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          onlyKeys(request.query ?? {}, []);
          return response(200, {data: await reconBoard(repo, now())});
        }
        if (!sandboxAllowed && path.startsWith('/assistant/') &&
            !(path === '/assistant/admin' && method === 'GET') &&
            !(path === '/assistant/admin/waitlist' && ['POST', 'DELETE'].includes(method))) throw sandboxDenied();
        if (path === '/search' && method === 'GET') {
          onlyKeys(request.query ?? {}, ['q']);
          return response(200, {data: await searchRecords(repository, text(request.query?.q ?? '', 'Search', 200, true))});
        }
        const billing = new AssistantBilling(repository, now, options.assistantSeedLocalPlan === true && !options.hosted);
        const adminData = (data: Awaited<ReturnType<AssistantBilling['admin']>>) =>
          ({...data, users: sandboxRestricted ? data.users.filter(user => user.userId === principal.userId) : data.users, billingConfigured, billingTestMode});
        if (/^\/assistant\/admin\/billing\/(checkout|topup|portal|seats)$/.test(path) && method === 'POST') {
          if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can manage billing.');
          if (path.endsWith('/checkout') && !options.assistantProvider?.configured) throw new ApiError(503, 'ASSISTANT_UNAVAILABLE', 'The AI assistant must be configured before purchasing access.');
          const action = path.split('/').at(-1)!, input = request.body ? parseBody(request.body) : {};
          if (sandboxRestricted && ['checkout', 'seats'].includes(action)) {
            if (input.userIds !== undefined && (!Array.isArray(input.userIds) || input.userIds.length !== 1 || input.userIds[0] !== principal.userId))
              throw new ApiError(403, 'ASSISTANT_SANDBOX_RESTRICTED', 'Sandbox AI access can only be assigned to the app super admin.');
            input.userIds = [principal.userId];
          }
          return response(200, {data: await billingAction(repository, options.stripe ?? new UnconfiguredStripeBilling(), principal, action,
            input, billingReturnUrl(options.appBaseUrl, request.origin, options.hosted === true), now())});
        }
        if (path === '/assistant/admin/waitlist' && (method === 'POST' || method === 'DELETE')) {
          if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can manage the AI assistant.');
          if (method === 'POST' && billingConfigured) throw new ApiError(409, 'ASSISTANT_WAITLIST_UNAVAILABLE', 'Billing is set up. Subscribe to start a plan.');
          const data = method === 'POST' ? await billing.joinWaitlist(principal, request.body ? parseBody(request.body) : {}, !sandboxAllowed)
            : await billing.leaveWaitlist(principal, !sandboxAllowed);
          return response(200, {data: adminData(data)});
        }
        if ((path === '/assistant/admin' && method === 'GET') || (path === '/assistant/admin/settings' && method === 'PUT')) {
          if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can manage the AI assistant.');
          const data = method === 'PUT' ? await billing.updateSettings(principal, parseBody(request.body)) : await billing.admin(principal, !sandboxAllowed);
          return response(200, {data: adminData(data)});
        }
        if (path === '/assistant/pool' && method === 'GET') return response(200, {data: await billing.pool(principal)});
        if (path === '/assistant/usage' && method === 'GET') return response(200, {data: await billing.usage(principal)});
        if ((path === '/assistant/skills' && method === 'GET') || (['/assistant/skills/run', '/assistant/skills/apply'].includes(path) && method === 'POST')) return assistantSkillsEndpoint(request, principal, options.assistantEntitlement ?? billing, handle, now(), options.assistantProvider, options.photoPrepImageEditor);
        if (path === '/assistant/chat' && method === 'POST') return assistantChat(request, principal, options.assistantProvider ?? new UnconfiguredAssistantProvider(), options.assistantEntitlement ?? billing, handle);
        if (/^\/ai-connections(\/|$)/.test(path)) return await aiConnections(request, principal, repositories, now());
        if (/^\/(ideas|admin\/ideas)(\/|$)/.test(path)) return await ideas(request, principal, repositories, now(), options.pilotOperator);
        if (path === '/admin/mcp-clients' || path.startsWith('/admin/mcp-clients/')) {
          if (!canManageAccessRequests(principal, options.pilotOperator)) throw new ApiError(403, 'FORBIDDEN', 'Only the pilot operator can manage registered clients.');
          if (path === '/admin/mcp-clients' && method === 'GET') return response(200, {data: await repositories.forTenant(OPERATOR_TENANT_ID).mcpRegistrations()});
          const match = /^\/admin\/mcp-clients\/([^/]+)$/.exec(path);
          if (!match || method !== 'DELETE') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          if (!options.registration) throw new ApiError(503, 'UNAVAILABLE', 'Registration is not configured.');
          await deleteMcpRegistration(repositories, options.registration, requireId(match[1]));
          return response(200, {data: {deleted: true}});
        }
        if (/^\/admin\/access-requests(\/|$)/.test(path)) return await manageAccessRequests(request, principal, repositories, now(), options.pilotOperator);
        if (path === '/admin/assistant-waitlist' && method === 'GET') {
          if (!canManageAccessRequests(principal, options.pilotOperator)) throw new ApiError(403, 'FORBIDDEN', 'Only the pilot operator can view the AI waiting list.');
          if (!repositories.assistantWaitlistQueue) throw new ApiError(503, 'UNAVAILABLE', 'The AI waiting list is unavailable.');
          const queue = await repositories.assistantWaitlistQueue();
          const names = new Map(await Promise.all([...new Set(queue.map(entry => entry.tenantId))].map(async id => [id, (await repositories.forTenant(id).tenant())?.name ?? id] as const)));
          return response(200, {data: queue.map(entry => ({...entry, tenantName: names.get(entry.tenantId)})).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))});
        }
        if (options.hosted && ((path === '/admin/users' && method === 'POST') || /^\/(account|admin)\/mfa(\/|$)/.test(path)))
          throw new ApiError(403, 'HOSTED_ACCOUNT_MANAGEMENT', 'Pilot accounts and authenticator recovery are managed by the pilot operator.');
        if (/^\/deals\/[^/]+\/(buyers-order\/signatures|documents\/[^/]+\/(signatures|replace))$/.test(path) || /^\/service\/repair-orders\/[^/]+\/signatures$/.test(path)) return await signatures(request, principal, repository, now(), documents);
        if (/^\/(parts|service|accounting)(\/|$)/.test(path)) {
          if (path.startsWith('/accounting')) return await accounting(request, principal, repo, now());
          return path.startsWith('/parts') ? await parts(request, principal, repo, now()) : await service(request, principal, repo, now(), documents);
        }
        if (/^\/compliance(\/|$)/.test(path) || /^\/deals\/[^/]+\/(compliance|compliance-checks)(\/|$)/.test(path)) return await compliance(request, principal, repository, now());
        if (/^\/documents(\/|$)/.test(path)) return await documentControls(request, principal, repo, now(), documents);
        if (/^\/admin\/invites(\/|$)/.test(path)) return await manageInvites(request, principal, repo, now());
        if (path === '/admin/terms-acceptance') {
          if (principal.role !== 'admin') throw new ApiError(403, 'FORBIDDEN', 'Only administrators can view acceptance.');
          if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          onlyKeys(request.query ?? {}, []);
          return response(200, {data: await repository.crmGet('terms-acceptance', 'signup') ?? null});
        }
        if (/^\/admin\/users(\/|$)/.test(path)) return await manageUsers(request, principal, repo, now());
        if (/^\/(account|admin)\/mfa(\/|$)/.test(path)) return await mfa(request, principal, repository, now());
        if (/^\/webhooks(\/|$)/.test(path)) return await webhooks(request, principal, repo, now(), sender, options.hosted);
        const record = (data: import('@freedms/shared').BehavioralEvent) => track(repository, principal, now(), data, vendor);
        if (/^\/analytics(\/|$)/.test(path)) return await analytics(request, principal, repository, record);
        if (/^\/quick-entry(\/|$)/.test(path)) return await quickEntry(request, principal, repository, now(), provider);
        if (/^\/fi-products(\/|$)/.test(path)) return await fiProducts(request, principal, repository, now(), request.agent);
        if (path === '/credit-applications') return await listCreditApplications(request, principal, repo);
        if (/^\/feeds(\/|$)/.test(path)) return await feeds(request, principal, repo, now(), photoBase, publicBase);
        if (/^\/reports\/(technicians|departments|forecasts)([/.]|$)/.test(path)) return await reportsP3(request, repository, now());
        if (/^\/reports\/(turn|fi|custom|saved)([/.]|$)/.test(path)) return await reportsP2(request, principal, repo, now());
        if (/^\/reports(\/|$)/.test(path)) return await reports(request, repository, now(), record);
        if (/^\/(deals|settings)(\/|$)/.test(path)) {
          const command = () => /^\/deals\/[^/]+\/share(\/|$)/.test(path) ? dealerShare(request, principal, repository, now()) : /^\/deals\/[^/]+\/(credit-application|payoff-quotes)(\/|$)/.test(path) ? credit(request, principal, repository, now(), request.agent) : /^\/deals\/[^/]+\/(jacket|documents)(\/|$)/.test(path)
            ? jacket(request, principal, repo, now(), documents)
            : desking(request, principal, repository, now(), request.agent);
          return ['POST', 'PUT'].includes(method) && path.startsWith('/deals/')
            ? await observeJacketCompletion(repository, requireId(path.split('/')[2]), record, command)
            : await command();
        }
        if (/^\/(customers|leads|users|intake-token|equity-mining|ownership-cycle)(\/|$)/.test(path)) return await crm(request, principal, repository, now());
        if (method === 'GET' && path === '/session') {
          const user = (await repository.users()).find(user => user.id === principal.userId);
          const data: Session = {
            canManagePilotRequests: canManageAccessRequests(principal, options.pilotOperator),
            principal, tenant: await repository.tenant(), offlineCaptureEnabled: (await repository.crmGet('settings', 'workspace'))?.offlineCaptureEnabled ?? true, mfaEnabled: (await repository.mfa(principal.userId))?.enabled ?? false,
            user: user ? {id: user.id, name: user.name, email: user.email ?? null} : null,
          };
          return response(200, {data});
        }
        if (method === 'GET' && path.startsWith('/vin/')) return response(200, {data: await decoder.decode(vin(decodeURIComponent(path.slice(5))))});
        if (/^\/migration(\/|$)/.test(path)) return await migrationImport(request, principal, repository, now(), decoder);
        if (/^\/vehicles\/imports?(\/|$)/.test(path)) return await inventoryImport(request, principal, repository, now(), decoder);
        const date = now();
        const event = (type: OutboxEvent['type'], aggregateId: string, aggregateVersion: number): OutboxEvent => ({id: randomUUID(), tenantId: principal.tenantId, actorId: principal.userId, ...(request.agent ? {actorType: 'agent' as const} : {}), type, aggregateId, aggregateVersion, occurredAt: date.toISOString(), deliveryStatus: 'pending'});

        if (photoRoute) {
          if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          requireWrite(principal, method);
          const existing = await repository.get(requireId(photoRoute[1]));
          if (!existing) throw missing();
          const input = parseBody(request.body, VEHICLE_PHOTO_BODY_LIMIT);
          const store = requireVehiclePhotoStore(documents, principal.tenantId);
          const keys = vehiclePhotoPartKeys(existing.id, principal.userId, input.uploadId);
          if (input.discard === true) {
            onlyKeys(input, ['uploadId', 'discard']);
            await clearVehiclePhotoParts(store, keys);
            return response(200, {data: null});
          }
          // Offline capture completion check (#273): the uploadId is the
          // captureId. Once an uploadId has landed, every replay is a
          // no-op success: a finalize returns the vehicle as it stands —
          // no duplicate photo, no 409, even if the version moved or the
          // vehicle has since filled — and a restaged part is accepted
          // and ignored, so a lost finalize response can never strand a
          // photo that is already on the record behind the 20-photo cap.
          const isFinalize = input.part === undefined && input.discard !== true && input.probe !== true;
          const captureKeyForUpload = captureKey(principal, captureUuid(input.uploadId));
          if (existing.photoCaptures?.includes(captureKeyForUpload)) {
            if (isFinalize) {
              await clearVehiclePhotoParts(store, keys);
              return response(201, {data: view(existing, date, photoBase)});
            }
            if (input.part !== undefined) return response(202, {data: null});
          }
          if (input.probe === true) {
            onlyKeys(input, ['uploadId', 'probe']);
            const staged: number[] = [];
            const present = await Promise.all(keys.map(key => store.get(key)));
            present.forEach((part, index) => { if (part) staged.push(index); });
            return response(200, {data: {staged}});
          }
          const expected = version(input.version);
          if (existing.version !== expected) throw conflict();
          const photos = effectiveVehiclePhotos(existing);
          if (photos.length >= MAX_VEHICLE_PHOTOS) throw invalid('Use at most 20 vehicle photos.');
          if (input.part !== undefined) {
            await stageVehiclePhotoPart(store, keys, input);
            return response(202, {data: null});
          }
          const upload = await readVehiclePhotoUpload(input, existing.id, date, store, keys);
          const vehicle: Vehicle = {...existing, photos: [...photos, upload.photo], photoCaptures: [...(existing.photoCaptures ?? []), captureKeyForUpload!], version: expected + 1, updatedAt: date.toISOString()};
          vehicle.photoUrls = projectedPhotoUrls(vehicle, photoBase);
          try {
            const writes = await Promise.allSettled(upload.files.map(([key, bytes]) => store.put(key, bytes)));
            const failed = writes.find(write => write.status === 'rejected');
            if (failed) throw failed.reason;
            await repository.update(vehicle, expected, event('vehicle.updated', vehicle.id, vehicle.version));
          } catch (error) {
            // A concurrent finalize of the same upload, or a commit whose
            // response was lost, can leave this photo already on the
            // vehicle: then the upload has landed — return it, and never
            // delete files a committed record points at.
            const fresh = await repository.get(existing.id).catch(() => undefined);
            if (fresh?.photoCaptures?.includes(captureKeyForUpload)) {
              // The capture landed, but not necessarily with this attempt's
              // photo: a concurrent finalize mints a fresh random photo id,
              // so the winner's committed photo has a different id and this
              // attempt's uploaded files are referenced by nothing. Delete
              // exactly those — and only those: if this attempt's own id is
              // the committed one, its files are the ones the record points
              // at and must stay. Cleanup failure never fails the finalize
              // (removeVehiclePhotos logs and swallows per-key failures).
              const committed = effectiveVehiclePhotos(fresh).some(photo => photo.source === 'upload' && photo.id === upload.photo.id);
              if (!committed) await removeVehiclePhotos(store, {...vehicle, photos: [upload.photo]});
              await clearVehiclePhotoParts(store, keys);
              return response(201, {data: view(fresh, date, photoBase)});
            }
            await removeVehiclePhotos(store, {...vehicle, photos: [upload.photo]});
            throw error;
          }
          await clearVehiclePhotoParts(store, keys);
          return response(201, {data: view(vehicle, date, photoBase)});
        }
        // Staff photo reads (#213): authenticated and tenant-scoped, so a
        // vehicle's uploaded photos stay visible to its own dealership's
        // staff in any status, while the public route keeps its
        // available-only gate. Read-only; requireWrite does not apply.
        const staffPhotoRoute = /^\/vehicles\/([^/]+)\/photo-files\/([\w-]{1,128})$/.exec(path);
        if (staffPhotoRoute) {
          if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          return serveVehiclePhoto(repository, staffPhotoRoute[2], documents?.forTenant(principal.tenantId),
            {staff: true, vehicleId: requireId(staffPhotoRoute[1])});
        }
        // Recon pipeline (#230): start stamps reconStartedAt and copies the
        // tenant template; step moves are versioned, audited writes.
        const reconStartRoute = /^\/vehicles\/([^/]+)\/recon\/start$/.exec(path);
        const reconStepRoute = /^\/vehicles\/([^/]+)\/recon\/steps\/([^/]+)$/.exec(path);
        if (reconStartRoute || reconStepRoute) {
          if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          requireWrite(principal, method);
          const updated = await reconVehicle(request, principal, repo, date, requireId((reconStartRoute ?? reconStepRoute)![1]), reconStepRoute ? requireId(reconStepRoute[2]) : undefined, request.agent);
          return response(200, {data: view(updated, date, photoBase)});
        }
        const notesRoute = /^\/vehicles\/([^/]+)\/notes$/.exec(path);
        if (notesRoute) {
          if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
          requireWrite(principal, method);
          onlyKeys(request.query ?? {}, []);
          const id = requireId(notesRoute[1]);
          return response(201, {data: await appendVehicleNote(repository, principal, id, parseBody(request.body),
            next => event('vehicle.updated', id, next))});
        }
        if (path !== '/vehicles' && !/^\/vehicles\/[^/]+$/.test(path)) throw new ApiError(404, 'NOT_FOUND', 'Endpoint not found.');
        const id = path === '/vehicles' ? undefined : requireId(path.split('/')[2]);
        if (method === 'GET') {
          if (id) { const vehicle = await repository.get(id); if (!vehicle) throw missing(); return response(200, {data: view(vehicle, now(), photoBase)}); }
          const query = request.query ?? {};
          onlyKeys(query, ['status', 'search', 'limit', 'offset']);
          if (query.status && !vehicleStatuses.includes(query.status as typeof vehicleStatuses[number])) throw invalid('Invalid status filter.');
          const limit = pageNumber(query.limit, 100, 1, 500), offset = pageNumber(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
          const {vehicles, total} = await repository.listPage({limit, offset, status: query.status as typeof vehicleStatuses[number] | undefined, search: query.search ? text(query.search, 'Search', 200) : undefined});
          return response(200, {data: vehicles.map(v => view(v, now(), photoBase)), total, limit, offset});
        }
        if (!((method === 'POST' && !id) || (['PUT', 'DELETE'].includes(method) && id))) throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        requireWrite(principal, method);
        const body = parseBody(request.body, method === 'PUT' ? PHOTO_PREP_BODY_LIMIT : undefined);
        if (method === 'POST') {
          const {photos, ...fields} = body;
          const input = vehicleInput(fields, date);
          const vehicle: Vehicle = {...input, id: randomUUID(), tenantId: principal.tenantId, version: 1, createdAt: date.toISOString(), updatedAt: date.toISOString()};
          if (input.status === 'in recon') Object.assign(vehicle, enterRecon(vehicle, await reconTemplateSteps(repository), date.toISOString().slice(0, 10)));
          if (vehicle.reconCosts.some(item => item.stepId && !isKnownReconStep(vehicle, item.stepId))) throw invalid('A recon cost line must link to a step on this vehicle.');
          if (photos !== undefined) { vehicle.photos = selectVehiclePhotos(photos); vehicle.photoUrls = projectedPhotoUrls(vehicle, photoBase); }
          await repository.create(vehicle, event('vehicle.created', vehicle.id, 1));
          return response(201, {data: view(vehicle, date, photoBase)});
        }
        const existing = await repository.get(id!); if (!existing) throw missing();
        const expected = version(body.version); if (existing.version !== expected) throw conflict();
        if (method === 'DELETE') {
          onlyKeys(body, ['version']);
          if ((await repository.crmList('deal')).some(d => d.vehicleId === id)) throw conflict();
          await repository.delete(id!, expected, event('vehicle.deleted', id!, expected + 1));
          await removeVehiclePhotos(documents?.forTenant(principal.tenantId), existing);
          return response(200, {data: {id}});
        }
        const {version: _version, photos, photoPrep, ...fields} = body;
        // An assistant editing unrelated fields does not receive the notes.
        // Preserve the version-checked record even across separate chat turns.
        if (request.agent && fields.notes === undefined) fields.notes = existing.notes;
        const prepared = photoPrep === undefined ? undefined : preparePhotoApproval(photoPrep, existing, date);
        if (prepared) {
          onlyKeys(body, ['version', 'photoPrep']);
          const {id: _id, tenantId: _tenant, version: _existingVersion, createdAt: _created, updatedAt: _updated,
            photos: _photos, photoUrls: _urls, noteCaptures: _captures, photoCaptures: _photoCaptures, reconSteps: _steps, reconHistorySteps: _historySteps, reconStartedAt: _started, readyAt: _ready, ...current} = existing;
          Object.assign(fields, current, prepared.fields);
        }
        const vehicle: Vehicle = {...vehicleInput(fields, date), ...(fields.photoUrls === undefined && existing.photoUrls ? {photoUrls: existing.photoUrls} : {}), ...(fields.listingDescription === undefined && existing.listingDescription !== undefined ? {listingDescription: existing.listingDescription} : {}), id: existing.id, tenantId: principal.tenantId, version: expected + 1, createdAt: existing.createdAt, updatedAt: date.toISOString()};
        if (prepared) vehicle.photos = prepared.photos;
        else if (photos !== undefined) vehicle.photos = selectVehiclePhotos(photos, existing);
        else if (existing.photos) {
          if (fields.photoUrls === undefined) vehicle.photos = existing.photos;
          else {
            const uploads = new Map(existing.photos.flatMap((photo, index) =>
              photo.source === 'upload' ? [[existing.photoUrls?.[index], photo]] : []));
            vehicle.photos = vehicle.photoUrls!.map(url => {
              const photo = uploads.get(url);
              uploads.delete(url);
              return photo ?? {source: 'url', url};
            });
          }
        }
        // Recon fields are server-managed (#230): a normal edit preserves
        // them; only status transitions stamp them.
        if (existing.noteCaptures) vehicle.noteCaptures = existing.noteCaptures;
        if (existing.photoCaptures) vehicle.photoCaptures = existing.photoCaptures;
        if (existing.reconSteps) vehicle.reconSteps = existing.reconSteps;
        if (existing.reconHistorySteps) vehicle.reconHistorySteps = existing.reconHistorySteps;
        if (existing.reconStartedAt !== undefined) vehicle.reconStartedAt = existing.reconStartedAt;
        if (existing.readyAt !== undefined) vehicle.readyAt = existing.readyAt;
        const reconToday = date.toISOString().slice(0, 10);
        if (existing.status !== 'in recon' && vehicle.status === 'in recon') {
          if (existing.readyAt) {
            // A car that finished recon and comes back starts a fresh run:
            // a new template copy, a new start date, no ready date. The old
            // run's steps are preserved as history (#244) so its step-linked
            // cost lines stay valid below.
            const fresh = startFreshReconRun(vehicle, await reconTemplateSteps(repository), reconToday);
            vehicle.reconSteps = fresh.reconSteps; vehicle.reconHistorySteps = fresh.reconHistorySteps; vehicle.reconStartedAt = fresh.reconStartedAt; vehicle.readyAt = null;
          } else if (!vehicle.reconSteps?.length) Object.assign(vehicle, enterRecon(vehicle, await reconTemplateSteps(repository), reconToday));
        }
        // Leaving to available stamps readyAt only when the pipeline is
        // finished (or was never started): a car pulled out mid-pipeline is
        // not recorded as ready.
        if (existing.status === 'in recon' && vehicle.status === 'available' && vehicle.reconStartedAt && !vehicle.readyAt
          && (!vehicle.reconSteps?.length || vehicle.reconSteps.every(s => s.state === 'done' || s.state === 'skipped'))) vehicle.readyAt = reconToday;
        // Cost lines may only link to this vehicle's own steps, current
        // run or a preserved prior run (#244).
        if (vehicle.reconCosts.some(item => item.stepId && !isKnownReconStep(vehicle, item.stepId))) throw invalid('A recon cost line must link to a step on this vehicle.');
        if (vehicle.photos) vehicle.photoUrls = projectedPhotoUrls(vehicle, photoBase);
        const store = prepared?.uploads.length ? requireVehiclePhotoStore(documents, principal.tenantId) : undefined;
        try {
          if (store) {
            const writes = await Promise.allSettled(prepared!.uploads.flatMap(upload => upload.files.map(([key, bytes]) => store.put(key, bytes))));
            const failed = writes.find(write => write.status === 'rejected');
            if (failed) throw failed.reason;
          }
          await repository.update(vehicle, expected, event('vehicle.updated', id!, vehicle.version));
        } catch (error) {
          if (store) await removeVehiclePhotos(store, {...vehicle, photos: prepared!.uploads.map(upload => upload.photo)});
          throw error;
        }
        await removeVehiclePhotos(documents?.forTenant(principal.tenantId), existing, vehicle);
        return response(200, {data: view(vehicle, date, photoBase)});
      };
      const result = await execute();
      if (result.statusCode >= 200 && result.statusCode < 300 && ['POST', 'PUT', 'DELETE'].includes(method) && (!photoRoute || result.statusCode === 201) && !/^\/webhooks(\/|$)/.test(path) && !/^\/(account|admin)\/mfa(\/|$)/.test(path)) {
        try { await postCommit(repository, request.agent === true || (method === 'POST' && ['/assistant/chat', '/assistant/skills/run', '/assistant/skills/apply'].includes(path))); } catch { /* Delivery failures must never fail a committed mutation. */ }
      }
      return compressResponse(result, request.acceptEncoding);
    } catch (error) { return errorResponse(error); }
  };
  const verifyOpaqueToken = options.oauth?.verifyAccess;
  const mcp = createMcpHandler(repositories, handle, {...(options.mcp ?? mcpConfig()), ...(verifyOpaqueToken ? {verifyOpaqueToken} : {})});
  return handle;
}
