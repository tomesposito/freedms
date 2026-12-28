import { RecoveryQueue, legacyStep, ASSISTANT_RECOVERY_LIMIT, type LegacyProgress } from './assistant-recovery.js';
import { equityMining, soldCandidate, type SoldCandidate, type EquityPointerKind } from './equity-mining.js';
import { assembleFeedRun, splitFeedRun, type FeedDestinationSnapshot } from './feed-snapshot.js';
import type { MigrationImport } from '@freedms/shared';
import { type VehicleQuery, compareStock, publicSearch, publicSearchLimit, assertMigrationCommit, migrationHistoryEntry } from './repository.js';
import { WEBHOOK_DRAIN_PAGE_SIZE, webhookCandidates, type WebhookDrainScope } from './repository.js';
import { addSpending, debitAssistantCarry, emptySpending, remainingCredits, settleAssistantEntries, type AssistantSpending } from './assistant-settlement.js';
import type { AssistantPlan, AssistantCycle, AssistantLedgerEntry, AssistantWaitlistEntry } from '@freedms/shared';
import type { McpRegistration } from './mcp/registration.js';
import type { McpGrant, Idea } from '@freedms/shared';
import type { AccessRequest } from '@freedms/shared';
import type { AccountBalance } from '@freedms/shared';
import { acceptanceWrite } from './invites.js';
import { validateMemberWrite } from './users.js';
import type { MfaRecord } from '@freedms/shared';
import type { WebhookEndpoint, WebhookDelivery } from '@freedms/shared';
import type { FeedConfig, FeedRun } from '@freedms/shared';
import type { InventoryImport, AnalyticsRecord, QuickEntryUsage } from '@freedms/shared';
import type { Customer, CrmEntity, Deal, Lead, RepairOrder, ServiceAppointment, Invite, Membership, OutboxEvent, Tenant, User, Vehicle } from '@freedms/shared';
import { assertBillingLink, type AssistantBillingLink, assertAssistantCommit, assertAssistantPlan, assertAssistantWaitlist, assertAssistantWaitlistRemoved, assertAssistantCycle, assertAssistantLedger, assertMcpGrant, assertIdea, assertMfa, assertWebhookEndpoint, assertFeedConfig, assertVehicleWrites, assertCrmWrites, assertEvent, assertScope, matches, commandSearchSelection, vehiclePage, leadPage, countLeads, serviceBoardKinds, serviceBoardSelection, salesReportSelection, forecastSelection, accountingBalanceSelection, type ForecastRows, type LeadPage, type RepositoryFactory, type TenantRepository } from './repository.js';
import { ApiError, conflict, requireId, requireCycleStart } from './errors.js';
const forecastKinds = new Set<CrmEntity['kind']>(['deal', 'service-appointment', 'part', 'parts-sale', 'repair-order']);
interface State {
  recovery: RecoveryQueue;
  legacyRows: Map<string, AssistantLedgerEntry[]>;
  legacyJobs: Map<string, LegacyProgress>;
  publicReads?: {bucket: number; counts: Map<string, number>};
  reconCompletions: Map<string, string>;
  equitySold: Map<string, SoldCandidate>;
  equityPointers: Map<EquityPointerKind, Map<string, Set<string>>>;
  billingLink?: AssistantBillingLink; stripeReceipts: Set<string>; assistantPlan?: AssistantPlan; assistantWaitlist?: AssistantWaitlistEntry; assistantSpending: Map<string, AssistantSpending>; assistantCycles: Map<string, AssistantCycle>; pendingReservations: Map<string, AssistantLedgerEntry>; pendingRefunds: Map<string, AssistantLedgerEntry>; assistantLedger: Map<string, AssistantLedgerEntry>; mcpGrants: Map<string, McpGrant>; mcpRegistrations: Map<string, McpRegistration>; mcpAttempts: Map<string, {bucket: number; count: number}>; siteChatAttempts?: {bucket: number; count: number}; siteLeadAttempts?: {bucket: number; count: number}; adfIntakeAttempts?: {bucket: number; count: number}; ideas: Map<string, Idea>; accessRequests: Map<string, AccessRequest>; leadPageEpoch: number; leadPageCache: Map<string, LeadPage>; accountingEpoch: number; accountingCache: Map<string, AccountBalance[]>; forecastEpoch: number; forecastCache: Map<string, ForecastRows>; serviceBoardEpoch: number; mfa: Map<string, MfaRecord>; webhookEndpoints: Map<string, WebhookEndpoint>; webhookDeliveries: Map<string, WebhookDelivery>; feedConfig?: FeedConfig; feedPointers: Map<string, {runId: string; createdAt: string; fingerprint: string}>; feedRuns: Map<string, FeedRun>; feedDestinations: Map<string, Map<FeedDestinationSnapshot['destination'], FeedDestinationSnapshot>>; imports: Map<string, InventoryImport>; migrations: Map<string, MigrationImport>; migrationVersion: number; analytics: Map<string, AnalyticsRecord>; usage: Map<string, QuickEntryUsage>; crm: Map<string, CrmEntity>; crmByKind: Map<CrmEntity['kind'], Map<string, CrmEntity>>; partNumbers: Map<string, string>; tenant?: Tenant; users: Map<string, User>; memberships: Map<string, Membership>; vehicles: Map<string, Vehicle>; availableByStock: string[]; byStatus: Map<Vehicle['status'], Set<string>>; events: Map<string, OutboxEvent>; eventIds: string[]; eventOffsets: Map<string, number> }
export class MemoryRepositories implements RepositoryFactory {
  private states = new Map<string, State>();
  private webhookDrainCursors = new Map<string, string>();
  async webhookDrainCursor(scope: WebhookDrainScope) {
    return this.webhookDrainCursors.get(scope.map(requireId).join('#'));
  }
  async saveWebhookDrainCursor(scope: WebhookDrainScope, expected: string | undefined, cursor: string) {
    const key = scope.map(requireId).join('#');
    if (this.webhookDrainCursors.get(key) === expected) this.webhookDrainCursors.set(key, cursor);
  }
  async webhookDrainTenants(after: string | undefined, limit: number) {
    const tenants = await this.webhookTenantIds();
    const start = tenants.findIndex(id => !after || id > after);
    return (start < 0 ? tenants : [...tenants.slice(start), ...tenants.slice(0, start)]).slice(0, limit);
  }
  async webhookTenantIds(): Promise<string[]> {
    return [...this.states].filter(([, state]) => [...state.webhookEndpoints.values()].some(endpoint => endpoint.enabled)).map(([id]) => id).sort();
  }
  async tenantForStripeCustomer(customerId: string) {
    return [...this.states].find(([, s]) => s.billingLink?.customerId === customerId)?.[0];
  }
  async ideasQueue(): Promise<Idea[]> {
    return structuredClone([...this.states.values()].flatMap(state => [...state.ideas.values()]));
  }
  async assistantWaitlistQueue(): Promise<AssistantWaitlistEntry[]> {
    return structuredClone([...this.states.values()].flatMap(state => state.assistantWaitlist ? [state.assistantWaitlist] : []));
  }
  async tenantForSubject(subject: string): Promise<string | undefined> {
    const matches = [...this.states].filter(([, state]) => state.memberships.has(subject));
    return matches.length === 1 ? matches[0][0] : undefined;
  }
  async tenantForSlug(slug: string) {
    const wanted = slug.toLowerCase();
    // Current claims outrank aliases: an expired alias must not shadow the
    // tenant who claimed the name after it was released (D-S3). Among
    // aliases for the same name, the newest expiry wins — a later rename
    // is the live alias, an earlier one is the released name it replaced.
    // No clock is consulted here; the caller judges liveness against its
    // own request time.
    for (const [tenantId, state] of this.states) {
      const settings = state.crm.get('website-settings#website') as import('@freedms/shared').WebsiteSettings | undefined;
      if (settings?.slug === wanted) return {tenantId, currentSlug: wanted, alias: false};
    }
    let best: {tenantId: string; currentSlug: string | null; alias: true; expiresAt: string} | undefined;
    for (const [tenantId, state] of this.states) {
      const settings = state.crm.get('website-settings#website') as import('@freedms/shared').WebsiteSettings | undefined;
      if (!settings?.previousSlugExpiresAt || settings.previousSlug !== wanted) continue;
      if (!best || settings.previousSlugExpiresAt > best.expiresAt)
        best = {tenantId, currentSlug: settings.slug ?? null, alias: true, expiresAt: settings.previousSlugExpiresAt};
    }
    return best;
  }
  forTenant(tenantId: string): TenantRepository {
    requireId(tenantId);
    let state = this.states.get(tenantId);
    if (!state) { state = {recovery: new RecoveryQueue(), legacyRows: new Map(), legacyJobs: new Map(), reconCompletions: new Map(), equitySold: new Map(), equityPointers: new Map(), stripeReceipts: new Set(), assistantSpending: new Map(), assistantCycles: new Map(), pendingReservations: new Map(), pendingRefunds: new Map(), assistantLedger: new Map(), mcpGrants: new Map(), mcpRegistrations: new Map(), mcpAttempts: new Map(), ideas: new Map(), accessRequests: new Map(), leadPageEpoch: 0, leadPageCache: new Map(), accountingEpoch: 0, accountingCache: new Map(), forecastEpoch: 0, forecastCache: new Map(), serviceBoardEpoch: 0, mfa: new Map(), webhookEndpoints: new Map(), webhookDeliveries: new Map(), feedPointers: new Map(), feedRuns: new Map(), feedDestinations: new Map(), imports: new Map(), migrations: new Map(), migrationVersion: 0, analytics: new Map(), usage: new Map(), crm: new Map(), crmByKind: new Map(), partNumbers: new Map(), users: new Map(), memberships: new Map(), vehicles: new Map(), availableByStock: [], byStatus: new Map(), events: new Map(), eventIds: [], eventOffsets: new Map()}; this.states.set(tenantId, state); }
    const s = state;
    // Keep search in stock order at write time so even an empty query stops at the limit.
    const stockPosition = (v: Vehicle) => {
      let low = 0, high = s.availableByStock.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (compareStock(s.vehicles.get(s.availableByStock[mid])!, v) < 0) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    const removeFromIndex = (v: Vehicle) => {
      s.byStatus.get(v.status)!.delete(v.id);
      if (v.status === 'available') s.availableByStock.splice(stockPosition(v), 1);
    };
    const storeVehicle = (v: Vehicle) => {
      const old = s.vehicles.get(v.id);
      if (old?.readyAt && old.readyAt !== v.readyAt) s.reconCompletions.delete(v.id);
      if (v.readyAt) s.reconCompletions.set(v.id, v.readyAt);
      if (old && old.status !== v.status) removeFromIndex(old);
      if (v.status === 'available' && (old?.status !== 'available' || old.stockNumber !== v.stockNumber)) {
        if (old?.status === 'available') s.availableByStock.splice(stockPosition(old), 1);
        s.availableByStock.splice(stockPosition(v), 0, v.id);
      }
      if (!s.byStatus.has(v.status)) s.byStatus.set(v.status, new Set());
      s.byStatus.get(v.status)!.add(v.id);
      s.vehicles.set(v.id, structuredClone(v));
    };
    const indexed = (status: Vehicle['status']) => Array.from(s.byStatus.get(status) ?? [], id => s.vehicles.get(id)!);
    const select = (query: VehicleQuery) =>
      (query.status && query.status !== 'sold' ? indexed(query.status) : [...s.vehicles.values()]).filter(v => matches(v, query));
    const storeEvent = (event: OutboxEvent) => {
      if (!s.events.has(event.id)) {
        s.eventOffsets.set(event.id, s.eventIds.length);
        s.eventIds.push(event.id);
      }
      s.events.set(event.id, structuredClone(event));
    };
    function* equityDetails<K extends EquityPointerKind>(kind: K, customers: Iterable<string>) {
      const pointers = s.equityPointers.get(kind), bucket = s.crmByKind.get(kind);
      for (const customer of customers) {
        for (const id of pointers?.get(customer) ?? []) yield bucket!.get(id) as Extract<CrmEntity, {kind: K}>;
      }
    }
    const storeCrm = (record: CrmEntity) => {
      const stored = structuredClone(record);
      let bucket = s.crmByKind.get(record.kind);
      if (!bucket) { bucket = new Map(); s.crmByKind.set(record.kind, bucket); }
      if (stored.kind === 'deal') {
        if (stored.status === 'sold') s.equitySold.set(stored.id, soldCandidate(stored));
        else s.equitySold.delete(stored.id);
      } else if (stored.kind === 'lead' || stored.kind === 'repair-order' || stored.kind === 'service-appointment') {
        const old = bucket.get(stored.id) as Lead | RepairOrder | ServiceAppointment | undefined;
        const pointers = s.equityPointers.get(stored.kind) ?? new Map<string, Set<string>>();
        s.equityPointers.set(stored.kind, pointers);
        if (old && old.customerId !== stored.customerId) {
          const previous = pointers.get(old.customerId);
          previous?.delete(stored.id);
          if (!previous?.size) pointers.delete(old.customerId);
        }
        const ids = pointers.get(stored.customerId) ?? new Set<string>();
        ids.add(stored.id);
        pointers.set(stored.customerId, ids);
      }
      // Both maps share the stored clone; replacing a key preserves insertion order.
      s.crm.set(`${record.kind}#${record.id}`, stored);
      bucket.set(record.id, stored);
    };
    const check = (event: OutboxEvent) => { assertScope(tenantId, event); if (s.events.has(event.id)) throw conflict(); };
    // Synchronous validation followed by synchronous map writes: no interleaved await or partial commits.
    const latestAssistantCycle = () => {
      const latest = [...s.assistantCycles.keys()].sort().at(-1);
      return latest ? structuredClone(s.assistantCycles.get(latest)) : undefined;
    };
    const pending = (rows: Map<string, AssistantLedgerEntry>, id?: string) => {
      if (id === undefined) return structuredClone([...rows.values()]);
      const row = rows.get(requireId(id));
      return row ? [structuredClone(row)] : [];
    };
    const repository: TenantRepository = {
      webhookDispatchScope: {owner: this, tenantId},
      acceptInvite: async (invite, user, now, attribution) => {
        const write = acceptanceWrite(tenantId, s.crm.get(`invite#${invite.id}`) as import('@freedms/shared').Invite | undefined, invite, user, [...s.memberships.values()].map(membership => ({membership, user: s.users.get(membership.userId)!})), now, s.tenant, attribution);
        if (!write) return 'already-member';
        const {record, member, event, memberEvent, tenant} = write;
        check(event); check(memberEvent);
        s.tenant = structuredClone(tenant);
        storeCrm(record); s.users.set(user.id, structuredClone(user)); s.memberships.set(user.id, structuredClone(member));
        storeEvent(event); storeEvent(memberEvent);
        return 'accepted';
      },
      scrubInvite: async record => {
        if ('token' in record || record.tenantId !== tenantId) return false;
        const current = s.crm.get(`invite#${record.id}`) as Invite | undefined;
        if (!current || current.tenantId !== tenantId || current.version !== record.version || !('token' in current)) return false;
        storeCrm(record); return true;
      },
      workspaceUsers: async () => structuredClone([...s.memberships.values()].map(membership => ({membership, user: s.users.get(membership.userId)!}))),
      saveMember: async (user, member, expected, event) => {
        assertScope(tenantId, member, event); check(event);
        validateMemberWrite(user, member, expected, event, [...s.memberships.values()].map(membership => ({membership, user: s.users.get(membership.userId)!})));
        s.users.set(user.id, structuredClone(user)); s.memberships.set(user.id, structuredClone(member)); storeEvent(event);
      },
      assistantBillingLink: async () => structuredClone(s.billingLink),
      saveAssistantBillingLink: async (record, event) => {
        assertBillingLink(tenantId, record, event); check(event);
        if (s.billingLink || [...this.states.values()].some(row => row.billingLink?.customerId === record.customerId)) throw conflict();
        s.billingLink = structuredClone(record); storeEvent(event);
      },
      updateAssistantBillingLink: async (record, expected, event) => {
        assertBillingLink(tenantId, record, event); check(event);
        if (record.version !== expected + 1 || s.billingLink?.version !== expected || s.billingLink.customerId !== record.customerId) throw conflict();
        s.billingLink = structuredClone(record); storeEvent(event);
      },
      stripeEventProcessed: async id => s.stripeReceipts.has(requireId(id)),
      commitStripeEvent: async ({eventId, paymentId, plan, cycle, previousCycle, event}) => {
        requireId(eventId); if (paymentId) requireId(paymentId);
        assertAssistantPlan(tenantId, plan, plan.version - 1, event); check(event);
        if (cycle) assertAssistantCycle(tenantId, cycle, cycle.version - 1);
        if ((previousCycle && s.assistantCycles.get(previousCycle.id)?.version !== previousCycle.version) || s.stripeReceipts.has(eventId) || (paymentId && s.stripeReceipts.has(paymentId)) ||
            (s.assistantPlan?.version ?? 0) !== plan.version - 1 ||
            (cycle && (s.assistantCycles.get(cycle.id)?.version ?? 0) !== cycle.version - 1)) throw conflict();
        s.stripeReceipts.add(eventId); if (paymentId) s.stripeReceipts.add(paymentId);
        s.assistantPlan = structuredClone(plan);
        if (cycle) {
          s.assistantCycles.set(cycle.id, structuredClone(cycle));
          if (!s.assistantSpending.has(cycle.id)) s.assistantSpending.set(cycle.id, emptySpending);
        }
        storeEvent(event);
      },
      assistantPlan: async () => structuredClone(s.assistantPlan),
      saveAssistantPlan: async (record, expected, event) => {
        assertAssistantPlan(tenantId, record, expected, event); check(event);
        if ((s.assistantPlan?.version ?? 0) !== expected) throw conflict();
        s.assistantPlan = structuredClone(record); storeEvent(event);
      },
      assistantWaitlist: async () => structuredClone(s.assistantWaitlist),
      saveAssistantWaitlist: async (record, expectedVersion, event) => {
        assertAssistantWaitlist(tenantId, record, expectedVersion, event); check(event);
        if ((s.assistantWaitlist?.version ?? 0) !== expectedVersion) throw conflict();
        s.assistantWaitlist = structuredClone(record); storeEvent(event);
      },
      deleteAssistantWaitlist: async (expectedVersion, event) => {
        assertAssistantWaitlistRemoved(tenantId, expectedVersion, event); check(event);
        if ((s.assistantWaitlist?.version ?? 0) !== expectedVersion) throw conflict();
        s.assistantWaitlist = undefined; storeEvent(event);
      },
      latestAssistantCycle: async () => latestAssistantCycle(),
      assistantCycle: async start => structuredClone(s.assistantCycles.get(requireCycleStart(start))),
      saveAssistantCycle: async (record, expected, previous) => {
        assertAssistantCycle(tenantId, record, expected); requireCycleStart(record.id);
        if ((s.assistantCycles.get(record.id)?.version ?? 0) !== expected) throw conflict();
        if (previous) {
          assertScope(tenantId, previous);
          const latest = latestAssistantCycle();
          if (expected || previous.id >= record.id || latest?.id !== previous.id || latest.version !== previous.version) throw conflict();
          s.assistantCycles.set(previous.id, {...latest, version: latest.version + 1});
        }
        s.assistantCycles.set(record.id, structuredClone(record));
        if (!s.assistantSpending.has(record.id)) s.assistantSpending.set(record.id, emptySpending);
      },
      assistantBalances: async cycle => {
        assertScope(tenantId, cycle);
        const start = requireCycleStart(cycle.cycleStart);
        const current = s.assistantCycles.get(start);
        if (!current) throw conflict();
        return remainingCredits(structuredClone(current), s.assistantSpending.get(start) ?? emptySpending);
      },
      assistantLedgerEntry: async (start, id) => {
        const row = s.assistantLedger.get(requireId(id));
        return row?.cycleStart === requireCycleStart(start) ? structuredClone(row) : undefined;
      },
      commitAssistantLedger: async (entries, cycle, planVersion) => {
        assertAssistantCommit(tenantId, entries, cycle);
        for (const entry of entries) requireId(entry.id);
        // Renewal has already carried unused top-ups forward; the old cycle cannot spend them.
        if ((s.assistantPlan?.stripeSubscriptionId && s.assistantPlan.paidPeriodStart && cycle.cycleStart !== s.assistantPlan.paidPeriodStart) ||
            s.assistantPlan?.version !== planVersion || s.assistantCycles.get(cycle.id)?.version !== cycle.version ||
            entries.some(entry => s.assistantLedger.has(entry.id))) throw conflict();
        const spent = s.assistantSpending.get(cycle.cycleStart) ?? emptySpending;
        const {updated, rows} = settleAssistantEntries(entries, cycle, s.assistantPlan!, remainingCredits(cycle, spent));
        for (const row of rows) {
          if (row.reservationId && !s.pendingRefunds.has(row.id + '-pending')) throw conflict();
        }
        const latest = !s.assistantPlan?.stripeSubscriptionId && latestAssistantCycle();
        if (latest && latest.id > cycle.id) {
          const receiving = debitAssistantCarry(latest, remainingCredits(latest, s.assistantSpending.get(latest.id) ?? emptySpending), rows);
          if (receiving) s.assistantCycles.set(receiving.id, receiving);
        }
        for (const row of rows) {
          s.assistantLedger.set(row.id, structuredClone(row));
          if (row.action === 'website-chat-answer' && row.actionClass === 'answer') {
            const stored = structuredClone(row);
            s.pendingReservations.set(row.id, stored);
            s.recovery.add(stored);
          }
          if (row.reservationId) {
            s.recovery.remove(row.id + '-pending');
            s.recovery.remove(row.reservationId);
            s.pendingRefunds.delete(row.id + '-pending');
            s.pendingReservations.delete(row.reservationId);
          }
        }
        s.assistantSpending.set(cycle.cycleStart, addSpending(spent, cycle.cycleStart, rows));
        s.assistantCycles.set(cycle.id, structuredClone(updated));
      },
      appendAssistantLedger: async (record, failedConfirmation) => {
        assertAssistantLedger(tenantId, record); requireId(record.id);
        if (s.assistantLedger.has(record.id)) throw conflict();
        if (record.action === 'website-chat-answer-delivered') {
          const id = record.id.slice(0, -'-delivered'.length);
          if (!s.pendingReservations.has(id)) throw conflict();
        }
        if (record.action === 'website-chat-answer-refund-pending') {
          const id = record.id.slice(0, -'-refund-pending'.length);
          if (failedConfirmation ? s.assistantLedger.get(id + '-delivered')?.cycleStart !== record.cycleStart
            : !s.pendingReservations.has(id)) throw conflict();
        }
        if (record.credits && !s.assistantPlan?.stripeSubscriptionId) {
          const latest = latestAssistantCycle();
          if (latest && latest.id !== record.cycleStart) throw conflict();
          if (latest) s.assistantCycles.set(latest.id, {...latest, version: latest.version + 1});
        }
        const spent = s.assistantSpending.get(record.cycleStart) ?? emptySpending;
        s.assistantSpending.set(record.cycleStart, addSpending(spent, record.cycleStart, [record]));
        s.assistantLedger.set(record.id, structuredClone(record));
        if (record.action === 'website-chat-answer-refund-pending') {
          const marker = structuredClone(record);
          s.pendingRefunds.set(record.id, marker);
          s.recovery.add(marker);
        }
        if (record.credits && !record.funding) {
          const rows = s.legacyRows.get(record.cycleStart) ?? [];
          rows.push(structuredClone(record));
          s.legacyRows.set(record.cycleStart, rows);
        }
      },
      advanceAssistantRecovery: async (current, previous) => {
        for (const start of [...previous, current].sort()) if (s.legacyRows.has(start) && !s.legacyJobs.has(start))
          s.legacyJobs.set(start, {version: 0});
        for (const [start, state] of s.legacyJobs) {
          const rows = s.legacyRows.get(start)!;
          const next = await legacyStep(structuredClone(state), s.assistantCycles.get(start)!.allotmentCredits,
            async cursor => {
              const offset = Number(cursor ?? 0), end = offset + ASSISTANT_RECOVERY_LIMIT;
              return {rows: rows.slice(offset, end), ...(end < rows.length && {next: String(end)})};
            }, async id => s.assistantLedger.get(id), repository.importPendingAssistantRefund);
          if (s.legacyJobs.get(start) !== state) break;
          if (next.done) {
            s.legacyJobs.delete(start);
            s.legacyRows.delete(start);
          } else s.legacyJobs.set(start, next);
          break;
        }
      },
      dueAssistantRecovery: async now => s.recovery.due(now),
      pendingAssistantReservations: async id => pending(s.pendingReservations, id),
      confirmAssistantDelivery: async id => {
        if (s.pendingRefunds.has(id + '-refund-pending') || !s.pendingReservations.delete(requireId(id))) throw conflict();
        s.recovery.remove(id);
      },
      clearAssistantReservation: async id => { s.pendingReservations.delete(requireId(id)); s.recovery.remove(id); },
      importPendingAssistantRefund: async marker => {
        assertAssistantLedger(tenantId, marker);
        if (marker.action !== 'website-chat-answer-refund-pending' || !marker.id.endsWith('-refund-pending')) return false;
        const stored = s.assistantLedger.get(requireId(marker.id));
        if (stored?.cycleStart !== requireCycleStart(marker.cycleStart) || stored.action !== 'website-chat-answer-refund-pending' ||
            s.assistantLedger.has(marker.id.slice(0, -'-pending'.length))) return false;
        if (s.pendingRefunds.has(marker.id) && !marker.legacyFunding) return true;
        const storedMarker = structuredClone(marker);
        s.pendingRefunds.set(marker.id, storedMarker);
        s.recovery.add(storedMarker);
        return true;
      },
      pendingAssistantRefunds: async id => pending(s.pendingRefunds, id),
      assistantLedger: async start => structuredClone([...s.assistantLedger.values()].filter(row => row.cycleStart === start)),
      mcpGrants: async () => structuredClone([...s.mcpGrants.values()]),
      mcpGrant: async id => structuredClone(s.mcpGrants.get(requireId(id))),
      saveMcpGrant: async (record, expectedVersion, event) => {
        assertMcpGrant(tenantId, record, expectedVersion, event); requireId(record.id);
        if (event) check(event);
        const old = s.mcpGrants.get(record.id);
        if ((old?.version ?? 0) !== expectedVersion || (old?.revokedAt && event?.type !== 'mcp-grant.authorized') ||
          (old && (old.userId !== record.userId || old.clientId !== record.clientId)) ||
          (!expectedVersion && [...s.mcpGrants.values()].some(g => g.userId === record.userId && g.clientId === record.clientId))) throw conflict();
        s.mcpGrants.set(record.id, structuredClone(record));
        if (event) storeEvent(event);
      },
      ideas: async () => structuredClone([...s.ideas.values()]),
      idea: async id => structuredClone(s.ideas.get(requireId(id))),
      saveIdea: async (record, expectedVersion, event) => {
        assertIdea(tenantId, record, expectedVersion, event); requireId(record.id); check(event);
        if ((s.ideas.get(record.id)?.version ?? 0) !== expectedVersion) throw conflict();
        s.ideas.set(record.id, structuredClone(record)); storeEvent(event);
      },
      mcpRegistration: async id => structuredClone(s.mcpRegistrations.get(requireId(id))),
      mcpRegistrations: async () => structuredClone([...s.mcpRegistrations.values()]),
      saveMcpRegistration: async record => {
        assertScope(tenantId, record); requireId(record.client_id);
        if (s.mcpRegistrations.has(record.client_id)) throw conflict();
        s.mcpRegistrations.set(record.client_id, structuredClone(record));
      },
      deleteMcpRegistration: async id => { s.mcpRegistrations.delete(requireId(id)); },
      consumeSiteChatAttempt: async (bucket, limit) => {
        const old = s.siteChatAttempts;
        const count = old?.bucket === bucket ? old.count : 0;
        if (count >= limit) return false;
        s.siteChatAttempts = {bucket, count: count + 1}; return true;
      },
      consumePublicReadAttempt: async (sourceIp, bucket, limit) => {
        if (s.publicReads?.bucket !== bucket) s.publicReads = {bucket, counts: new Map()};
        const count = s.publicReads.counts.get(sourceIp) ?? 0;
        if (count >= limit) return false;
        s.publicReads.counts.set(sourceIp, count + 1);
        return true;
      },
      consumeSiteLeadAttempt: async (bucket, limit) => {
        const old = s.siteLeadAttempts;
        const count = old?.bucket === bucket ? old.count : 0;
        if (count >= limit) return false;
        s.siteLeadAttempts = {bucket, count: count + 1}; return true;
      },
      consumeAdfIntakeAttempt: async (bucket, limit) => {
        const old = s.adfIntakeAttempts;
        const count = old?.bucket === bucket ? old.count : 0;
        if (count >= limit) return false;
        s.adfIntakeAttempts = {bucket, count: count + 1}; return true;
      },
      consumeMcpRegistrationAttempt: async (source, bucket, limit) => {
        const old = s.mcpAttempts.get(source);
        const count = old?.bucket === bucket ? old.count : 0;
        if (count >= limit) return false;
        s.mcpAttempts.set(source, {bucket, count: count + 1}); return true;
      },
      accessRequest: async email => structuredClone(s.accessRequests.get(email.toLowerCase())),
      accessRequests: async () => structuredClone([...s.accessRequests.values()]),
      saveAccessRequest: async (record, expectedVersion) => {
        assertScope(tenantId, record);
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || record.version !== expectedVersion + 1) throw new Error('Invalid access request version');
        const email = record.email.toLowerCase();
        if ((s.accessRequests.get(email)?.version ?? 0) !== expectedVersion) throw conflict();
        s.accessRequests.set(email, structuredClone(record));
      },
      mfa: async userId => structuredClone(s.mfa.get(requireId(userId))),
      saveMfa: async (record, expectedVersion, event) => {
        assertMfa(tenantId, record, expectedVersion, event); requireId(record.id); check(event);
        if ((s.mfa.get(record.id)?.version ?? 0) !== expectedVersion) throw conflict();
        s.mfa.set(record.id, structuredClone(record)); storeEvent(event);
      },
      webhookEndpoints: async () => structuredClone([...s.webhookEndpoints.values()]),
      webhookEndpoint: async id => structuredClone(s.webhookEndpoints.get(requireId(id))),
      saveWebhookEndpoint: async (record, expectedVersion, event) => {
        assertWebhookEndpoint(tenantId, record, expectedVersion, event); requireId(record.id); check(event);
        if ((s.webhookEndpoints.get(record.id)?.version ?? 0) !== expectedVersion) throw conflict();
        s.webhookEndpoints.set(record.id, structuredClone(record)); storeEvent(event);
      },
      webhookDispatchCandidates: (endpoints, now) => {
        for (const endpoint of endpoints) assertScope(tenantId, endpoint);
        return webhookCandidates(s.events.values(), endpoints, now, async id => s.webhookDeliveries.get(id)).then(pairs => structuredClone(pairs));
      },
      webhookDrainEndpoint: async after => {
        const endpoints = [...s.webhookEndpoints.values()].filter(endpoint => endpoint.enabled).map(endpoint => endpoint.id).sort();
        const id = endpoints.find(id => !after || id > after) ?? endpoints[0];
        return id ? structuredClone(s.webhookEndpoints.get(id)) : undefined;
      },
      webhookDrainPage: async (endpoint, now, after) => {
        assertScope(tenantId, endpoint);
        const start = after ? (s.eventOffsets.get(after) ?? -1) + 1 : 0;
        const ids = s.eventIds.slice(start, start + WEBHOOK_DRAIN_PAGE_SIZE);
        const events = ids.map(id => s.events.get(id)!);
        const candidates = await webhookCandidates(events, [endpoint], now, async id => s.webhookDeliveries.get(id), false);
        return structuredClone({candidates, next: start + ids.length < s.eventIds.length ? ids.at(-1) : undefined});
      },
      webhookDeliveries: async () => structuredClone([...s.webhookDeliveries.values()]),
      claimWebhookDelivery: async (record, staleUpdatedAt) => {
        assertScope(tenantId, record); requireId(record.id);
        if (record.status !== 'pending') throw new Error('Invalid webhook claim');
        const existing = s.webhookDeliveries.get(record.id);
        if (existing && !(existing.status === 'pending' && existing.updatedAt === staleUpdatedAt && Date.parse(existing.updatedAt) < Date.parse(record.updatedAt) - 15 * 60_000)) return false;
        s.webhookDeliveries.set(record.id, structuredClone(record));
        return true;
      },
      saveWebhookDelivery: async record => { assertScope(tenantId, record); requireId(record.id); s.webhookDeliveries.set(record.id, structuredClone(record)); },
      feedConfig: async () => structuredClone(s.feedConfig),
      saveFeedConfig: async (record, expectedVersion, event) => { assertFeedConfig(tenantId, record, expectedVersion, event); check(event); if ((s.feedConfig?.version ?? 0) !== expectedVersion) throw conflict(); s.feedConfig = structuredClone(record); storeEvent(event); },
      appendFeedRun: async (record, event) => {
        assertScope(tenantId, record);
        requireId(record.id);
        check(event);
        assertEvent(record.id, 1, event, 'feed.generated');
        if (s.feedRuns.has(record.id)) throw conflict();
        const {core, destinations} = structuredClone(splitFeedRun(record));
        s.feedRuns.set(core.id, core);
        s.feedDestinations.set(core.id, new Map(destinations.map(snapshot => [snapshot.destination, snapshot])));
        storeEvent(event);
        for (const {destination} of destinations) {
          const fingerprint = core.feedFingerprints?.[destination] ?? (destination === 'facebook' ? core.facebookFingerprint : undefined);
          if (!fingerprint) continue;
          const current = s.feedPointers.get(destination);
          if (!current || core.createdAt >= current.createdAt) s.feedPointers.set(destination, {runId: core.id, createdAt: core.createdAt, fingerprint});
        }
      },
      facebookFeedPointer: async () => { const pointer = s.feedPointers.get('facebook'); return pointer ? {tenantId, ...structuredClone(pointer)} : undefined; },
      destinationFeedPointer: async (destination: string) => { const pointer = s.feedPointers.get(destination); return pointer ? {tenantId, ...structuredClone(pointer)} : undefined; },
      feedRuns: async () => structuredClone([...s.feedRuns.values()].map(core => assembleFeedRun(core, s.feedDestinations.get(core.id)?.values()))),
      feedRun: async id => {
        const core = s.feedRuns.get(requireId(id));
        return core && structuredClone(assembleFeedRun(core, s.feedDestinations.get(id)?.values()));
      },
      appendImport: async (record, event) => { assertScope(tenantId, record); requireId(record.id); check(event); assertEvent(record.id, 1, event, 'vehicle.imported'); if (s.imports.has(record.id)) throw conflict(); s.imports.set(record.id, structuredClone(record)); storeEvent(event); },
      migrationHistory: async () => structuredClone([...s.migrations.values()].map(migrationHistoryEntry)),
      migrationReport: async id => structuredClone(s.migrations.get(requireId(id))),
      migrationVersion: async () => s.migrationVersion,
      commitMigration: async commit => {
        const {report, event, writes, expectedVersion, guards} = commit;
        assertMigrationCommit(tenantId, commit);
        check(event);
        if (s.migrationVersion !== expectedVersion || s.migrations.has(report.id)) throw conflict();
        for (const guard of guards) {
          const vehicle = s.vehicles.get(guard.vehicleId);
          if (!vehicle || vehicle.version !== guard.expectedVersion || vehicle.status === 'sold') {
            throw new ApiError(409, 'CONFLICT', 'An open deal requires an unsold vehicle.');
          }
        }
        for (const {record, event} of writes) {
          check(event);
          if ('kind' in record ? s.crm.has(`${record.kind}#${record.id}`) : s.vehicles.has(record.id)) throw conflict();
        }
        for (const {record, event} of writes) {
          if ('kind' in record) storeCrm(record);
          else storeVehicle(record);
          storeEvent(event);
        }
        if (writes.some(({record}) => 'kind' in record && (record.kind === 'customer' || record.kind === 'lead'))) s.leadPageEpoch++;
        if (writes.some(({record}) => !('kind' in record) || forecastKinds.has(record.kind))) s.forecastEpoch++;
        s.migrations.set(report.id, structuredClone(report));
        storeEvent(event);
        s.migrationVersion++;
      },
      imports: async () => structuredClone([...s.imports.values()]),
      events: async () => structuredClone([...s.events.values()]),
      appendAnalytics: async record => { assertScope(tenantId, record); requireId(record.id); if (s.analytics.has(record.id)) throw conflict(); s.analytics.set(record.id, structuredClone(record)); },
      analytics: async () => structuredClone([...s.analytics.values()]),
      appendUsage: async usage => { assertScope(tenantId, usage); requireId(usage.id); if (s.usage.has(usage.id)) throw conflict(); s.usage.set(usage.id, structuredClone(usage)); },
      usageForTest: async () => structuredClone([...s.usage.values()]),
      users: async () => structuredClone([...s.users.values()].filter(u => s.memberships.get(u.id)?.active)),
      serviceBoardEpoch: async () => s.serviceBoardEpoch,
      serviceBoard: async day => {
        const selection = serviceBoardSelection(day);
        selection.add(s.crm.values());
        return structuredClone(selection.finish());
      },
      accountingBalances: async range => {
        const key = JSON.stringify([s.accountingEpoch, range.from, range.to]);
        const cached = s.accountingCache.get(key);
        if (cached) return structuredClone(cached);
        const selection = accountingBalanceSelection(range);
        selection.add((function* () {
          for (const row of s.crm.values()) { assertScope(tenantId, row); yield row; }
        })());
        const rows = selection.finish();
        s.accountingCache.set(key, rows);
        if (s.accountingCache.size > 4) s.accountingCache.delete(s.accountingCache.keys().next().value!);
        return structuredClone(rows);
      },
      inventoryReportRows: async () => {
        const rows: Vehicle[] = [];
        for (const row of s.vehicles.values()) {
          assertScope(tenantId, row);
          if (row.status !== 'sold') rows.push(row);
        }
        return structuredClone(rows);
      },
      reconCompletionRows: async (since: string) => {
        const rows: Vehicle[] = [];
        const entries = [...s.reconCompletions.entries()].filter(([, readyAt]) => readyAt >= since)
          .sort(([idA, a], [idB, b]) => a < b ? -1 : a > b ? 1 : idA < idB ? -1 : Number(idA > idB));
        for (const [id] of entries) {
          const row = s.vehicles.get(id);
          if (!row) continue;
          assertScope(tenantId, row);
          if (row.readyAt && row.readyAt >= since) rows.push(row);
        }
        return structuredClone(rows);
      },
      forecastRows: async window => {
        const key = JSON.stringify([s.forecastEpoch, window.from, window.to]);
        const cached = s.forecastCache.get(key);
        if (cached) return structuredClone(cached);
        const selection = forecastSelection(window);
        function* scoped<T extends {tenantId: string}>(rows: Iterable<T>) {
          for (const row of rows) { assertScope(tenantId, row); yield row; }
        }
        selection.addVehicles(scoped(s.vehicles.values()));
        selection.add(scoped(s.crm.values()));
        const rows = structuredClone(selection.finish());
        s.forecastCache.set(key, rows);
        if (s.forecastCache.size > 4) s.forecastCache.delete(s.forecastCache.keys().next().value!);
        return structuredClone(rows);
      },
      salesReportRows: async range => {
        const selection = salesReportSelection(range);
        selection.add(s.crm.values());
        const vehicles: Vehicle[] = [], customers: Customer[] = [];
        for (const id of selection.vehicleIds) {
          const row = s.vehicles.get(id);
          if (row) vehicles.push(row);
        }
        for (const id of selection.customerIds) {
          const row = s.crm.get(`customer#${id}`);
          if (row?.kind === 'customer') customers.push(row);
        }
        return structuredClone({deals: selection.deals, vehicles, customers});
      },
      commandSearch: async search => {
        const scoped = <T extends {tenantId: string}>(row: T | undefined): T | undefined => {
          if (row) assertScope(tenantId, row);
          return row;
        };
        return structuredClone(await commandSearchSelection(search,
          function* (kind) { for (const row of s.crmByKind.get(kind)?.values() ?? []) yield scoped(row)!; },
          async id => scoped(s.crmByKind.get('customer')?.get(id)) as Customer | undefined,
          async id => scoped(s.vehicles.get(id)),
          async (kind, id) => scoped(s.crmByKind.get(kind)?.get(id)) as never));
      },
      leadSummary: async () => countLeads(s.crm.values()),
      leadListPage: async query => {
        // false distinguishes an omitted assignee filter from null (unassigned).
        const key = JSON.stringify([s.leadPageEpoch, query.search, query.stage, query.assignee === undefined ? false : query.assignee, query.limit, query.offset]);
        const cached = s.leadPageCache.get(key);
        if (cached) return structuredClone(cached);
        const customers = new Map<string, Customer>();
        for (const row of s.crmByKind.get('customer')?.values() ?? []) if (row.kind === 'customer') customers.set(row.id, row);
        const page = structuredClone(leadPage(s.crmByKind.get('lead')?.values() ?? [], customers, query));
        s.leadPageCache.set(key, page);
        if (s.leadPageCache.size > 4) s.leadPageCache.delete(s.leadPageCache.keys().next().value!);
        return structuredClone(page);
      },
      equityMining: async query => structuredClone(await equityMining(query, {
        customers: (s.crmByKind.get('customer')?.values() ?? []) as Iterable<Customer>,
        soldCandidates: s.equitySold,
        leads: ids => equityDetails('lead', ids),
        repairOrders: ids => equityDetails('repair-order', ids),
        appointments: ids => equityDetails('service-appointment', ids),
        deal: async id => s.crmByKind.get('deal')?.get(id) as Deal | undefined,
        vehicle: async id => s.vehicles.get(id),
      })),
      crmList: async kind => structuredClone([...(s.crmByKind.get(kind)?.values() ?? [])]) as never,
      crmGet: async (kind, id) => structuredClone(s.crm.get(`${kind}#${requireId(id)}`)) as never,
      crmDelete: async (kind, id, version, event) => {
        check(event);
        assertEvent(requireId(id), version + 1, event, `${kind}.deleted`);
        const key = `${kind}#${id}`;
        if (s.crm.get(key)?.version !== version) throw conflict();
        s.crm.delete(key);
        s.crmByKind.get(kind)?.delete(id);
        if (kind === 'deal') {
          s.equitySold.delete(id);
          s.forecastEpoch++;
        } else s.leadPageEpoch++;
        storeEvent(event);
      },
      crmWrite: async (writes, vehicles = []) => {
        // #267: a claimed slug is globally unique — the same check the
        // Dynamo SLUG# pointer's conditional write enforces. A live alias
        // (previous slug inside its 90 days) blocks a claim the same way.
        for (const {record} of writes) {
          if (record.kind !== 'website-settings' || !record.slug) continue;
          for (const [otherId, other] of this.states) {
            if (otherId === tenantId) continue;
            const theirs = other.crm.get('website-settings#website') as import('@freedms/shared').WebsiteSettings | undefined;
            if (!theirs) continue;
            if (theirs.slug === record.slug ||
              (theirs.previousSlug === record.slug && theirs.previousSlugExpiresAt && theirs.previousSlugExpiresAt > record.updatedAt))
              throw new ApiError(409, 'CONFLICT', 'That site name is taken. Pick another.');
          }
        }
        assertVehicleWrites(tenantId, vehicles, writes);
        for (const {record, expectedVersion, event} of vehicles) {
          requireId(record.id); check(event);
          if (s.vehicles.get(record.id)?.version !== expectedVersion) throw conflict();
        }
        assertCrmWrites(tenantId, writes);
        const parts = writes.flatMap(({record}) => record.kind === 'part' ? [record] : []);
        let partNumbers: Map<string, string | undefined> | undefined;
        if (parts.length) {
          // Stage releases before reservations so final-state swaps remain valid.
          partNumbers = new Map();
          for (const record of parts) {
            const old = s.crm.get(`part#${record.id}`);
            if (old?.kind === 'part') partNumbers.set(old.partNumber, undefined);
          }
          for (const record of parts) {
            const owner = partNumbers.has(record.partNumber) ? partNumbers.get(record.partNumber) : s.partNumbers.get(record.partNumber);
            if (owner !== undefined && owner !== record.id) throw conflict();
            partNumbers.set(record.partNumber, record.id);
          }
        }
        for (const {record, expectedVersion, event} of writes) {
          requireId(record.id); check(event);
          if ((s.crm.get(`${record.kind}#${record.id}`)?.version ?? 0) !== expectedVersion) throw conflict();
        }
        if (partNumbers) for (const [number, id] of partNumbers) {
          if (id === undefined) s.partNumbers.delete(number);
          else s.partNumbers.set(number, id);
        }
        for (const {record, event} of vehicles) { storeVehicle(record); storeEvent(event); }
        for (const {record, event} of writes) {
          storeCrm(record); storeEvent(event);
        }
        if (writes.some(({record}) => record.kind === 'lead' || record.kind === 'customer')) s.leadPageEpoch++;
        if (writes.some(({record}) => record.kind === 'journal-entry' || record.kind === 'gl-account')) s.accountingEpoch++;
        if (writes.some(({record}) => serviceBoardKinds.has(record.kind))) s.serviceBoardEpoch++;
        if (vehicles.length || writes.some(({record}) => forecastKinds.has(record.kind))) s.forecastEpoch++;
      },
      membership: async id => structuredClone(s.memberships.get(id)),
      tenant: async () => structuredClone(s.tenant),
      uniqueVehicleId: async (field, value) => {
        const matches = [...s.vehicles.values()].filter(v => v[field] === value);
        return matches.length === 1 ? matches[0].id : null;
      },
      list: async query => structuredClone(select(query)),
      listStatuses: async statuses => structuredClone([...new Set(statuses)].flatMap(indexed)),
      searchAvailable: async (search, limit) => {
        const match = publicSearch(search);
        const count = publicSearchLimit(limit);
        const rows: Vehicle[] = [];
        for (const id of s.availableByStock) {
          if (rows.length >= count) break;
          const v = s.vehicles.get(id)!;
          if (!match(v)) continue;
          rows.push(v);
        }
        return structuredClone(rows);
      },
      featuredAvailable: async () => structuredClone(vehiclePage(indexed('available'), {limit: 3, offset: 0}).vehicles),
      listPage: async query => {
        const page = vehiclePage(select(query), query);
        return {...page, vehicles: structuredClone(page.vehicles)};
      },
      get: async id => structuredClone(s.vehicles.get(id)),
      create: async (v, event) => {
        assertScope(tenantId, v); check(event); assertEvent(v.id, v.version, event, 'vehicle.created');
        if (s.vehicles.has(v.id)) throw conflict();
        storeVehicle(v); storeEvent(event);
        s.forecastEpoch++;
      },
      update: async (v, version, event) => {
        assertScope(tenantId, v); check(event); assertEvent(v.id, version + 1, event, 'vehicle.updated');
        if (s.vehicles.get(v.id)?.version !== version || v.version !== version + 1) throw conflict();
        storeVehicle(v); storeEvent(event);
        s.forecastEpoch++;
      },
      delete: async (id, version, event) => {
        check(event); assertEvent(id, version + 1, event, 'vehicle.deleted');
        if (s.vehicles.get(id)?.version !== version) throw conflict();
        removeFromIndex(s.vehicles.get(id)!);
        s.reconCompletions.delete(id);
        s.vehicles.delete(id); storeEvent(event);
        s.forecastEpoch++;
      },
      provision: async (tenant, user, membership, event, acceptance) => {
        if (acceptance) {
          if (acceptance.record.kind !== 'terms-acceptance') throw new Error('Invalid provisioning acceptance');
          assertCrmWrites(tenantId, [acceptance]);
        }
        assertScope(tenantId, membership); check(event); assertEvent(tenantId, 1, event, 'tenant.created');
        if (tenant.id !== tenantId || membership.userId !== user.id) throw new Error('Invalid provisioning scope');
        if (s.tenant) throw conflict();
        if (acceptance) { check(acceptance.event); storeCrm(acceptance.record); storeEvent(acceptance.event); }
        s.tenant = structuredClone(tenant); s.users.set(user.id, structuredClone(user));
        s.memberships.set(user.id, structuredClone(membership)); storeEvent(event);
      }
    };
    return repository;
  }
  /** Test-only inspection; never exposed by the API. */
  eventsForTest(tenantId: string): OutboxEvent[] { return structuredClone([...this.states.get(tenantId)?.events.values() ?? []]); }
}
