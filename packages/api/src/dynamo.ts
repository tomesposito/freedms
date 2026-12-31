import { dueKey, legacyStep, ASSISTANT_RECOVERY_LIMIT, type LegacyProgress } from './assistant-recovery.js';
import type { PendingAssistantRefund } from './repository.js';
import { createHash } from 'node:crypto';
import { equityMining, soldCandidate, type EquityPointerKind, type EquityCustomer, type EquityDeal, type SoldCandidate } from './equity-mining.js';
import { assembleFeedRun, splitFeedRun, type FeedDestinationSnapshot } from './feed-snapshot.js';
import type { MigrationImport, MigrationHistory } from '@freedms/shared';
import { type PublicSearchRef, PUBLIC_SEARCH_MAX_RESULTS, publicSearchLimit, compareStock, publicSearch, assertMigrationCommit, migrationItemCount, migrationHistoryEntry } from './repository.js';
import { WEBHOOK_DRAIN_PAGE_SIZE, webhookCandidates, type WebhookDrainScope } from './repository.js';
import { addSpending, debitAssistantCarry, emptySpending, remainingCredits, settleAssistantEntries, type AssistantSpending } from './assistant-settlement.js';
import type { AssistantPlan, AssistantCycle, AssistantLedgerEntry, AssistantWaitlistEntry } from '@freedms/shared';
import type { McpRegistration } from './mcp/registration.js';
import type { McpGrant, Idea } from '@freedms/shared';
import type { AccessRequest } from '@freedms/shared';
import { acceptanceWrite } from './invites.js';
import { validateMemberWrite } from './users.js';
import type { MfaRecord } from '@freedms/shared';
import type { WebhookEndpoint, WebhookDelivery } from '@freedms/shared';
import type { FeedConfig, FeedRun } from '@freedms/shared';
import type { InventoryImport, AnalyticsRecord, QuickEntryUsage } from '@freedms/shared';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, type TransactWriteCommandInput, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import type { Customer, Deal, Lead, CrmEntity, User, Membership, OutboxEvent, Tenant, Vehicle, WebsiteSettings } from '@freedms/shared';
import { assertBillingLink, type AssistantBillingLink, assertAssistantCommit, assertAssistantPlan, assertAssistantWaitlist, assertAssistantWaitlistRemoved, assertAssistantCycle, assertAssistantLedger, assertMcpGrant, assertIdea, assertMfa, assertWebhookEndpoint, assertFeedConfig, assertVehicleWrites, assertCrmWrites, assertEvent, assertScope, matches, commandSearchSelection, vehiclePage, leadPage, countLeads, serviceBoardKinds, serviceBoardSelection, salesReportSelection, forecastSelection, accountingBalanceSelection, type VehicleQuery, type LeadPage, type RepositoryFactory, type TenantRepository } from './repository.js';
import { ApiError, conflict, requireId, requireCycleStart } from './errors.js';
export const ASSISTANT_BACKFILL_ROWS = 32;
type LedgerRow = AssistantLedgerEntry | {entries: AssistantLedgerEntry[]};
const ledgerEntries = (row: LedgerRow) => 'entries' in row ? row.entries : [row];
type SpendingProjection = {version: number; cycleVersion?: number; spent: AssistantSpending; ready: boolean; cursor?: string};

type Status = Vehicle['status'];
const projectionPrefix = 'EQUITY-PROJECTION#';
const projectionMarker = 'EQUITY-PROJECTION#ready';
// "ready" is also a legal customer ID. Escape only that ID outside the ID alphabet.
const projectionKey = (id: string) => projectionPrefix + (requireId(id) === 'ready' ? '#ready' : id);
const equityMarker = 'EQUITY-INDEX#ready';
const soldPrefix = 'EQUITY-SOLD#';
const indexPageSize = 100;
// At most eight transactional attempts per foreground step, leaving capacity
// for the request itself. Limit the query so Dynamo supplies the exact resume
// key even for projected rows. The operator still drains full source pages.
export const FOREGROUND_BACKFILL_BUDGET = 8;
const reconAttempts = 3;
// Beyond 16 customers, page through each activity kind once to avoid a
// separate round trip for every customer, including those with no activity.
const equityPointerThreshold = 16;
// Dynamo's sort key preserves EQUITY-SOLD# dealId order for declined-work ties.
const salePrefix = (id: string) => `EQUITY-PROJECTION-SALE#${requireId(id)}#`;
const searchMarker = 'PUBLIC-SEARCH-INDEX#ready';
const searchPrefix = 'PUBLIC-SEARCH#';
// Base ready budget before splits: two metadata reads, roots and winners.
// Each child adds one item. Sparse matches can require the entire index.
export const PUBLIC_SEARCH_BUCKETS = 64;
export const PUBLIC_SEARCH_READ_BUDGET = 2 + PUBLIC_SEARCH_BUCKETS + PUBLIC_SEARCH_MAX_RESULTS;
// Cap the full UTF-8 JSON item at 64 KiB, leaving ample room under
// Dynamo's 400 KiB limit and bounding the cost of a leaf rewrite.
export const PUBLIC_SEARCH_ITEM_BYTES = 64 * 1024;
const itemBytes = (item: unknown) => Buffer.byteLength(JSON.stringify(item));
const searchOrder = (id: string) => createHash('sha256').update(id).digest('hex');
const searchKey = (id: string) => searchPrefix + (createHash('sha256').update(id).digest()[0] % PUBLIC_SEARCH_BUCKETS);
const searchRef = ({id, stockNumber, vin, year, make, model, trim}: Vehicle): PublicSearchRef =>
  ({id, stockNumber, vin, year, make, model, trim});
type SearchBucket = {version: number; refs: PublicSearchRef[]; separators?: string[]};
type SearchChanges = Map<string, PublicSearchRef | undefined>;
const lookupMarker = 'VEHICLE-LOOKUP-INDEX#ready';
// Ready reads check the marker and the current import, then query only exact matches.
export const VEHICLE_LOOKUP_METADATA_READS = 2;
type LookupRef = Pick<Vehicle, 'id' | 'vin' | 'stockNumber'>;
const lookupPrefix = (field: 'vin' | 'stockNumber', value: string) =>
  `VEHICLE-LOOKUP#${field}#${JSON.stringify(value)}#`;
const lookupKeys = (v: LookupRef) => [lookupPrefix('vin', v.vin) + v.id, lookupPrefix('stockNumber', v.stockNumber) + v.id];
const lookupPuts = (TableName: string, PK: string, v: LookupRef) => lookupKeys(v).map(SK =>
  ({Put: {TableName, Item: {PK, SK, data: {id: v.id}}}}));
type MigrationEpoch = {version: number; search?: PublicSearchRef[]; lookup?: LookupRef[]};
type IndexMarker = typeof lookupMarker | typeof searchMarker | typeof equityMarker | typeof projectionMarker | typeof statusMarker | typeof reconMarker;
type StagedSales = {customerId: string; version: number; offset: number};
type IndexCursor = {phase: number; key?: Record<string, unknown>; staged?: StagedSales};
type ProjectionBudget = {remaining: number; staged?: StagedSales};
const dealFields: (keyof EquityDeal)[] = ['id', 'tenantId', 'version', 'status', 'customerId', 'leadId', 'vehicleId', 'updatedAt', 'history'];
const projectionPhases = ['customer', 'deal'] as const;
type ProjectionSource = (EquityCustomer & {kind: 'customer'; version: number}) | (EquityDeal & {kind: 'deal'});
type ProjectedSale = Omit<SoldCandidate, 'customerId'> & {dealId: string};
interface EquityProjection {
  version: number;
  customer: EquityCustomer;
  sold?: ProjectedSale[]; // Read-only compatibility with embedded histories.
  soldCount: number;
  latestSaleDate: string | null;
  oldestSaleDate: string | null;
}
type Transaction = NonNullable<TransactWriteCommandInput['TransactItems']>;
const equityPhases = ['deal', 'lead', 'repair-order', 'service-appointment'] as const;
const pointerPrefix = (kind: EquityPointerKind, customerId: string) =>
  `EQUITY-BY-CUSTOMER#${requireId(customerId)}#${kind.toUpperCase()}#`;
type PointerRecord = Pick<Lead, 'id' | 'tenantId' | 'version' | 'customerId'> & {kind: EquityPointerKind};
type IndexedRecord = (EquityDeal & {kind: 'deal'}) | PointerRecord;
function equityRow(record: IndexedRecord) {
  if (record.kind === 'deal') return record.status === 'sold'
    ? {SK: soldPrefix + record.id, data: soldCandidate(record)} : undefined;
  return {SK: pointerPrefix(record.kind, record.customerId) + record.id, data: {id: record.id}};
}
const reconMarker = 'RECON-COMPLETION-INDEX#ready';
const reconPrefix = 'RECON-COMPLETION#';
const reconUpper = 'RECON-COMPLETION$';
const reconKey = (readyAt: string, id: string) => `${reconPrefix}${readyAt}#${requireId(id)}`;
const statusMarker = 'STATUS-INDEX#ready';
const prefixFor = (status: Status) => status === 'available' ? 'AVAILABLE#' : `STATUS#${status}#`;
const refsField = (status: Status) => status === 'available' ? 'availableRefs' : status === 'reserved' ? 'reservedRefs' : 'reconRefs';
type StatusRef = Pick<Vehicle, 'id' | 'createdAt'>;
const statusRef = ({id, createdAt}: Vehicle): StatusRef => ({id, createdAt});
// Complement the ISO timestamp bytes for descending lexical order. The high
// terminator orders a longer timestamp before its prefix. IDs sort ascending.
function statusKey(status: Status, {createdAt, id}: StatusRef) {
  const bytes = Buffer.from(createdAt);
  for (let i = 0; i < bytes.length; i++) bytes[i] = 255 - bytes[i];
  const stamp = bytes.toString('hex');
  return `${prefixFor(status)}${stamp}~${requireId(id)}`;
}
const groupKey = (status: Status, refs: StatusRef[], importId: string) => statusKey(status, refs[0]) + '!' + importId;
const compareRefs = (a: StatusRef, b: StatusRef) =>
  a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : a.id < b.id ? -1 : Number(a.id > b.id);
export class DynamoRepositories implements RepositoryFactory {
  // In-process, warm-instance only; the consistent epoch Get validates across instances.
  // A cold/missing page still reads every LEAD#/CUSTOMER# query page.
  private leadPageCache = new Map<string, LeadPage>();
  // Opt in at hosted entrypoints; legacy repository consumers retain their row layout.
  constructor(private table: string, private client = DynamoDBDocumentClient.from(new DynamoDBClient({})), private subjectBindings = false) {}
  // Cumulative projection costs for this repository instance. Capacity for
  // atomic writes includes the vehicle, event and other transaction members.
  readonly searchCosts = {
    query: {items: 0, bytes: 0, capacity: 0},
    get: {items: 0, bytes: 0, capacity: 0},
    write: {items: 0, bytes: 0, transactionCapacity: 0}
  };
  private backfills = new Map<string, Promise<boolean | 'built'>>();
  private sourcePage(PK: string, prefix: string, cursor?: Record<string, unknown>, fields: string[] = [], limit = indexPageSize) {
    const names: Record<string, string> = {'#data': 'data'};
    const projection = fields.map((field, i) => {
      names[`#field${i}`] = field;
      return `#data.#field${i}`;
    }).join(', ');
    return this.client.send(new QueryCommand({TableName: this.table,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {':pk': PK, ':prefix': prefix},
      ...(projection ? {ProjectionExpression: projection, ExpressionAttributeNames: names} : {}),
      ...(prefix === searchPrefix ? {ReturnConsumedCapacity: 'TOTAL'} : {}),
      Limit: limit, ConsistentRead: true, ExclusiveStartKey: cursor}));
  }
  private async *indexRows<T>(PK: string, prefix: string, fields: (keyof T & string)[] = []) {
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.sourcePage(PK, prefix, cursor, fields);
      if (prefix === searchPrefix) {
        const cost = this.searchCosts.query;
        cost.capacity += page.ConsumedCapacity?.CapacityUnits ?? 0;
        for (const item of page.Items ?? []) {
          cost.items++;
          cost.bytes += itemBytes(item);
        }
      }
      for (const item of page.Items ?? []) yield {SK: item.SK as string, data: item.data as T};
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }
  // Foreground callers never wait on a full operator page.
  private indexReady(tenantId: string, PK: string, marker: IndexMarker) {
    const id = PK + '/' + marker;
    let pending = this.backfills.get(id);
    if (!pending) {
      pending = this.advanceIndex(tenantId, PK, marker).finally(() => this.backfills.delete(id));
      this.backfills.set(id, pending);
    }
    return pending;
  }
  private async advanceIndex(tenantId: string, PK: string, marker: IndexMarker, limit = FOREGROUND_BACKFILL_BUDGET) {
    const TableName = this.table;
    const ready = await this.client.send(new GetCommand({TableName, Key: {PK, SK: marker}, ConsistentRead: true}));
    if (ready.Item?.data) return true;
    // Leading ! sorts before the recon BETWEEN range and cannot match any
    // vehicle, CRM kind, equity, available or status query prefix.
    const Key = {PK, SK: '!BACKFILL#' + marker};
    const progress = await this.client.send(new GetCommand({TableName, Key, ConsistentRead: true}));
    const expected = progress.Item?.cursor as string | undefined;
    // A terminal cursor lets another runtime finish publishing the marker
    // after a crash, without replaying a page or allowing a stale writer to win.
    if (expected !== 'done') {
      const {phase, key, staged}: IndexCursor = expected === undefined ? {phase: 0} : JSON.parse(expected);
      const phases = marker === equityMarker ? equityPhases : marker === projectionMarker ? projectionPhases : undefined;
      const kind = phases?.[phase];
      const prefix = kind ? kind.toUpperCase() + '#' : 'VEHICLE#';
      const fields = kind === 'customer' ? ['id', 'tenantId', 'version', 'name', 'consent']
        : kind === 'deal' ? dealFields : kind ? ['id', 'tenantId', 'version', 'customerId'] : [];
      // Reserve all possible retries for each recon row.
      const size = marker === reconMarker ? Math.floor(limit / reconAttempts) : limit;
      const page = await this.sourcePage(PK, prefix, key, fields, size);
      const budget: ProjectionBudget = {remaining: limit, staged};
      let previousKey = key;
      for (const {SK, data, availableGroup} of page.Items ?? []) {
        assertScope(tenantId, data);
        if (marker === projectionMarker) {
          if (!budget.remaining || !await this.backfillProjection(tenantId, PK, {...data, kind}, budget)) {
            await this.writeCursor(Key, expected, JSON.stringify({phase, key: previousKey, staged: budget.staged}));
            return false;
          }
          previousKey = {PK, SK: prefix + data.id};
          budget.staged = undefined;
        } else if (kind && kind !== 'customer') await this.backfillEquityRow(PK, {...data, kind});
        else if (marker === lookupMarker) {
          if (!await this.backfillVehicleRefs(PK, SK, data, lookupPuts(TableName, PK, data))) return false;
        } else if (marker === searchMarker) {
          if (data.status === 'available') {
            const puts = await this.searchPuts(PK, searchKey(data.id), new Map([[data.id, searchRef(data)]]));
            if (!await this.backfillVehicleRefs(PK, SK, data, puts)) return false;
          }
        } else if (marker === reconMarker) await this.backfillReconRow(tenantId, PK, data);
        else if (data.status !== 'sold' && !availableGroup) await this.backfillStatusRow(PK, SK, data);
      }
      const next = page.LastEvaluatedKey ? JSON.stringify({phase, key: page.LastEvaluatedKey})
        : phases?.[phase + 1] ? JSON.stringify({phase: phase + 1}) : 'done';
      const saved = await this.writeCursor(Key, expected, next);
      if (!saved || next !== 'done') return false;
    }
    await this.client.send(new PutCommand({TableName, Item: {PK, SK: marker, data: true}}));
    return 'built' as const;
  }
  async backfillAvailable(tenantId: string): Promise<void> {
    const PK = `TENANT#${requireId(tenantId)}`;
    for (const marker of [statusMarker, searchMarker] as const) {
      while (!await this.advanceIndex(tenantId, PK, marker, indexPageSize)) {
        // Operator CLI only. Reload durable progress after each page or lost race.
      }
    }
  }
  // A split permanently replaces a leaf with an immutable routing row.
  // Children sort after their parent, so a paged query crossing a split
  // can see duplicate refs (deduped by id), but cannot skip moved refs.
  private async searchPuts(PK: string, SK: string, changes: SearchChanges): Promise<Transaction> {
    const TableName = this.table;
    const result = await this.client.send(new GetCommand({TableName, Key: {PK, SK},
      ConsistentRead: true, ReturnConsumedCapacity: 'TOTAL'}));
    const cost = this.searchCosts.get;
    cost.capacity += result.ConsumedCapacity?.CapacityUnits ?? 0;
    if (result.Item) {
      cost.items++;
      cost.bytes += itemBytes(result.Item);
    }
    const old = result.Item?.data as SearchBucket | undefined;
    if (old?.separators) {
      const groups = new Map<number, SearchChanges>();
      for (const [id, ref] of changes) {
        const hash = searchOrder(id);
        let index = 0;
        while (index < old.separators.length && hash >= old.separators[index]) index++;
        if (!groups.has(index)) groups.set(index, new Map());
        groups.get(index)!.set(id, ref);
      }
      return (await Promise.all([...groups].map(([i, group]) => this.searchPuts(PK, SK + '/' + i, group)))).flat();
    }

    const refs = (old?.refs ?? []).filter(ref => !changes.has(ref.id));
    for (const ref of changes.values()) if (ref) refs.push(ref);
    const version = (old?.version ?? 0) + 1;
    const leaf: SearchBucket = {version, refs: refs.sort(compareStock)};
    const puts: Transaction = [];
    const add = (key: string, data: SearchBucket) => {
      const Item = {PK, SK: key, data};
      if (itemBytes(Item) > PUBLIC_SEARCH_ITEM_BYTES) return false;
      puts.push({Put: {TableName, Item, ...(key === SK && old ? {
        ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
        ExpressionAttributeValues: {':v': old.version}
      } : {ConditionExpression: 'attribute_not_exists(PK)'})}});
      return true;
    };
    if (add(SK, leaf)) return puts;

    // Pack by immutable id hash, leaving half a leaf free for growth. A
    // legacy oversized row may need several children in the same transaction.
    const ordered = refs.map(ref => ({ref, hash: searchOrder(ref.id)})).sort((a, b) => a.hash < b.hash ? -1 : Number(a.hash > b.hash));
    const separators: string[] = [];
    const children: PublicSearchRef[][] = [[]];
    let bytes = 0;
    for (const {ref, hash} of ordered) {
      const size = itemBytes(ref) + 1;
      if (bytes && bytes + size > PUBLIC_SEARCH_ITEM_BYTES / 2) {
        separators.push(hash);
        children.push([]);
        bytes = 0;
      }
      children[children.length - 1].push(ref);
      bytes += size;
    }
    if (!add(SK, {version, refs: [], separators}) ||
        !children.every((group, i) => add(SK + '/' + i, {version: 1, refs: group.sort(compareStock)}))) {
      throw new Error('Oversized public search item');
    }
    return puts;
  }
  private async sendTransaction(items: Transaction) {
    const projections = items.flatMap(({Put}) => Put?.Item?.SK?.startsWith(searchPrefix) ? [Put.Item] : []);
    const result = await this.client.send(new TransactWriteCommand({TransactItems: items,
      ...(projections.length ? {ReturnConsumedCapacity: 'TOTAL'} : {})}));
    if (projections.length) {
      const cost = this.searchCosts.write;
      cost.items += projections.length;
      for (const item of projections) cost.bytes += itemBytes(item);
      for (const entry of result?.ConsumedCapacity ?? []) cost.transactionCapacity += entry.CapacityUnits ?? 0;
    }
  }
  private async backfillVehicleRefs(PK: string, SK: string, vehicle: Vehicle,
    puts: NonNullable<TransactWriteCommandInput['TransactItems']>) {
    try {
      await this.sendTransaction([
        {ConditionCheck: {TableName: this.table, Key: {PK, SK}, ConditionExpression: '#d = :vehicle',
          ExpressionAttributeNames: {'#d': 'data'}, ExpressionAttributeValues: {':vehicle': vehicle}}},
        ...puts
      ]);
      return true;
    } catch (error) {
      // A concurrent vehicle write maintained its own projection. A bucket
      // race with a different vehicle needs a retry from the same cursor.
      if (!(error instanceof Error && error.name === 'TransactionCanceledException')) throw error;
      const reasons = (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') return true;
      if (reasons?.some(r => r.Code === 'ConditionalCheckFailed' || r.Code === 'TransactionConflict')) return false;
      throw error;
    }
  }
  // Fold a batch into one conditional write per affected customer. A stale
  // read of a sibling sale must never overwrite another transaction's change.
  private async projectionWrites(tenantId: string, PK: string, records: ProjectionSource[], previous: EquityDeal[] = [], reserved = 0, backfill?: ProjectionBudget) {
    const changes = new Map<string, {customer?: EquityCustomer; sales: Map<string, ProjectedSale | null>}>();
    const change = (id: string) => {
      if (!changes.has(id)) changes.set(id, {sales: new Map()});
      return changes.get(id)!;
    };
    for (const deal of previous) {
      assertScope(tenantId, deal);
      if (deal.status === 'sold') change(deal.customerId).sales.set(deal.id, null);
    }
    for (const record of records) {
      if (record.kind === 'customer') {
        const {id, tenantId, name, consent} = record;
        change(id).customer = {id, tenantId, name, consent};
      } else if (record.status === 'sold') {
        const {customerId, ...sale} = soldCandidate(record);
        change(customerId).sales.set(record.id, {dealId: record.id, ...sale});
      }
    }
    const items: Transaction = [];
    const legacy: {customerId: string; version: number; guard: Transaction[number]; puts: Transaction}[] = [];
    const TableName = this.table;
    for (const [id, delta] of changes) {
      const Key = {PK, SK: projectionKey(id)};
      const current = (await this.client.send(new GetCommand({TableName, Key, ConsistentRead: true}))).Item?.data as EquityProjection | undefined;
      if (current) assertScope(tenantId, current.customer);
      const customer = delta.customer ?? current?.customer;
      if (!customer) {
        // Orphan or a legacy customer not yet reached by the customer phase.
        // Serialize before its creation so the subsequent deal phase sees us.
        items.push({ConditionCheck: {TableName, Key, ConditionExpression: 'attribute_not_exists(PK)'}});
        for (const [dealId, sale] of delta.sales) {
          if (!sale) items.push({Delete: {TableName, Key: {PK, SK: salePrefix(id) + requireId(dealId)}}});
        }
        continue;
      }
      const prefix = salePrefix(id);
      const saleKey = (dealId: string) => ({PK, SK: prefix + requireId(dealId)});
      const condition = current ? {
        ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
        ExpressionAttributeValues: {':v': current.version}
      } : {ConditionExpression: 'attribute_not_exists(PK)'};
      const data: EquityProjection = {version: (current?.version ?? 0) + 1, customer,
        soldCount: current?.soldCount ?? 0, latestSaleDate: current?.latestSaleDate ?? null,
        oldestSaleDate: current?.oldestSaleDate ?? null};
      items.push({Put: {TableName, Item: {...Key, data}, ...condition}});
      const include = ({saleDate}: Pick<ProjectedSale, 'saleDate'>) => {
        data.soldCount++;
        if (data.latestSaleDate === null || saleDate > data.latestSaleDate) data.latestSaleDate = saleDate;
        if (data.oldestSaleDate === null || saleDate < data.oldestSaleDate) data.oldestSaleDate = saleDate;
      };
      if (current?.sold) {
        const siblings = current.sold.filter(sale => !delta.sales.has(sale.dealId));
        data.soldCount = 0;
        data.latestSaleDate = data.oldestSaleDate = null;
        for (const sale of siblings) include(sale);
        legacy.push({customerId: id, version: current.version, guard: {ConditionCheck: {TableName, Key, ...condition}},
          puts: siblings.map(sale => ({Put: {TableName, Item: {...saleKey(sale.dealId), data: sale}}}))});
      } else if (data.soldCount) {
        // Inserts need no sibling reads. An update or replay may replace a
        // previously counted sale, even during a partially completed backfill.
        for (const [dealId, sale] of delta.sales) {
          if (!backfill && sale && !previous.some(d => d.id === dealId && d.customerId === id && d.status === 'sold')) continue;
          const old = (await this.client.send(new GetCommand({TableName, Key: saleKey(dealId), ConsistentRead: true}))).Item?.data as ProjectedSale | undefined;
          if (!old) continue;
          data.soldCount--;
          if (!data.soldCount) {
            data.latestSaleDate = data.oldestSaleDate = null;
            break;
          }
          if (old.saleDate !== sale?.saleDate && (old.saleDate === data.latestSaleDate || old.saleDate === data.oldestSaleDate)) {
            // Only losing an extreme requires visiting unaffected siblings.
            data.soldCount = 0;
            data.latestSaleDate = data.oldestSaleDate = null;
            for await (const {data: sibling} of this.indexRows<ProjectedSale>(PK, prefix, ['dealId', 'saleDate'])) {
              if (!delta.sales.has(sibling.dealId)) include(sibling);
            }
            break;
          }
        }
      }
      for (const [dealId, sale] of delta.sales) {
        if (sale) include(sale);
        items.push(sale ? {Put: {TableName, Item: {...saleKey(dealId), data: sale}}}
          : {Delete: {TableName, Key: saleKey(dealId)}});
      }
    }
    for (const {customerId, version, guard, puts} of legacy) {
      if (reserved + items.length + puts.length <= 100) {
        items.push(...puts);
        continue;
      }
      // Stage unchanged siblings only when they cannot fit in the caller's
      // transaction. Every page checks the same version. A failed page is
      // invisible and retryable since readers prefer the embedded history
      // until the final summary switch commits with all actual changes.
      // A legacy customer can span several transactions. Resume only under
      // the same summary guard, leaving the source cursor before this row.
      const staged = backfill?.staged;
      const start = staged?.customerId === customerId && staged.version === version ? staged.offset : 0;
      for (let offset = start; offset < puts.length; offset += 99) {
        try {
          await this.client.send(new TransactWriteCommand({TransactItems: [guard, ...puts.slice(offset, offset + 99)]}));
          if (backfill && --backfill.remaining === 0) {
            backfill.staged = {customerId, version, offset: offset + 99};
            return [];
          }
        } catch (error) {
          if (error instanceof Error && error.name === 'TransactionCanceledException') throw conflict();
          throw error;
        }
      }
    }
    return items;
  }
  private async backfillProjection(tenantId: string, PK: string, record: ProjectionSource, budget: ProjectionBudget) {
    if (record.kind === 'deal' && record.status !== 'sold') return true;
    const writes = await this.projectionWrites(tenantId, PK, [record], [], 1, budget);
    if (!writes.length) return false;
    if (!writes[0].Put) return true; // customer phase complete, orphan deal
    budget.remaining--;
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [
        {ConditionCheck: {TableName: this.table, Key: {PK, SK: record.kind.toUpperCase() + '#' + record.id},
          ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
          ExpressionAttributeValues: {':v': record.version}}},
        ...writes
      ]}));
    } catch (error) {
      // Only a changed source is safe to skip. A projection conflict retries the page.
      if (!(error instanceof Error && error.name === 'TransactionCanceledException' &&
        (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed')) throw error;
    }
    return true;
  }
  private async *projectionRows(PK: string) {
    // Exclude the marker itself from evaluated rows. IDs use [a-zA-Z0-9_-],
    // so readx~ precedes ready and ready! precedes every extension of ready.
    for (const [lo, hi] of [['', 'readx~'], ['ready!', '~']]) {
      let cursor: Record<string, unknown> | undefined;
      do {
        const page = await this.client.send(new QueryCommand({TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND SK BETWEEN :lo AND :hi',
          ExpressionAttributeValues: {':pk': PK, ':lo': projectionPrefix + lo, ':hi': projectionPrefix + hi},
          Limit: indexPageSize, ConsistentRead: true, ExclusiveStartKey: cursor}));
        for (const item of page.Items ?? []) yield item.data as EquityProjection;
        cursor = page.LastEvaluatedKey;
      } while (cursor);
    }
  }
  private async backfillEquityRow(PK: string, record: IndexedRecord) {
    const TableName = this.table;
    const row = equityRow(record);
    if (!row) return;
    // A concurrent CRM edit maintains its own row. Never resurrect an old pointer or sale.
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [
        {ConditionCheck: {TableName, Key: {PK, SK: `${record.kind.toUpperCase()}#${record.id}`},
          ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
          ExpressionAttributeValues: {':v': record.version}}},
        {Put: {TableName, Item: {PK, ...row}}}
      ]}));
    } catch (error) {
      if (!(error instanceof Error && error.name === 'TransactionCanceledException' &&
        (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed')) throw error;
    }
  }
  private async backfillReconRow(tenantId: string, PK: string, data: Vehicle) {
    // A concurrent edit maintains its own row. Never resurrect a moved
    // completion — but a version bump that keeps readyAt (a sale, say)
    // must not lose the row either: re-read and retry against the
    // current record before giving up on this vehicle.
    for (let attempt = 0; attempt < reconAttempts && data.readyAt; attempt++) {
      try {
        await this.client.send(new TransactWriteCommand({TransactItems: [
          {ConditionCheck: {TableName: this.table, Key: {PK, SK: `VEHICLE#${requireId(data.id)}`},
            ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
            ExpressionAttributeValues: {':v': data.version}}},
          {Put: {TableName: this.table, Item: {PK, SK: reconKey(data.readyAt, data.id), data: {id: data.id}}}}
        ]}));
        break;
      } catch (error) {
        if (!(error instanceof Error && error.name === 'TransactionCanceledException' &&
          (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed')) throw error;
        if (attempt + 1 === reconAttempts) break;
        const fresh = await this.client.send(new GetCommand({TableName: this.table,
          Key: {PK, SK: `VEHICLE#${requireId(data.id)}`}, ConsistentRead: true}));
        if (!fresh.Item?.data) break;
        data = fresh.Item.data as Vehicle;
        assertScope(tenantId, data);
      }
    }
  }
  private async backfillStatusRow(PK: string, SK: string, data: Vehicle) {
    const ref = statusRef(data);
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [
        {ConditionCheck: {TableName: this.table, Key: {PK, SK},
          ConditionExpression: '#data = :vehicle AND attribute_not_exists(availableGroup)',
          ExpressionAttributeNames: {'#data': 'data'}, ExpressionAttributeValues: {':vehicle': data}}},
        {Put: {TableName: this.table, Item: {PK, SK: statusKey(data.status, ref), data: [ref]}}}
      ]}));
    } catch (error) {
      // A concurrent mutation already maintained the index for the new state.
      if (!(error instanceof Error && error.name === 'TransactionCanceledException' &&
        (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed')) throw error;
    }
  }
  /** Operator-only migration for pre-MCP memberships; no scan and no role changes. */
  async bindSubject(tenantId: string, subject: string): Promise<void> {
    requireId(tenantId); requireId(subject);
    await this.client.send(new TransactWriteCommand({TransactItems: [
      {ConditionCheck: {TableName: this.table, Key: {PK: `TENANT#${tenantId}`, SK: `MEMBER#${subject}`},
        ConditionExpression: '#d.#u = :subject AND #d.#t = :tenant',
        ExpressionAttributeNames: {'#d': 'data', '#u': 'userId', '#t': 'tenantId'}, ExpressionAttributeValues: {':subject': subject, ':tenant': tenantId}}},
      {Put: {TableName: this.table, Item: {PK: `SUBJECT#${subject}`, SK: 'TENANT', data: {tenantId}},
        ConditionExpression: 'attribute_not_exists(PK) OR #d.#t = :tenant',
        ExpressionAttributeNames: {'#d': 'data', '#t': 'tenantId'}, ExpressionAttributeValues: {':tenant': tenantId}}}
    ]}));
  }
  /** Materialized operator queue, atomically maintained with the tenant row and outbox. */
  async ideasQueue(): Promise<Idea[]> {
    const rows: Idea[] = []; let cursor: Record<string, unknown> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {':pk': 'OPERATOR#IDEAS', ':prefix': 'IDEA#'},
        ConsistentRead: true, ExclusiveStartKey: cursor}));
      rows.push(...(result.Items ?? []).map(item => item.data as Idea)); cursor = result.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }
  /** Materialized operator queue, atomically maintained with the tenant row and outbox. */
  async assistantWaitlistQueue(): Promise<AssistantWaitlistEntry[]> {
    const rows: AssistantWaitlistEntry[] = []; let cursor: Record<string, unknown> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {':pk': 'OPERATOR#ASSISTANTWAITLIST', ':prefix': 'WAITLIST#'},
        ConsistentRead: true, ExclusiveStartKey: cursor}));
      rows.push(...(result.Items ?? []).map(item => item.data as AssistantWaitlistEntry)); cursor = result.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }
  /** Per-endpoint rows avoid lost updates between endpoints in the same tenant.
   * A durable migration marker also covers empty registries and mixed old/new data. */
  async webhookTenantIds(): Promise<string[]> {
    const registry = {PK: 'OPERATOR#WEBHOOKS'};
    const tenants = new Set<string>(); let cursor: Record<string, unknown> | undefined;
    let migrated = false;
    do {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: {':pk': registry.PK},
        ConsistentRead: true, ExclusiveStartKey: cursor}));
      for (const item of result.Items ?? []) {
        if (item.SK === 'MIGRATED') migrated = true;
        else tenants.add(requireId(item.data.tenantId));
      }
      cursor = result.LastEvaluatedKey;
    } while (cursor);
    if (migrated) return [...tenants].sort();
    do {
      const page = await this.migrateWebhookRegistryPage(cursor);
      for (const tenantId of page.tenants) tenants.add(tenantId);
      cursor = page.next;
    } while (cursor);
    return [...tenants].sort();
  }
  private async migrateWebhookRegistryPage(cursor?: Record<string, unknown>, limit?: number) {
    const registry = {PK: 'OPERATOR#WEBHOOKS'};
    const tenants = new Set<string>();
    // Conditional checks prevent resurrecting an endpoint disabled after the scan.
    const result: ScanCommandOutput = await this.client.send(new ScanCommand({TableName: this.table,
      FilterExpression: 'begins_with(SK, :prefix) AND #d.#enabled = :enabled',
      ProjectionExpression: 'PK, SK, #d.#tenant, #d.#id, #d.#version',
      ExpressionAttributeNames: {'#d': 'data', '#enabled': 'enabled', '#tenant': 'tenantId', '#id': 'id', '#version': 'version'},
      ExpressionAttributeValues: {':prefix': 'WEBHOOK#', ':enabled': true},
      ConsistentRead: true, ExclusiveStartKey: cursor, Limit: limit}));
    for (const item of result.Items ?? []) {
      const {tenantId, id, version} = item.data;
      requireId(tenantId); requireId(id);
      await this.client.send(new TransactWriteCommand({TransactItems: [
        {ConditionCheck: {TableName: this.table, Key: {PK: `TENANT#${tenantId}`, SK: `WEBHOOK#${id}`},
          ConditionExpression: '#d.#v = :v AND #d.#e = :e', ExpressionAttributeNames: {'#d': 'data', '#v': 'version', '#e': 'enabled'}, ExpressionAttributeValues: {':v': version, ':e': true}}},
        {Put: {TableName: this.table, Item: {...registry, SK: `${tenantId}#${id}`, data: {tenantId, endpointId: id}}}}
      ]}));
      tenants.add(tenantId);
    }
    if (!result.LastEvaluatedKey) {
      await this.client.send(new TransactWriteCommand({TransactItems: [{Put: {TableName: this.table, Item: {...registry, SK: 'MIGRATED'}}}]}));
    }
    return {tenants, next: result.LastEvaluatedKey};
  }
  async webhookDrainTenants(after: string | undefined, limit: number) {
    const PK = 'OPERATOR#WEBHOOKS';
    const migrated = await this.client.send(new GetCommand({TableName: this.table, Key: {PK, SK: 'MIGRATED'}, ConsistentRead: true}));
    if (!migrated.Item) {
      const key = {PK: 'OPERATOR#WEBHOOKDRAIN', SK: 'MIGRATION'};
      const progress = await this.client.send(new GetCommand({TableName: this.table, Key: key, ConsistentRead: true}));
      const cursor = progress.Item?.cursor as string | undefined;
      const page = await this.migrateWebhookRegistryPage(cursor ? JSON.parse(cursor) : undefined, WEBHOOK_DRAIN_PAGE_SIZE);
      if (page.next) await this.writeCursor(key, cursor, JSON.stringify(page.next));
    }
    const tenants: string[] = [];
    let lowerBound = after ? requireId(after) + '#~' : '#';
    let wrapped = !after;
    while (tenants.length < limit) {
      // IDs contain only ASCII letters, digits, hyphens and underscores, so
      // the upper sentinel skips all endpoint rows of the previous tenant.
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND SK > :lower',
        ExpressionAttributeValues: {':pk': PK, ':lower': lowerBound},
        ConsistentRead: true, Limit: 1}));
      const item = result.Items?.[0];
      if (!item) {
        if (wrapped) break;
        wrapped = true;
        lowerBound = '#';
        continue;
      }
      lowerBound = item.SK;
      if (item.SK === 'MIGRATED') continue;
      const tenantId = requireId(item.data.tenantId);
      if (tenants.includes(tenantId)) break;
      tenants.push(tenantId);
      lowerBound = tenantId + '#~';
    }
    return tenants;
  }
  private webhookDrainKey(scope: WebhookDrainScope) {
    return {PK: 'OPERATOR#WEBHOOKDRAIN', SK: ['CURSOR', ...scope.map(requireId)].join('#')};
  }
  async webhookDrainCursor(scope: WebhookDrainScope): Promise<string | undefined> {
    const result = await this.client.send(new GetCommand({TableName: this.table, Key: this.webhookDrainKey(scope), ConsistentRead: true}));
    return result.Item?.cursor;
  }
  async saveWebhookDrainCursor(scope: WebhookDrainScope, expected: string | undefined, cursor: string) {
    await this.writeCursor(this.webhookDrainKey(scope), expected, cursor);
  }
  private async writeCursor(key: {PK: string; SK: string}, expected: string | undefined, cursor: string) {
    try {
      await this.client.send(new PutCommand({TableName: this.table, Item: {...key, cursor},
        ...(expected === undefined ? {ConditionExpression: 'attribute_not_exists(PK)'} : {
          ConditionExpression: '#cursor = :expected', ExpressionAttributeNames: {'#cursor': 'cursor'},
          ExpressionAttributeValues: {':expected': expected}
        })}));
      return true;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException') throw error;
      return false;
    }
  }
  async tenantForSubject(subject: string): Promise<string | undefined> {
    const result = await this.client.send(new GetCommand({TableName: this.table,
      Key: {PK: `SUBJECT#${requireId(subject)}`, SK: 'TENANT'}, ConsistentRead: true}));
    return result.Item?.data?.tenantId;
  }
  async tenantForStripeCustomer(customerId: string): Promise<string | undefined> {
    const result = await this.client.send(new GetCommand({TableName: this.table,
      Key: {PK: `STRIPECUSTOMER#${requireId(customerId)}`, SK: 'TENANT'}, ConsistentRead: true}));
    return result.Item?.data?.tenantId;
  }
  async tenantForSlug(slug: string) {
    if (!/^[a-z0-9-]{1,128}$/.test(slug.toLowerCase())) return undefined;
    const result = await this.client.send(new GetCommand({TableName: this.table,
      Key: {PK: `SLUG#${slug.toLowerCase()}`, SK: 'TENANT'}, ConsistentRead: true}));
    const data = result.Item?.data as {tenantId: string; currentSlug: string | null; alias: boolean; expiresAt?: string} | undefined;
    return data ? {tenantId: requireId(data.tenantId), currentSlug: data.currentSlug, alias: data.alias === true, ...(data.expiresAt ? {expiresAt: data.expiresAt} : {})} : undefined;
  }
  forTenant(tenantId: string): TenantRepository {
    requireId(tenantId);
    const PK = `TENANT#${tenantId}`;
    const vehicleRows = async function* (this: DynamoRepositories, cursor?: Record<string, unknown>) {
      do {
        const result = await this.client.send(new QueryCommand({TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: {':pk': PK, ':prefix': 'VEHICLE#'}, ConsistentRead: true, ExclusiveStartKey: cursor}));
        for (const item of result.Items ?? []) {
          const data = item.data as Vehicle;
          assertScope(tenantId, data);
          yield {data, group: item.availableGroup as string | undefined};
        }
        cursor = result.LastEvaluatedKey;
      } while (cursor);
    }.bind(this);
    const history = async (query: VehicleQuery, groups?: Map<string, string>): Promise<Vehicle[]> => {
      const vehicles: Vehicle[] = [];
      for await (const {data, group} of vehicleRows()) {
        if (!matches(data, query)) continue;
        if (group && groups) groups.set(data.id, group);
        vehicles.push(data);
      }
      return vehicles;
    };
    // Preserve the status index’s import batches for listStatuses during backfill.
    const groupOrder = (vehicles: Vehicle[], groups: Map<string, string>) => {
      const batches = new Map<string, Vehicle[]>();
      for (const v of vehicles) {
        const group = groups.get(v.id);
        const key = group ? 'group#' + group : 'vehicle#' + v.id;
        const batch = batches.get(key) ?? [];
        batch.push(v);
        batches.set(key, batch);
      }
      return [...batches.values()].map(batch => batch.sort(compareRefs))
        .sort((a, b) => compareRefs(a[0], b[0])).flat();
    };
    const key = (SK: string) => ({PK, SK});
    const get = async <T>(SK: string): Promise<T | undefined> => {
      const result = await this.client.send(new GetCommand({TableName: this.table, Key: key(SK), ConsistentRead: true}));
      return result.Item?.data as T | undefined;
    };
    const put = (SK: string, data: unknown, condition = 'attribute_not_exists(PK)', version?: number, metadata?: {importedSold?: boolean; availableGroup?: string; availableRefs?: StatusRef[]; reservedRefs?: StatusRef[]; reconRefs?: StatusRef[]; report?: MigrationImport}) => ({Put: {
      TableName: this.table, Item: {...key(SK), data, ...metadata}, ConditionExpression: condition,
      ...(version === undefined ? {} : {ExpressionAttributeNames: {'#d': 'data', '#v': 'version'}, ExpressionAttributeValues: {':v': version}})
    }});
    const refPut = (v: Vehicle) => ({Put: {TableName: this.table,
      Item: {...key(statusKey(v.status, v)), data: [statusRef(v)]}}});
    const remove = (SK: string) => ({Delete: {TableName: this.table, Key: key(SK)}});
    const indexed = async (status: Status, featured?: number) => {
      const rows: Vehicle[] = [];
      const read = async (refs: StatusRef[]) => {
        for (let start = 0; start < refs.length; start += 32) {
          const batch = await Promise.all(refs.slice(start, start + 32).map(v => get<Vehicle>(`VEHICLE#${requireId(v.id)}`)));
          for (const v of batch) {
            if (v?.tenantId !== tenantId || v.status !== status) continue;
            rows.push(v);
          }
        }
      };
      const best: StatusRef[] = [];
      let cursor: Record<string, unknown> | undefined;
      let groups = 0;
      do {
        const page = await this.client.send(new QueryCommand({TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: {':pk': PK, ':prefix': prefixFor(status)}, ConsistentRead: true,
          ExclusiveStartKey: cursor, Limit: featured ? featured - groups : 32}));
        const refs = (page.Items ?? []).flatMap(item => item.data as StatusRef[]);
        groups += page.Items?.length ?? 0;
        if (featured) best.push(...refs);
        else await read(refs);
        cursor = page.LastEvaluatedKey;
      } while (cursor && (!featured || groups < featured));
      // The first N groups contain the first N vehicles, including tied imports.
      if (featured) await read(best.sort(compareRefs).slice(0, featured));
      return rows;
    };
    const listStatuses = async (statuses: Status[]) => {
      const unique = [...new Set(statuses)];
      const migrating = unique.some(status => status !== 'sold') && !await this.indexReady(tenantId, PK, statusMarker);
      const groups = new Map<string, string>();
      // Unbounded until ready. Any vehicle can affect list membership and import ordering.
      const source = migrating ? await history({status: unique.length === 1 ? unique[0] : undefined}, groups) : undefined;
      const rows = new Map<string, Vehicle>();
      for (const status of unique) {
        let batch: Vehicle[];
        if (source) {
          batch = source.filter(v => v.status === status);
          if (status !== 'sold') batch = groupOrder(batch, groups);
        } else batch = status === 'sold' ? await history({status}) : await indexed(status);
        for (const v of batch) rows.set(v.id, v);
      }
      return [...rows.values()];
    };
    const list = async (query: VehicleQuery) => {
      if (!query.status || query.status === 'sold') return history(query);
      return (await listStatuses([query.status])).filter(v => matches(v, query)).sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
    };
    // A full 47-vehicle mixed import uses all 100 transaction slots. Keep
    // its ordered run on the migration epoch until the next import or first
    // edit. Each transfer atomically removes only the entries it copies.
    const flushImport = async () => {
      const epoch = await get<MigrationEpoch>('MIGRATION#EPOCH');
      if (!epoch) return;
      let pending = epoch;
      const transfer = async (puts: NonNullable<TransactWriteCommandInput['TransactItems']>, data: MigrationEpoch) => {
        await transact([...puts, {Put: {TableName: this.table, Item: {...key('MIGRATION#EPOCH'), data},
          ConditionExpression: '#d = :pending', ExpressionAttributeNames: {'#d': 'data'},
          ExpressionAttributeValues: {':pending': pending}}}]);
        pending = data;
      };
      // Even a full import fits two small lookup rows per vehicle plus the epoch.
      if (epoch.lookup) {
        const {lookup, ...rest} = epoch;
        await transfer(lookup.flatMap(v => lookupPuts(this.table, PK, v)), rest);
      }
      if (!epoch.search) return;
      // Limit by refs, since one root can now touch many leaves. Keep
      // changes to each leaf together and reserve a slot for the epoch.
      let remaining = epoch.search;
      let limit = 8;
      while (remaining.length) {
        const buckets = new Map<string, SearchChanges>();
        for (const ref of remaining.slice(0, limit)) {
          const sk = searchKey(ref.id);
          if (!buckets.has(sk)) buckets.set(sk, new Map());
          buckets.get(sk)!.set(ref.id, ref);
        }
        const puts = (await Promise.all([...buckets].map(([sk, changes]) => this.searchPuts(PK, sk, changes)))).flat();
        // Multiple oversized legacy roots can split in the same batch.
        if (limit > 1 && (puts.length > 99 || puts.reduce((n, p) => n + itemBytes(p.Put!.Item), 0) > 3 * 1024 * 1024)) {
          limit /= 2;
          continue;
        }
        remaining = remaining.slice(limit);
        await transfer(puts, {version: epoch.version, ...(remaining.length ? {search: remaining} : {})});
      }
    };
    const searchChange = (id: string, next?: Vehicle) => this.searchPuts(PK, searchKey(id),
      new Map([[id, next?.status === 'available' ? searchRef(next) : undefined]]));
    const indexChange = async (id: string, expectedVersion: number, next?: Vehicle) => {
      const old = (await this.client.send(new GetCommand({TableName: this.table,
        Key: key(`VEHICLE#${requireId(id)}`), ConsistentRead: true}))).Item;
      if (!old || old.data.version !== expectedVersion) throw conflict();
      const changes: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
      if (old.availableGroup || old.importedSold) await flushImport();
      const keys = next ? lookupKeys(next) : [];
      for (const sk of lookupKeys(old.data)) if (!keys.includes(sk)) changes.push(remove(sk));
      // Refresh unchanged keys too in case a concurrent backfill loses its condition.
      if (next) changes.push(...lookupPuts(this.table, PK, next));
      if (old.data.status === 'available' || next?.status === 'available') {
        changes.push(...await searchChange(id, next));
      }
      if (old.data.readyAt && old.data.readyAt !== next?.readyAt) changes.push(remove(reconKey(old.data.readyAt, id)));
      // Put on every write of a ready vehicle, not only on a date change: if
      // the one-time backfill's version check loses to this write, this put
      // is what still lands the completion row.
      if (next?.readyAt) changes.push({Put: {TableName: this.table,
        Item: {...key(reconKey(next.readyAt, id)), data: {id: requireId(id)}}}});
      if (old.availableGroup) {
        const historyKey = key(`MIGRATION-HISTORY#${old.availableGroup}`);
        const history = await this.client.send(new GetCommand({TableName: this.table, Key: historyKey, ConsistentRead: true}));
        const field = refsField(old.data.status);
        const refs = history.Item?.[field] as StatusRef[] | undefined;
        if (!refs?.some(ref => ref.id === id)) throw conflict();
        const remaining = refs.filter(ref => ref.id !== id);
        const previousKey = groupKey(old.data.status, refs, old.availableGroup);
        // Detach only the edited member. The history condition serializes
        // concurrent edits to different members of the same import.
        changes.push({Update: {TableName: this.table, Key: historyKey,
          UpdateExpression: `SET ${field} = :remaining`, ConditionExpression: `${field} = :refs`,
          ExpressionAttributeValues: {':refs': refs, ':remaining': remaining}}});
        if (remaining.length) {
          const newKey = groupKey(old.data.status, remaining, old.availableGroup);
          changes.push({Put: {TableName: this.table, Item: {...key(newKey), data: remaining}}});
          if (newKey !== previousKey) changes.push(remove(previousKey));
        } else changes.push(remove(previousKey));
      } else if (old.data.status !== 'sold' &&
          (!next || next.status !== old.data.status || old.data.createdAt !== next.createdAt)) {
        changes.push(remove(statusKey(old.data.status, old.data)));
      }
      if (next && next.status !== 'sold') changes.push(refPut(next));
      return changes;
    };
    // A subject has the same immutable dealership binding as its Cognito identity.
    const subjectPut = (subject: string) => ({Put: {TableName: this.table,
      Item: {PK: `SUBJECT#${requireId(subject)}`, SK: 'TENANT', data: {tenantId}},
      ConditionExpression: 'attribute_not_exists(PK) OR #d.#t = :tenant',
      ExpressionAttributeNames: {'#d': 'data', '#t': 'tenantId'}, ExpressionAttributeValues: {':tenant': tenantId}}});
    const eventPut = (event: OutboxEvent) => { assertScope(tenantId, event); return put(`EVENT#${event.id}`, event); };
    const transact = async (items: Transaction) => {
      try { await this.sendTransaction(items); }
      catch (error) {
        // A concurrent write to the same item (TransactionConflict) is the
        // same client-visible outcome as a failed version condition: the
        // record changed under the caller — a 409, never a 500.
        if (error instanceof Error && error.name === 'TransactionCanceledException' &&
          (error as Error & {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.some(r => r.Code === 'ConditionalCheckFailed' || r.Code === 'TransactionConflict')) throw conflict();
        throw error;
      }
    };
    const spendingKey = (start: string) => `ASSISTANTBALANCE#${requireCycleStart(start)}`;
    const spendingPut = (start: string, spent: AssistantSpending, expected: number, cycleVersion: number, cursor?: string) =>
      put(spendingKey(start), {version: expected + 1, cycleVersion, spent, ready: !cursor, ...(cursor ? {cursor} : {})},
        expected ? '#d.#v = :v' : 'attribute_not_exists(PK)', expected || undefined);
    const cycleCheck = (start: string, version: number) => ({ConditionCheck: {TableName: this.table,
      Key: key(`ASSISTANTCYCLE#${requireCycleStart(start)}`), ConditionExpression: '#d.#v = :v',
      ExpressionAttributeNames: {'#d': 'data', '#v': 'version'}, ExpressionAttributeValues: {':v': version}}});
    // Grant changes preserve spending. Only advance a checkpoint that was valid
    // before the change, or we could bless an older writer's missed debit.
    const cycleSpending = async (cycle: AssistantCycle) => {
      if (cycle.version === 1) return [spendingPut(cycle.id, emptySpending, 0, cycle.version)];
      const old = await get<SpendingProjection>(spendingKey(cycle.id));
      return old?.cycleVersion === cycle.version - 1
        ? [spendingPut(cycle.id, old.spent, old.version, cycle.version, old.cursor)] : [];
    };
    const spendingPage = async (start: string, spent: AssistantSpending, cursor?: string) => {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {':pk': PK, ':prefix': `ASSISTANTLEDGER#${start}#`},
        ConsistentRead: true, Limit: ASSISTANT_BACKFILL_ROWS, ...(cursor ? {ExclusiveStartKey: key(cursor)} : {})}));
      for (const item of result.Items ?? []) spent = addSpending(spent, start, ledgerEntries(item.data));
      return {spent, cursor: result.LastEvaluatedKey?.SK as string | undefined};
    };
    const spending = async (start: string) => {
      for (let attempt = 0; ; attempt++) {
        const old = await get<SpendingProjection>(spendingKey(start));
        // Pre-#333 settlements advance the cycle without touching the projection.
        // A missing or stale generation invalidates even a partial prefix.
        const cycle = await get<AssistantCycle>(`ASSISTANTCYCLE#${start}`);
        if (!cycle) throw conflict();
        const cycleVersion = cycle.version;
        const valid = old?.cycleVersion === cycleVersion ? old : undefined;
        if (valid?.ready) return {spent: valid.spent, version: valid.version, cycleVersion, cycle};
        // An exact first answer needs every unknown row. Persist each page
        // before continuing: for a stable generation, N remaining rows cost
        // N reads total across calls, with at most ASSISTANT_BACKFILL_ROWS in
        // memory. A conflict retries from the winning fenced checkpoint.
        let version = old?.version ?? 0, spent = valid?.spent ?? emptySpending, cursor = valid?.cursor;
        try {
          do {
            ({spent, cursor} = await spendingPage(start, spent, cursor));
            await transact([cycleCheck(start, cycleVersion), spendingPut(start, spent, version, cycleVersion, cursor)]);
            version++;
          } while (cursor);
          return {spent, version, cycleVersion, cycle};
        } catch (error) {
          if (error instanceof ApiError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    };
    // Only the current minute counts. Keep it an extra hour for late writes
    // and clock skew before DynamoDB TTL can remove the row.
    const counterRetentionSeconds = 60 * 60;
    const consumeSiteAttempt = async (SK: string, bucket: number, limit: number) => {
      const expiresAt = (bucket + 1) * 60 + counterRetentionSeconds;
      // One persistent row per rate key and window. Conditional writes
      // enforce the limit across concurrent requests and Lambda instances.
      for (let attempt = 0; attempt <= limit; attempt++) {
        const old = await get<{bucket: number; count: number}>(SK);
        const count = old?.bucket === bucket ? old.count : 0;
        if (count >= limit) return false;
        try {
          await transact([{Put: {TableName: this.table, Item: {...key(SK), expiresAt, data: {bucket, count: count + 1}},
            ConditionExpression: old ? '#d.#b = :b AND #d.#c = :c' : 'attribute_not_exists(PK)',
            ...(old ? {ExpressionAttributeNames: {'#d': 'data', '#b': 'bucket', '#c': 'count'}, ExpressionAttributeValues: {':b': old.bucket, ':c': old.count}} : {})}}]);
          return true;
        } catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'CONFLICT') throw error; }
      }
      return false;
    };
    const listRows = async <T>(prefix: string): Promise<T[]> => {
      const rows: T[] = []; let cursor: Record<string, unknown> | undefined;
      do {
        const result = await this.client.send(new QueryCommand({TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: {':pk': PK, ':prefix': prefix}, ConsistentRead: true, ExclusiveStartKey: cursor}));
        rows.push(...(result.Items ?? []).map(item => item.data as T)); cursor = result.LastEvaluatedKey;
      } while (cursor);
      return rows;
    };
    const queryWebhookEvents = (endpoints: WebhookEndpoint[], limit: number, cursor?: Record<string, unknown>) => {
      const names: Record<string, string> = {'#d': 'data', '#type': 'type'};
      const values: Record<string, unknown> = {':pk': PK, ':prefix': 'EVENT#'};
      const clauses = endpoints.map((endpoint, i) => {
        names[`#done${i}`] = `DONE#${endpoint.id}`;
        const types = endpoint.eventTypes.map((type, j) => { values[`:t${i}_${j}`] = type; return `:t${i}_${j}`; });
        return `(attribute_not_exists(#done${i}) AND #d.#type IN (${types.join(', ')}))`;
      });
      return this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        FilterExpression: clauses.join(' OR '), ExpressionAttributeNames: names,
        ExpressionAttributeValues: values, Limit: limit, ConsistentRead: true, ExclusiveStartKey: cursor}));
    };
    const lookupWebhookDelivery = async (id: string) => {
      const previous = await get<WebhookDelivery>(`DELIVERY#${id}`);
      // Legacy terminal deliveries have no completion attribute yet. Point
      // reads preserve exact accounting and lazily suppress future transfers.
      if (previous && previous.status !== 'pending') await transact([{Update: {TableName: this.table,
        Key: key(`EVENT#${requireId(previous.eventId)}`), UpdateExpression: 'SET #done = :done',
        ExpressionAttributeNames: {'#done': `DONE#${requireId(previous.endpointId)}`}, ExpressionAttributeValues: {':done': true}}}]);
      return previous;
    };
    const workspaceUsers = async () => {
      const [users, members] = await Promise.all([listRows<User>('USER#'), listRows<Membership>('MEMBER#')]);
      return members.map(membership => ({membership, user: users.find(u => u.id === membership.userId)!}));
    };
    const latestAssistantCycle = async () => {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {':pk': PK, ':prefix': 'ASSISTANTCYCLE#'}, ConsistentRead: true, ScanIndexForward: false, Limit: 1}));
      return result.Items?.[0]?.data as AssistantCycle | undefined;
    };
    const duePrefix = 'ASSISTANTDUE#';
    const recoveryPage = async <T>(prefix: string, cursor?: string, limit = ASSISTANT_RECOVERY_LIMIT) => {
      const result = await this.client.send(new QueryCommand({TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {':pk': PK, ':prefix': prefix}, ConsistentRead: true, Limit: limit,
        ...(cursor && {ExclusiveStartKey: key(cursor)})}));
      return {items: (result.Items ?? []) as {SK: string; data: T}[], next: result.LastEvaluatedKey?.SK as string | undefined};
    };
    const removeDue = async (pointer: string, required = false) => {
      const row = await get<AssistantLedgerEntry>(pointer);
      // A late marker cannot be consumed unless we also know its index key.
      if (!row && required) throw conflict();
      return row ? [remove(duePrefix + dueKey(row))] : [];
    };
    const pending = async (prefix: string, id?: string) => {
      if (id === undefined) return listRows<PendingAssistantRefund>(prefix);
      const row = await get<PendingAssistantRefund>(prefix + requireId(id));
      return row ? [row] : [];
    };
    // Old pointers sort by random id. Walk each prefix once, checking the
    // authoritative pointer in the same transaction so delivery or settlement
    // cannot leave a resurrected index entry behind.
    const indexPointers = async (prefix: string) => {
      const checkpoint = 'ASSISTANTINDEX#' + prefix;
      const state = await get<{version: number; cursor?: string; migrating?: boolean; done?: boolean}>(checkpoint);
      if (state?.done) return true;
      const {items, next} = await recoveryPage<PendingAssistantRefund>(prefix, state?.cursor);
      const changes: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
      for (const {SK, data} of items) {
        const index = duePrefix + dueKey(data);
        if (!await get(index)) changes.push(
          {ConditionCheck: {TableName: this.table, Key: key(SK), ConditionExpression: 'attribute_exists(PK)'}},
          put(index, data));
      }
      // Do not pay in random id order while older unindexed turns may
      // remain on another page. New writers already maintain the index.
      const migrating = state?.migrating || changes.length > 0;
      await transact([...changes, put(checkpoint, {version: (state?.version ?? 0) + 1, ...(next ? {cursor: next, migrating} : {done: true})},
        state ? '#d.#v = :v' : 'attribute_not_exists(PK)', state?.version)]);
      return !next || !migrating;
    };
    const advanceLegacy = async (current: string, starts: string[]) => {
      // Keep unfinished cycles discoverable even after a skipped-month
      // rollover. A completed migration needs only a point read thereafter.
      const jobs = 'ASSISTANTLEGACYJOB#';
      for (const start of [...starts, current].sort()) {
        const status = 'ASSISTANTLEGACY#' + requireCycleStart(start);
        if (!await get(status)) await transact([put(status, {version: 1}), put(jobs + start, {start})]);
      }
      const {items} = await recoveryPage<{start: string}>(jobs, undefined, 3);
      for (const {SK, data: {start}} of items) {
        const status = 'ASSISTANTLEGACY#' + start;
        const state = await get<LegacyProgress>(status);
        if (!state || state.done) continue;
        const cycle = await repository.assistantCycle(start);
        const progress = cycle ? await legacyStep(state, cycle.allotmentCredits, async cursor => {
          const {items, next} = await recoveryPage<LedgerRow>('ASSISTANTLEDGER#' + start + '#', cursor);
          return {rows: items.flatMap(item => ledgerEntries(item.data)), next};
        }, id => repository.assistantLedgerEntry(start, id), async marker => {
          const refundId = marker.id.slice(0, -'-pending'.length);
          if (current !== start && await repository.assistantLedgerEntry(current, refundId)) return false;
          if (await repository.importPendingAssistantRefund(marker)) return true;
          // A transaction conflict alone does not prove another worker paid.
          // Keep the checkpoint until a durable payment can be established.
          if (!await get('ASSISTANTREFUNDED#' + refundId) && !await repository.assistantLedgerEntry(start, refundId)) throw conflict();
          return false;
        })
          : {version: state.version + 1, done: true};
        await transact([put(status, progress, '#d.#v = :v', state.version), ...(progress.done ? [remove(SK)] : [])]);
        if (cycle) break; // One physical ledger page across all scheduled cycles.
      }
    };
    const repository: TenantRepository = {
      webhookDispatchScope: {owner: this, tenantId},
      acceptInvite: async (invite, user, now, attribution) => {
        // Read the guard before the profile: competing acceptances cannot move the first stamp.
        const guard = await get<{version: number}>('MEMBERSHIP_GUARD');
        const current = await get<import('@freedms/shared').Invite>(`INVITE#${requireId(invite.id)}`);
        const write = acceptanceWrite(tenantId, current, invite, user, await workspaceUsers(), now, await get<Tenant>('PROFILE'), attribution);
        if (!write) return 'already-member';
        const {record, member, event, memberEvent, tenant} = write;
        await transact([
          put('MEMBERSHIP_GUARD', {version: (guard?.version ?? 0) + 1}, guard ? '#d.#v = :v' : 'attribute_not_exists(PK)', guard?.version),
          put(`INVITE#${invite.id}`, record, '#d.#v = :v', invite.version),
          ...(this.subjectBindings ? [subjectPut(user.id)] : []), put(`USER#${requireId(user.id)}`, user), put(`MEMBER#${user.id}`, member), eventPut(event), eventPut(memberEvent), put('PROFILE', tenant, 'attribute_exists(PK)')
        ]);
        return 'accepted';
      },
      scrubInvite: async record => {
        if ('token' in record || record.tenantId !== tenantId) return false;
        try {
          await this.client.send(new PutCommand({TableName: this.table, Item: {...key(`INVITE#${requireId(record.id)}`), data: record},
            ConditionExpression: '#d.#v = :v AND attribute_exists(#d.#token)',
            ExpressionAttributeNames: {'#d': 'data', '#v': 'version', '#token': 'token'},
            ExpressionAttributeValues: {':v': record.version}}));
          return true;
        } catch (error) {
          // A version/token mismatch, or an overlap with an in-flight invite
          // transaction, both mean "not scrubbed now" — never a fatal error.
          if (error instanceof Error && ['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error.name)) return false;
          throw error;
        }
      },
      workspaceUsers,
      saveMember: async (user, member, expected, event) => {
        assertScope(tenantId, member, event);
        // Read the guard BEFORE the snapshot. Every membership writer advances it,
        // making last-admin and duplicate-email checks serializable, including legacy rows.
        const guard = await get<{version: number}>('MEMBERSHIP_GUARD');
        validateMemberWrite(user, member, expected, event, await workspaceUsers());
        await transact([
          put('MEMBERSHIP_GUARD', {version: (guard?.version ?? 0) + 1}, guard ? '#d.#v = :v' : 'attribute_not_exists(PK)', guard?.version),
          ...(this.subjectBindings ? [subjectPut(user.id)] : []), {Put: {TableName: this.table, Item: {...key(`USER#${requireId(user.id)}`), data: user}}},
          {Put: {TableName: this.table, Item: {...key(`MEMBER#${requireId(member.userId)}`), data: member}}}, eventPut(event)
        ]);
      },
      mcpGrants: () => listRows<McpGrant>('MCPGRANT#'),
      mcpGrant: id => get<McpGrant>(`MCPGRANT#${requireId(id)}`),
      saveMcpGrant: async (record, expectedVersion, event) => {
        assertMcpGrant(tenantId, record, expectedVersion, event);
        const row = put(`MCPGRANT#${requireId(record.id)}`, record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined);
        const guardedRow = expectedVersion ? {Put: {...row.Put,
          ConditionExpression: '#d.#v = :v AND #d.userId = :user AND #d.clientId = :client' + (event?.type === 'mcp-grant.authorized' ? '' : ' AND #d.revokedAt = :active'),
          ExpressionAttributeValues: {':v': expectedVersion, ':user': record.userId, ':client': record.clientId, ...(event?.type === 'mcp-grant.authorized' ? {} : {':active': null})}
        }} : row;
        // A separate unique pair guard makes concurrent first uses create only one grant.
        await transact([
          guardedRow,
          ...(expectedVersion ? [] : [put(`MCPGRANTPAIR#${encodeURIComponent(record.userId)}#${encodeURIComponent(record.clientId)}`, {id: record.id})]),
          ...(event ? [eventPut(event)] : [])
        ]);
      },
      assistantBillingLink: () => get<AssistantBillingLink>('ASSISTANTBILLING'),
      saveAssistantBillingLink: async (record, event) => {
        assertBillingLink(tenantId, record, event);
        await transact([put('ASSISTANTBILLING', record), eventPut(event), {Put: {TableName: this.table,
          Item: {PK: `STRIPECUSTOMER#${requireId(record.customerId)}`, SK: 'TENANT', data: {tenantId}}, ConditionExpression: 'attribute_not_exists(PK)'}}]);
      },
      updateAssistantBillingLink: async (record, expected, event) => {
        assertBillingLink(tenantId, record, event);
        if (record.version !== expected + 1) throw new Error('Invalid billing version');
        const row = put('ASSISTANTBILLING', record, '#d.#v = :v AND #d.#c = :c', expected);
        Object.assign(row.Put!.ExpressionAttributeNames!, {'#c': 'customerId'}); Object.assign(row.Put!.ExpressionAttributeValues!, {':c': record.customerId});
        await transact([row, eventPut(event)]);
      },
      stripeEventProcessed: async id => !!await get(`STRIPERECEIPT#${requireId(id)}`),
      commitStripeEvent: async ({eventId, paymentId, plan, cycle, previousCycle, event}) => {
        assertAssistantPlan(tenantId, plan, plan.version - 1, event);
        if (cycle) assertAssistantCycle(tenantId, cycle, cycle.version - 1);
        await transact([
          ...(previousCycle ? [cycleCheck(previousCycle.id, previousCycle.version)] : []),
          put(`STRIPERECEIPT#${requireId(eventId)}`, {tenantId}),
          ...(paymentId ? [put(`STRIPERECEIPT#${requireId(paymentId)}`, {tenantId})] : []),
          put('ASSISTANTPLAN', plan, plan.version > 1 ? '#d.#v = :v' : 'attribute_not_exists(PK)', plan.version > 1 ? plan.version - 1 : undefined),
          ...(cycle ? await cycleSpending(cycle) : []),
          ...(cycle ? [put(`ASSISTANTCYCLE#${requireCycleStart(cycle.id)}`, cycle, cycle.version > 1 ? '#d.#v = :v' : 'attribute_not_exists(PK)', cycle.version > 1 ? cycle.version - 1 : undefined)] : []), eventPut(event)
        ]);
      },
      assistantPlan: () => get<AssistantPlan>('ASSISTANTPLAN'),
      saveAssistantPlan: async (record, expected, event) => {
        assertAssistantPlan(tenantId, record, expected, event);
        await transact([put('ASSISTANTPLAN', record, expected ? '#d.#v = :v' : 'attribute_not_exists(PK)', expected || undefined), eventPut(event)]);
      },
      assistantWaitlist: () => get<AssistantWaitlistEntry>('ASSISTANTWAITLIST'),
      saveAssistantWaitlist: async (record, expectedVersion, event) => {
        assertAssistantWaitlist(tenantId, record, expectedVersion, event);
        await transact([
          put('ASSISTANTWAITLIST', record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined),
          eventPut(event),
          {Put: {TableName: this.table, Item: {PK: 'OPERATOR#ASSISTANTWAITLIST', SK: `WAITLIST#${tenantId}`, data: record}}}
        ]);
      },
      deleteAssistantWaitlist: async (expectedVersion, event) => {
        assertAssistantWaitlistRemoved(tenantId, expectedVersion, event);
        await transact([
          {Delete: {TableName: this.table, Key: key('ASSISTANTWAITLIST'), ConditionExpression: '#d.#v = :v',
            ExpressionAttributeNames: {'#d': 'data', '#v': 'version'}, ExpressionAttributeValues: {':v': expectedVersion}}},
          eventPut(event),
          {Delete: {TableName: this.table, Key: {PK: 'OPERATOR#ASSISTANTWAITLIST', SK: `WAITLIST#${tenantId}`}}}
        ]);
      },
      latestAssistantCycle,
      assistantCycle: start => get<AssistantCycle>(`ASSISTANTCYCLE#${requireCycleStart(start)}`),
      saveAssistantCycle: async (record, expected, previous) => {
        assertAssistantCycle(tenantId, record, expected);
        // Advance the source in the same transaction. A writer that read it
        // before rollover must retry and account for the carried grants.
        const close = [];
        if (previous) {
          assertScope(tenantId, previous);
          const latest = await latestAssistantCycle();
          if (expected || previous.id >= record.id || latest?.id !== previous.id || latest.version !== previous.version) throw conflict();
          const closed = {...latest, version: latest.version + 1};
          close.push(...await cycleSpending(closed), put(`ASSISTANTCYCLE#${closed.id}`, closed, '#d.#v = :v', latest.version));
        }
        await transact([...close, ...await cycleSpending(record),
          put(`ASSISTANTCYCLE#${requireCycleStart(record.id)}`, record, expected ? '#d.#v = :v' : 'attribute_not_exists(PK)', expected || undefined)]);
      },
      assistantBalances: async cycle => {
        assertScope(tenantId, cycle);
        const current = await spending(cycle.cycleStart);
        return remainingCredits(current.cycle, current.spent);
      },
      assistantLedgerEntry: async (start, id) => {
        const row = await get<LedgerRow>(`ASSISTANTLEDGER#${requireCycleStart(start)}#${requireId(id)}`);
        return row && ledgerEntries(row).find(entry => entry.id === id);
      },
      commitAssistantLedger: async (entries, cycle, planVersion, legacyRefund) => {
        assertAssistantCommit(tenantId, entries, cycle);
        for (const entry of entries) requireId(entry.id);
        const plan = await get<AssistantPlan>('ASSISTANTPLAN');
        // Renewal has already carried unused top-ups forward; the old cycle cannot spend them.
        if (!plan || plan.version !== planVersion ||
            (plan.stripeSubscriptionId && plan.paidPeriodStart && cycle.cycleStart !== plan.paidPeriodStart)) throw conflict();
        const {spent, version} = await spending(cycle.cycleStart);
        // Strong reads follow the caller's cycle read; a competing debit moves
        // that cycle version and makes the transaction below conflict.
        const {updated, rows} = settleAssistantEntries(entries, cycle, plan, remainingCredits(cycle, spent));
        const carry = [];
        const latest = !plan.stripeSubscriptionId && await latestAssistantCycle();
        if (latest && latest.id > cycle.id) {
          const current = await spending(latest.id);
          const receiving = debitAssistantCarry(latest, remainingCredits(latest, current.spent), rows);
          if (receiving) carry.push(
            put(`ASSISTANTCYCLE#${latest.id}`, receiving, '#d.#v = :v', latest.version),
            spendingPut(latest.id, current.spent, current.version, receiving.version));
        }
        const retired = await Promise.all(rows.filter(row => row.reservationId).flatMap(row => [
          removeDue(`ASSISTANTRESERVATION#${row.reservationId}`), removeDue(`ASSISTANTREFUND#${row.id}-pending`, true),
        ]));
        // A bounded turn can contain 201 debits, exceeding Dynamo's 100-item transaction limit.
        // Store its independent debit records in one immutable batch and flatten on reads.
        await transact([
          {ConditionCheck: {TableName: this.table, Key: key('ASSISTANTPLAN'), ConditionExpression: '#d.#v = :v',
            ExpressionAttributeNames: {'#d': 'data', '#v': 'version'}, ExpressionAttributeValues: {':v': planVersion}}},
          put(`ASSISTANTCYCLE#${requireCycleStart(cycle.id)}`, updated, '#d.#v = :v', cycle.version),
          put(`ASSISTANTLEDGER#${requireCycleStart(cycle.cycleStart)}#${entries[0].id}`, {entries: rows}),
          spendingPut(cycle.cycleStart, addSpending(spent, cycle.cycleStart, rows), version, updated.version),
          ...carry,
          ...rows.filter(row => row.action === 'website-chat-answer' && row.actionClass === 'answer')
            .flatMap(row => [put(`ASSISTANTRESERVATION#${row.id}`, row), put(duePrefix + dueKey(row), row)]),
          ...retired.flat(),
          // Unlike memory's global ledger ids, Dynamo keys refunds by receiving cycle.
          // Fence stale imports even after a renewal moves the refund to a different ledger.
          ...(legacyRefund ? [put(`ASSISTANTREFUNDED#${entries[0].id}`, {cycleStart: cycle.cycleStart})] : []),
          // Only one cycle can consume this tenant-wide marker, even across renewals.
          ...rows.filter(row => row.reservationId).flatMap(row => [
            {Delete: {TableName: this.table, Key: key(`ASSISTANTREFUND#${row.id}-pending`), ConditionExpression: 'attribute_exists(PK)'}},
            {Delete: {TableName: this.table, Key: key(`ASSISTANTRESERVATION#${row.reservationId}`)}},
          ]),
        ]);
      },
      appendAssistantLedger: async (record, failedConfirmation) => {
        assertAssistantLedger(tenantId, record);
        // Zero-credit delivery and recovery markers leave every counter unchanged.
        const projection = record.credits ? await spending(record.cycleStart) : undefined;
        const local = projection && !(await get<AssistantPlan>('ASSISTANTPLAN'))?.stripeSubscriptionId;
        if (local && (await latestAssistantCycle())?.id !== record.cycleStart) throw conflict();
        const delivered = record.action === 'website-chat-answer-delivered';
        const id = record.id.slice(0, delivered ? -'-delivered'.length : -'-refund-pending'.length);
        await transact([
          put(`ASSISTANTLEDGER#${requireCycleStart(record.cycleStart)}#${requireId(record.id)}`, record),
          ...(projection ? [
            local ? put(`ASSISTANTCYCLE#${record.cycleStart}`, {...projection.cycle, version: projection.cycleVersion + 1},
              '#d.#v = :v', projection.cycleVersion) : cycleCheck(record.cycleStart, projection.cycleVersion),
            spendingPut(record.cycleStart, addSpending(projection.spent, record.cycleStart, [record]), projection.version, projection.cycleVersion + (local ? 1 : 0)),
          ] : []),
          // Only the failing response can compensate a lost confirmation ack.
          // The immutable refund-pending ledger key prevents a second claim.
          // Expiry scans always require the reservation to still exist.
          ...(record.action === 'website-chat-answer-refund-pending' ? [
            {ConditionCheck: {TableName: this.table, Key: key(failedConfirmation
              ? `ASSISTANTLEDGER#${record.cycleStart}#${id}-delivered` : `ASSISTANTRESERVATION#${id}`), ConditionExpression: 'attribute_exists(PK)'}},
            put(`ASSISTANTREFUND#${record.id}`, record), put(duePrefix + dueKey(record), record),
          ] : []),
          ...(delivered ? [
            {ConditionCheck: {TableName: this.table, Key: key(`ASSISTANTRESERVATION#${id}`), ConditionExpression: 'attribute_exists(PK)'}},
          ] : []),
        ]);
      },
      advanceAssistantRecovery: advanceLegacy,
      dueAssistantRecovery: async now => {
        const ready = await Promise.all([indexPointers('ASSISTANTREFUND#'), indexPointers('ASSISTANTRESERVATION#')]);
        if (!ready.every(Boolean)) return [];
        const {items} = await recoveryPage<PendingAssistantRefund>(duePrefix);
        return items.filter(item => item.data.actionClass !== 'answer' || item.SK < duePrefix + now.toISOString() + '~').map(item => item.data);
      },
      pendingAssistantReservations: id => pending('ASSISTANTRESERVATION#', id),
      confirmAssistantDelivery: async id => transact([
        ...await removeDue(`ASSISTANTRESERVATION#${requireId(id)}`),
        {Delete: {TableName: this.table, Key: key(`ASSISTANTRESERVATION#${requireId(id)}`), ConditionExpression: 'attribute_exists(PK)'}},
        {ConditionCheck: {TableName: this.table, Key: key(`ASSISTANTREFUND#${id}-refund-pending`), ConditionExpression: 'attribute_not_exists(PK)'}},
      ]),
      clearAssistantReservation: async id => transact([...await removeDue(`ASSISTANTRESERVATION#${requireId(id)}`),
        remove(`ASSISTANTRESERVATION#${id}`)]),
      importPendingAssistantRefund: async marker => {
        assertAssistantLedger(tenantId, marker);
        if (marker.action !== 'website-chat-answer-refund-pending' || !marker.id.endsWith('-refund-pending')) return false;
        const ledger = `ASSISTANTLEDGER#${requireCycleStart(marker.cycleStart)}#${requireId(marker.id)}`;
        const pointer = `ASSISTANTREFUND#${marker.id}`;
        try {
          await transact([
            {ConditionCheck: {TableName: this.table, Key: key(ledger), ConditionExpression: 'attribute_exists(PK)'}},
            {ConditionCheck: {TableName: this.table, Key: key(ledger.slice(0, -'-pending'.length)), ConditionExpression: 'attribute_not_exists(PK)'}},
            {ConditionCheck: {TableName: this.table, Key: key(`ASSISTANTREFUNDED#${marker.id.slice(0, -'-pending'.length)}`),
              ConditionExpression: 'attribute_not_exists(PK)'}},
            put(pointer, marker), put(duePrefix + dueKey(marker), marker),
          ]);
          return true;
        } catch (error) {
          if (!(error instanceof ApiError && error.code === 'CONFLICT')) throw error;
          const existing = await get<PendingAssistantRefund>(pointer);
          if (existing && !existing.legacyFunding && marker.legacyFunding && existing.cycleStart === marker.cycleStart) {
            await transact([put(pointer, marker, 'attribute_exists(PK)'),
              put(duePrefix + dueKey(marker), marker, 'attribute_exists(PK)')]);
          }
          return existing?.id === marker.id && existing.cycleStart === marker.cycleStart &&
            (await get<AssistantLedgerEntry>(ledger))?.id === marker.id;
        }
      },
      pendingAssistantRefunds: id => pending('ASSISTANTREFUND#', id),
      assistantLedger: async start => (await listRows<LedgerRow>(`ASSISTANTLEDGER#${requireCycleStart(start)}#`)).flatMap(ledgerEntries),
      ideas: () => listRows<Idea>('IDEA#'),
      idea: id => get<Idea>(`IDEA#${requireId(id)}`),
      saveIdea: async (record, expectedVersion, event) => {
        assertIdea(tenantId, record, expectedVersion, event);
        await transact([
          put(`IDEA#${requireId(record.id)}`, record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined),
          eventPut(event),
          {Put: {TableName: this.table, Item: {PK: 'OPERATOR#IDEAS', SK: `IDEA#${tenantId}#${record.id}`, data: record}}}
        ]);
      },
      mcpRegistration: id => get<McpRegistration>(`MCPCLIENT#${requireId(id)}`),
      mcpRegistrations: () => listRows<McpRegistration>('MCPCLIENT#'),
      saveMcpRegistration: async record => {
        assertScope(tenantId, record);
        await transact([put(`MCPCLIENT#${requireId(record.client_id)}`, record)]);
      },
      deleteMcpRegistration: async id => { await transact([{Delete: {TableName: this.table, Key: key(`MCPCLIENT#${requireId(id)}`)}}]); },
      consumeMcpRegistrationAttempt: async (source, bucket, limit) => {
        const SK = `MCPRATE#${requireId(source)}`;
        // One persistent row per source, replaced each window. Conditional writes
        // enforce the limit across concurrent requests and Lambda instances.
        for (let attempt = 0; attempt <= limit; attempt++) {
          const old = await get<{bucket: number; count: number}>(SK);
          const count = old?.bucket === bucket ? old.count : 0;
          if (count >= limit) return false;
          try {
            await transact([{Put: {TableName: this.table, Item: {...key(SK), data: {bucket, count: count + 1}},
              ConditionExpression: old ? '#d.#b = :b AND #d.#c = :c' : 'attribute_not_exists(PK)',
              ...(old ? {ExpressionAttributeNames: {'#d': 'data', '#b': 'bucket', '#c': 'count'}, ExpressionAttributeValues: {':b': old.bucket, ':c': old.count}} : {})}}]);
            return true;
          } catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'CONFLICT') throw error; }
        }
        return false;
      },
      consumeSiteChatAttempt: (bucket, limit) => consumeSiteAttempt(`SITECHATRATE#${bucket}`, bucket, limit),
      consumePublicReadAttempt: (sourceIp, bucket, limit) => {
        const source = createHash('sha256').update(sourceIp).digest('hex');
        return consumeSiteAttempt(`PUBLICREADRATE#${source}#${bucket}`, bucket, limit);
      },
      consumeSiteLeadAttempt: (bucket, limit) => consumeSiteAttempt(`SITELEADRATE#${bucket}`, bucket, limit),
      consumeAdfIntakeAttempt: (bucket, limit) => consumeSiteAttempt(`ADFRATE#${bucket}`, bucket, limit),
      accessRequest: email => get<AccessRequest>(`ACCESSREQUEST#${email.toLowerCase()}`),
      accessRequests: () => listRows<AccessRequest>('ACCESSREQUEST#'),
      saveAccessRequest: async (record, expectedVersion) => {
        assertScope(tenantId, record);
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || record.version !== expectedVersion + 1) throw new Error('Invalid access request version');
        await transact([put(`ACCESSREQUEST#${record.email.toLowerCase()}`, record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined)]);
      },
      mfa: userId => get<MfaRecord>(`MFA#${requireId(userId)}`),
      saveMfa: async (record, expectedVersion, event) => {
        assertMfa(tenantId, record, expectedVersion, event);
        await transact([put(`MFA#${requireId(record.id)}`, record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined), eventPut(event)]);
      },
      webhookEndpoints: () => listRows<WebhookEndpoint>('WEBHOOK#'),
      webhookEndpoint: id => get<WebhookEndpoint>(`WEBHOOK#${requireId(id)}`),
      saveWebhookEndpoint: async (record, expectedVersion, event) => {
        assertWebhookEndpoint(tenantId, record, expectedVersion, event);
        const registryKey = {PK: 'OPERATOR#WEBHOOKS', SK: `${tenantId}#${record.id}`};
        await transact([put(`WEBHOOK#${requireId(record.id)}`, record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined), eventPut(event),
          record.enabled ? {Put: {TableName: this.table, Item: {...registryKey, data: {tenantId, endpointId: record.id}}}} : {Delete: {TableName: this.table, Key: registryKey}}]);
      },
      webhookDispatchCandidates: async (endpoints, now) => {
        for (const endpoint of endpoints) assertScope(tenantId, endpoint);
        endpoints = endpoints.filter(endpoint => endpoint.enabled);
        if (!endpoints.length) return [];
        async function* candidates() {
          let cursor: Record<string, unknown> | undefined;
          // Exact remaining counts require all candidate pages.
          do {
            const result = await queryWebhookEvents(endpoints, 100, cursor);
            for (const item of result.Items ?? []) yield item.data as OutboxEvent;
            cursor = result.LastEvaluatedKey;
          } while (cursor);
        }
        return webhookCandidates(candidates(), endpoints, now, lookupWebhookDelivery);
      },
      webhookDrainEndpoint: async after => {
        const PK = 'OPERATOR#WEBHOOKS', prefix = `${tenantId}#`;
        const firstEndpoint = async (start?: string) => {
          const result = await this.client.send(new QueryCommand({TableName: this.table,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {':pk': PK, ':prefix': prefix},
            ConsistentRead: true, Limit: 1, ExclusiveStartKey: start ? {PK, SK: prefix + requireId(start)} : undefined}));
          return result.Items?.[0]?.data?.endpointId;
        };
        const id = await firstEndpoint(after) ?? (after ? await firstEndpoint() : undefined);
        if (!id) return undefined;
        const endpoint = await get<WebhookEndpoint>(`WEBHOOK#${requireId(id)}`);
        return endpoint?.enabled ? endpoint : undefined;
      },
      webhookDrainPage: async (endpoint, now, after) => {
        assertScope(tenantId, endpoint);
        if (!endpoint.enabled) return {candidates: []};
        const page = await queryWebhookEvents([endpoint], WEBHOOK_DRAIN_PAGE_SIZE, after ? key(`EVENT#${requireId(after)}`) : undefined);
        const candidates = await webhookCandidates((page.Items ?? []).map(item => item.data as OutboxEvent), [endpoint], now, lookupWebhookDelivery, false);
        return {candidates, next: (page.LastEvaluatedKey?.SK as string | undefined)?.slice('EVENT#'.length)};
      },
      webhookDeliveries: () => listRows<WebhookDelivery>('DELIVERY#'),
      claimWebhookDelivery: async (record, staleUpdatedAt) => {
        assertScope(tenantId, record); requireId(record.id);
        if (record.status !== 'pending') throw new Error('Invalid webhook claim');
        if (staleUpdatedAt !== undefined && !(Date.parse(staleUpdatedAt) < Date.parse(record.updatedAt) - 15 * 60_000)) return false;
        try {
          await this.client.send(new TransactWriteCommand({TransactItems: [{Put: {
            TableName: this.table, Item: {...key(`DELIVERY#${record.id}`), data: record},
            ConditionExpression: staleUpdatedAt === undefined ? 'attribute_not_exists(PK)' : '#d.#status = :pending AND #d.#updated = :updated',
            ...(staleUpdatedAt === undefined ? {} : {
              ExpressionAttributeNames: {'#d': 'data', '#status': 'status', '#updated': 'updatedAt'},
              ExpressionAttributeValues: {':pending': 'pending', ':updated': staleUpdatedAt}
            })
          }}]}));
          return true;
        } catch (error) {
          if (error instanceof Error && error.name === 'TransactionCanceledException' &&
            (error as Error & {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') return false;
          throw error;
        }
      },
      saveWebhookDelivery: async record => {
        assertScope(tenantId, record);
        const deliveryPut = {Put: {TableName: this.table, Item: {...key(`DELIVERY#${requireId(record.id)}`), data: record}}};
        try {
          await this.client.send(new TransactWriteCommand({TransactItems: [deliveryPut,
            {Update: {TableName: this.table, Key: key(`EVENT#${requireId(record.eventId)}`),
              ConditionExpression: 'attribute_exists(#d)',
              UpdateExpression: record.status === 'pending' ? 'REMOVE #done' : 'SET #done = :done',
              ExpressionAttributeNames: {'#d': 'data', '#done': `DONE#${requireId(record.endpointId)}`},
              ...(record.status === 'pending' ? {} : {ExpressionAttributeValues: {':done': true}})}}]}));
        } catch (error) {
          // Preserve the generic delivery upsert contract even for imported/test
          // deliveries without an event; never create a phantom EVENT# row.
          if (!(error instanceof Error && error.name === 'TransactionCanceledException' &&
            (error as Error & {CancellationReasons?: {Code?: string}[]}).CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed')) throw error;
          await transact([deliveryPut]);
        }
      },
      feedConfig: () => get<FeedConfig>('FEEDCONFIG#feed-config'),
      saveFeedConfig: async (record, expectedVersion, event) => { assertFeedConfig(tenantId, record, expectedVersion, event); await transact([put('FEEDCONFIG#feed-config', record, expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined), eventPut(event)]); },
      appendFeedRun: async (record, event) => {
        assertScope(tenantId, record);
        assertEvent(record.id, 1, event, 'feed.generated');
        const {core, destinations} = splitFeedRun(record);
        const runId = requireId(core.id);
        const items: TransactWriteCommandInput['TransactItems'] = [
          put(`FEEDRUN#${runId}`, core), eventPut(event),
          ...destinations.map(snapshot => put(`FEEDDEST#${runId}#${snapshot.destination}`, snapshot)),
        ];
        for (const {destination} of destinations) {
          const fingerprint = core.feedFingerprints?.[destination] ?? (destination === 'facebook' ? core.facebookFingerprint : undefined);
          if (!fingerprint) continue;
          const pointerKey = destination === 'facebook' ? 'FEEDPUBLISH#current' : `FEEDPUBLISH#${destination}`;
          items.push({Put: {
            TableName: this.table, Item: {...key(pointerKey), data: {tenantId, runId, createdAt: core.createdAt, fingerprint}},
            ConditionExpression: 'attribute_not_exists(PK) OR #d.#ca <= :ca',
            ExpressionAttributeNames: {'#d': 'data', '#ca': 'createdAt'}, ExpressionAttributeValues: {':ca': core.createdAt},
          }});
        }
        await transact(items);
      },
      facebookFeedPointer: () => get<{tenantId: string; runId: string; createdAt: string; fingerprint: string}>('FEEDPUBLISH#current'),
      destinationFeedPointer: (destination: string) => get<{tenantId: string; runId: string; createdAt: string; fingerprint: string}>(destination === 'facebook' ? 'FEEDPUBLISH#current' : `FEEDPUBLISH#${destination}`),
      feedRuns: async () => {
        const cores = await listRows<FeedRun>('FEEDRUN#');
        if (!cores.length) return cores;
        // Read the immutable destination items after their cores so concurrent appends cannot leave a partial run in this result.
        const byRun = new Map<string, FeedDestinationSnapshot[]>();
        for (const snapshot of await listRows<FeedDestinationSnapshot>('FEEDDEST#')) {
          const destinations = byRun.get(snapshot.runId);
          if (destinations) destinations.push(snapshot);
          else byRun.set(snapshot.runId, [snapshot]);
        }
        return cores.map(core => assembleFeedRun(core, byRun.get(core.id)));
      },
      feedRun: async id => {
        const core = await get<FeedRun>(`FEEDRUN#${requireId(id)}`);
        return core && assembleFeedRun(core, await listRows<FeedDestinationSnapshot>(`FEEDDEST#${id}#`));
      },
      migrationHistory: () => listRows<MigrationHistory>('MIGRATION-HISTORY#'),
      migrationReport: async id => await get<MigrationImport>(`MIGRATION-REPORT#${requireId(id)}`) ??
        (await this.client.send(new GetCommand({TableName: this.table, Key: key(`MIGRATION-HISTORY#${id}`), ConsistentRead: true}))).Item?.report,
      migrationVersion: async () => (await get<{version: number}>('MIGRATION#EPOCH'))?.version ?? 0,
      commitMigration: async commit => {
        const {report, event, writes, expectedVersion, guards} = commit;
        assertMigrationCommit(tenantId, commit);
        // One condition check per guarded vehicle, inside the same
        // transaction: the deal imports only if the vehicle is still at the
        // version preparation saw and still unsold (#220). Preparation caps
        // the batch so these checks fit the 100-item transaction limit.
        if (expectedVersion) await flushImport();
        const lookup = writes.flatMap(({record}) => 'kind' in record ? [] :
          [{id: record.id, vin: record.vin, stockNumber: record.stockNumber}]);
        const search = writes.flatMap(({record}) => !('kind' in record) && record.status === 'available'
          ? [searchRef(record)] : []).sort(compareStock);
        const guardChecks = guards.map(guard => ({ConditionCheck: {TableName: this.table, Key: key(`VEHICLE#${guard.vehicleId}`),
          ConditionExpression: '#d.#v = :gv AND #d.#s <> :sold',
          ExpressionAttributeNames: {'#d': 'data', '#v': 'version', '#s': 'status'},
          ExpressionAttributeValues: {':gv': guard.expectedVersion, ':sold': 'sold'}}}));
        const epochPut = (key: string, version: number) => put(key, {version: version + 1},
          version ? '#d.#v = :v' : 'attribute_not_exists(PK)', version || undefined);
        const groups = new Map<Status, StatusRef[]>();
        for (const {record} of writes) {
          if ('kind' in record || record.status === 'sold') continue;
          if (!groups.has(record.status)) groups.set(record.status, []);
          groups.get(record.status)!.push(statusRef(record));
        }
        const metadata = Object.fromEntries([...groups].map(([status, refs]) => [refsField(status), refs.sort(compareRefs)]));
        const equity = writes.flatMap(({record}) => {
          if (!('kind' in record) || record.kind === 'customer') return [];
          const row = equityRow(record);
          return row ? [put(row.SK, row.data)] : [];
        });
        // Store the report alongside history for full batches (47 vehicles or 32 leads).
        const inlineReport = migrationItemCount(writes.map(w => w.record), guards.length) > 100;
        if (inlineReport) Object.assign(metadata, {report});
        const items: Transaction = [
          ...guardChecks,
          ...equity,
          ...writes.flatMap(({record}) => !('kind' in record) && record.readyAt
            ? [{Put: {TableName: this.table, Item: {PK, SK: reconKey(record.readyAt, record.id), data: {id: record.id}}}}] : []),
          ...[...groups].map(([status, refs]) => put(groupKey(status, refs, report.id), refs)),
          put('MIGRATION#EPOCH', {version: expectedVersion + 1, ...(lookup.length ? {lookup} : {}), ...(search.length ? {search} : {})},
            expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined),
          ...(inlineReport ? [] : [put(`MIGRATION-REPORT#${report.id}`, report)]),
          put(`MIGRATION-HISTORY#${report.id}`, migrationHistoryEntry(report), 'attribute_not_exists(PK)', undefined, metadata),
          eventPut(event),
          ...writes.flatMap(({record, event}) => [
            put(`${'kind' in record ? record.kind.toUpperCase() : 'VEHICLE'}#${record.id}`, record,
              'attribute_not_exists(PK)', undefined, 'kind' in record ? undefined : record.status === 'sold' ? {importedSold: true} : {availableGroup: report.id}),
            eventPut(event)
          ])
        ];
        if (writes.some(({record}) => 'kind' in record && (record.kind === 'lead' || record.kind === 'customer'))) {
          const epoch = await get<{version: number}>('LEADLIST#EPOCH');
          items.push(epochPut('LEADLIST#EPOCH', epoch?.version ?? 0));
        }
        const projections = await this.projectionWrites(tenantId, PK, writes.flatMap(({record}) =>
          'kind' in record && (record.kind === 'customer' || record.kind === 'deal') ? [record] : []), [], items.length);
        items.splice(guardChecks.length + equity.length, 0, ...projections);
        try {
          await this.client.send(new TransactWriteCommand({TransactItems: items}));
        } catch (error) {
          const reasons = (error as {CancellationReasons?: {Code?: string}[]}).CancellationReasons;
          if (error instanceof Error && error.name === 'TransactionCanceledException' && Array.isArray(reasons)) {
            // Guard checks lead the transaction, so a conditional failure in
            // their slots names the moved vehicle exactly — no re-read that
            // could blame a vehicle for an unrelated cancellation.
            if (reasons.slice(0, guardChecks.length).some(reason => reason?.Code === 'ConditionalCheckFailed')) {
              throw new ApiError(409, 'CONFLICT', 'An open deal requires an unsold vehicle.');
            }
            if (reasons.some(reason => reason?.Code === 'ConditionalCheckFailed')) throw conflict();
          }
          throw error;
        }
      },
      appendImport: async (record, event) => { assertScope(tenantId, record); assertEvent(record.id, 1, event, 'vehicle.imported'); await transact([put(`IMPORT#${requireId(record.id)}`, record), eventPut(event)]); },
      imports: () => listRows<InventoryImport>('IMPORT#'),
      events: () => listRows<OutboxEvent>('EVENT#'),
      appendAnalytics: async record => { assertScope(tenantId, record); await transact([put(`ANALYTICS#${requireId(record.id)}`, record)]); },
      analytics: () => listRows<AnalyticsRecord>('ANALYTICS#'),
      appendUsage: async usage => { assertScope(tenantId, usage); await transact([put(`USAGE#${requireId(usage.id)}`, usage)]); },
      usageForTest: () => listRows<QuickEntryUsage>('USAGE#'),
      users: async () => {
        const [users, members] = await Promise.all([listRows<User>('USER#'), listRows<Membership>('MEMBER#')]);
        return users.filter(u => members.some(m => m.userId === u.id && m.active));
      },
      serviceBoardEpoch: async () => (await get<{version: number}>('SERVICEBOARD#EPOCH'))?.version ?? 0,
      serviceBoard: async day => {
        const selection = serviceBoardSelection(day, true);
        // Still reads every row of these kinds; only retained rows are date-bounded.
        for (const prefix of ['SERVICE-APPOINTMENT#', 'REPAIR-ORDER#', 'SIGNATURE#', 'TECHNICIAN#']) {
          let cursor: Record<string, unknown> | undefined;
          do {
            const result = await this.client.send(new QueryCommand({TableName: this.table,
              KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
              ExpressionAttributeValues: {':pk': PK, ':prefix': prefix}, ConsistentRead: true, ExclusiveStartKey: cursor}));
            selection.add((function* () { for (const item of result.Items ?? []) yield item.data as CrmEntity; })());
            cursor = result.LastEvaluatedKey;
          } while (cursor);
        }
        return selection.finish();
      },
      accountingBalances: async range => {
        const selection = accountingBalanceSelection(range);
        for (const prefix of ['GL-ACCOUNT#', 'JOURNAL-ENTRY#']) {
          let cursor: Record<string, unknown> | undefined;
          do {
            const result = await this.client.send(new QueryCommand({TableName: this.table,
              KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
              ExpressionAttributeValues: {':pk': PK, ':prefix': prefix}, ConsistentRead: true, ExclusiveStartKey: cursor}));
            selection.add((function* () {
              for (const item of result.Items ?? []) {
                const row = item.data as CrmEntity;
                assertScope(tenantId, row); yield row;
              }
            })());
            cursor = result.LastEvaluatedKey;
          } while (cursor);
        }
        return selection.finish();
      },
      inventoryReportRows: async () => {
        const rows: Vehicle[] = [];
        for await (const {data} of vehicleRows()) if (data.status !== 'sold') rows.push(data);
        return rows;
      },
      reconCompletionRows: async (since: string) => {
        if (!await this.indexReady(tenantId, PK, reconMarker)) {
          // Unbounded until ready. Completions in the window can occur anywhere in ID order.
          const rows = new Map<string, Vehicle>();
          for await (const {data} of vehicleRows()) {
            if (data.readyAt && data.readyAt >= since) rows.set(data.id, data);
          }
          return [...rows.values()].sort((a, b) =>
            reconKey(a.readyAt!, a.id) < reconKey(b.readyAt!, b.id) ? -1 : 1);
        }
        // Bounded by the window: the index SK encodes readyAt, so the read
        // starts at `since` and point-reads only in-window vehicles.
        // A completion moved to a later date mid-scan can appear on two
        // pages (old row read, new row ahead of the cursor). Dedupe by id.
        const ids: string[] = [];
        const seen = new Set<string>();
        let cursor: Record<string, unknown> | undefined;
        do {
          const result = await this.client.send(new QueryCommand({TableName: this.table,
            KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
            ExpressionAttributeValues: {':pk': PK, ':from': reconPrefix + since, ':to': reconUpper},
            Limit: 100, ConsistentRead: true, ExclusiveStartKey: cursor}));
          for (const item of result.Items ?? []) {
            const id = requireId((item.data as {id: string}).id);
            if (!seen.has(id)) { seen.add(id); ids.push(id); }
          }
          cursor = result.LastEvaluatedKey;
        } while (cursor);
        const rows: Vehicle[] = [];
        for (let start = 0; start < ids.length; start += 32) {
          const batch = await Promise.all(ids.slice(start, start + 32).map(id => get<Vehicle>(`VEHICLE#${id}`)));
          for (const row of batch) {
            if (!row) continue;
            assertScope(tenantId, row);
            if (row.readyAt && row.readyAt >= since) rows.push(row);
          }
        }
        return rows;
      },
      forecastRows: async window => {
        const selection = forecastSelection(window);
        // Page through tenant prefixes; discard excluded rows before fetching the next page.
        for (const prefix of ['VEHICLE#', 'DEAL#', 'SERVICE-APPOINTMENT#', 'PART#', 'PARTS-SALE#', 'REPAIR-ORDER#']) {
          let cursor: Record<string, unknown> | undefined;
          do {
            const result = await this.client.send(new QueryCommand({TableName: this.table,
              KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
              ExpressionAttributeValues: {':pk': PK, ':prefix': prefix}, ConsistentRead: true, ExclusiveStartKey: cursor}));
            const records = (function* () {
              for (const item of result.Items ?? []) {
                const row = item.data as Vehicle | CrmEntity;
                assertScope(tenantId, row);
                yield row;
              }
            })();
            if (prefix === 'VEHICLE#') selection.addVehicles(records as Iterable<Vehicle>);
            else selection.add(records as Iterable<CrmEntity>);
            cursor = result.LastEvaluatedKey;
          } while (cursor);
        }
        return selection.finish();
      },
      salesReportRows: async range => {
        const selection = salesReportSelection(range);
        let cursor: Record<string, unknown> | undefined;
        // Read every deal page, but retain only in-range sold deals and their references.
        do {
          const result = await this.client.send(new QueryCommand({TableName: this.table,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {':pk': PK, ':prefix': 'DEAL#'}, ConsistentRead: true, ExclusiveStartKey: cursor}));
          selection.add((function* () { for (const item of result.Items ?? []) yield item.data as CrmEntity; })());
          cursor = result.LastEvaluatedKey;
        } while (cursor);
        const vehicles: Vehicle[] = [], customers: Customer[] = [];
        for (const id of selection.vehicleIds) {
          const row = await get<Vehicle>(`VEHICLE#${requireId(id)}`);
          if (row) vehicles.push(row);
        }
        for (const id of selection.customerIds) {
          const row = await get<Customer>(`CUSTOMER#${requireId(id)}`);
          if (row) customers.push(row);
        }
        return {deals: selection.deals, vehicles, customers};
      },
      commandSearch: async search => {
        const client = this.client, table = this.table;
        // Each pass examines at most COMMAND_SEARCH_MAX_EXAMINED_PER_PASS rows;
        // the deals pass performs at most COMMAND_SEARCH_MAX_JOIN_GETS point Gets.
        // Iterators stop requesting pages once the selection stops pulling.
        async function* rows(kind: 'customer' | 'lead' | 'deal') {
          let cursor: Record<string, unknown> | undefined;
          do {
            const result = await client.send(new QueryCommand({TableName: table,
              KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
              ExpressionAttributeValues: {':pk': PK, ':prefix': `${kind.toUpperCase()}#`},
              ConsistentRead: true, ExclusiveStartKey: cursor}));
            for (const item of result.Items ?? []) {
              const row = item.data as CrmEntity;
              assertScope(tenantId, row);
              yield row;
            }
            cursor = result.LastEvaluatedKey;
          } while (cursor);
        }
        const scopedGet = async <T extends {tenantId: string}>(key: string) => {
          const row = await get<T>(key);
          if (row) assertScope(tenantId, row);
          return row;
        };
        return commandSearchSelection(search, rows,
          id => scopedGet<Customer>(`CUSTOMER#${requireId(id)}`),
          id => scopedGet<Vehicle>(`VEHICLE#${requireId(id)}`),
          (kind, id) => scopedGet<Lead | import('@freedms/shared').Deal>(`${kind.toUpperCase()}#${requireId(id)}`));
      },
      leadSummary: async () => {
        const summary = countLeads([]);
        let cursor: Record<string, unknown> | undefined;
        do {
          const result = await this.client.send(new QueryCommand({TableName: this.table,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {':pk': PK, ':prefix': 'LEAD#'}, ConsistentRead: true, ExclusiveStartKey: cursor}));
          countLeads((function* () { for (const item of result.Items ?? []) yield item.data as Lead; })(), summary);
          cursor = result.LastEvaluatedKey;
        } while (cursor);
        return summary;
      },
      leadListPage: async query => {
        const epoch = (await get<{version: number}>('LEADLIST#EPOCH'))?.version ?? 0;
        // false distinguishes an omitted assignee filter from null (unassigned).
        const key = JSON.stringify([tenantId, epoch, query.search, query.stage, query.assignee === undefined ? false : query.assignee, query.limit, query.offset]);
        const cached = this.leadPageCache.get(key);
        if (cached) return structuredClone(cached);
        // On a miss, still read every LEAD#/CUSTOMER# query page.
        const [leads, customers] = await Promise.all([listRows<Lead>('LEAD#'), listRows<Customer>('CUSTOMER#')]);
        const page = structuredClone(leadPage(leads, new Map(customers.map(c => [c.id, c])), query));
        this.leadPageCache.set(key, page);
        if (this.leadPageCache.size > 4) this.leadPageCache.delete(this.leadPageCache.keys().next().value!);
        return structuredClone(page);
      },
      equityMining: async query => {
        const ready = await this.indexReady(tenantId, PK, equityMarker);
        // A call that finished the pointer index already spent its foreground budget.
        const projected = ready === true && await this.indexReady(tenantId, PK, projectionMarker);
        const projections = this.projectionRows(PK);
        const rows = this.indexRows.bind(this);
        async function* summaries() {
          for await (const row of projections) {
            assertScope(tenantId, row.customer);
            yield row;
          }
        }
        // A deleted customer's remaining detail rows are unreachable. Only
        // a matching live summary opens a paginated sale query.
        async function* saleIds(customerId: string) {
          for await (const {data} of rows<ProjectedSale>(PK, salePrefix(customerId), ['dealId'])) yield data.dealId;
        }
        // Without full projections, exact totals require an unbounded customer and sale pass.
        async function* customers() {
          for await (const {data} of rows<EquityCustomer>(PK, 'CUSTOMER#', ['id', 'tenantId', 'name', 'consent'])) {
            assertScope(tenantId, data);
            yield data;
          }
        }
        async function* sold(): AsyncGenerator<[string, SoldCandidate]> {
          if (!ready) {
            // Unbounded until ready. Any deal may contribute a sale.
            for await (const {data} of rows<EquityDeal>(PK, 'DEAL#', dealFields)) {
              assertScope(tenantId, data);
              if (data.status === 'sold') yield [data.id, soldCandidate(data)];
            }
            return;
          }
          for await (const {SK, data} of rows<SoldCandidate>(PK, soldPrefix)) yield [SK.slice(soldPrefix.length), data];
        }
        const scopedGet = async <T extends {tenantId: string}>(prefix: string, id: string) => {
          const row = await get<T>(`${prefix}#${requireId(id)}`);
          if (row) assertScope(tenantId, row);
          return row;
        };
        async function* details<K extends EquityPointerKind>(kind: K, ids: Iterable<string>) {
          type Detail = Extract<CrmEntity, {kind: EquityPointerKind}> & {kind: K};
          const requested = new Set(ids);
          // Missing pointers force an unbounded kind scan to find every matching activity.
          if (!ready || requested.size > equityPointerThreshold) {
            if (!requested.size) return;
            for await (const {data} of rows<Detail>(PK, kind.toUpperCase() + '#')) {
              assertScope(tenantId, data);
              if (requested.has(data.customerId)) yield data;
            }
            return;
          }
          for (const customerId of requested) {
            for await (const {data} of rows<{id: string}>(PK, pointerPrefix(kind, customerId))) {
              const record = await scopedGet<Detail>(kind.toUpperCase(), data.id);
              if (record?.customerId === customerId) yield record;
            }
          }
        }
        return equityMining(query, {
          ...(projected ? {summaries: summaries(), saleIds} : {customers: customers(), soldCandidates: sold()}),
          leads: ids => details('lead', ids),
          repairOrders: ids => details('repair-order', ids),
          appointments: ids => details('service-appointment', ids),
          deal: id => scopedGet<Deal>('DEAL', id),
          vehicle: id => scopedGet<Vehicle>('VEHICLE', id),
        });
      },
      crmList: kind => listRows(`${kind.toUpperCase()}#`) as never,
      crmGet: (kind, id) => get<CrmEntity>(`${kind.toUpperCase()}#${requireId(id)}`) as never,
      crmDelete: async (kind, id, version, event) => {
        assertEvent(requireId(id), version + 1, event, `${kind}.deleted`);
        const SK = kind.toUpperCase() + '#' + id;
        const old = await get<Customer | Deal>(SK);
        if (!old || old.version !== version) throw conflict();
        assertScope(tenantId, old);
        const items: Transaction = [{Delete: {TableName: this.table, Key: key(SK),
          ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'},
          ExpressionAttributeValues: {':v': version}}}, eventPut(event)];
        if (old.kind === 'customer') {
          const epoch = await get<{version: number}>('LEADLIST#EPOCH');
          items.push(remove(projectionKey(id)), put('LEADLIST#EPOCH', {version: (epoch?.version ?? 0) + 1},
            epoch ? '#d.#v = :v' : 'attribute_not_exists(PK)', epoch?.version));
        } else if (old.status === 'sold') {
          items.push(remove(soldPrefix + id), ...await this.projectionWrites(tenantId, PK, [], [old], items.length + 1));
        }
        await transact(items);
      },
      crmWrite: async (writes, vehicles = []) => {
        assertVehicleWrites(tenantId, vehicles, writes);
        assertCrmWrites(tenantId, writes);
        const reservations: Transaction = [];
        const previousDeals: EquityDeal[] = [];
        for (const {record, expectedVersion} of writes) {
          if (record.kind !== 'deal' && record.kind !== 'lead' && record.kind !== 'repair-order' && record.kind !== 'service-appointment') continue;
          const old = expectedVersion ? await get<IndexedRecord>(`${record.kind.toUpperCase()}#${requireId(record.id)}`) : undefined;
          if (old?.kind === 'deal') previousDeals.push(old);
          const row = equityRow(record);
          if (row) reservations.push(expectedVersion ? {Put: {TableName: this.table, Item: {PK, ...row}}} : put(row.SK, row.data));
          const previous = old && equityRow(old);
          if (previous && previous.SK !== row?.SK) reservations.push(remove(previous.SK));
        }
        const projectionOffset = reservations.length;
        // Reserve part numbers in the same transaction, including concurrent creates/renames.
        for (const {record, expectedVersion} of writes) if (record.kind === 'part') {
          const old = expectedVersion ? await get<Extract<CrmEntity, {kind: 'part'}>>(`PART#${record.id}`) : undefined;
          if (!old || old.partNumber !== record.partNumber) {
            reservations.push(put(`PART-NUMBER#${record.partNumber}`, {id:record.id}));
            if (old) reservations.push({Delete:{TableName:this.table,Key:key(`PART-NUMBER#${old.partNumber}`),ConditionExpression:'#d.#id = :id',ExpressionAttributeNames:{'#d':'data','#id':'id'},ExpressionAttributeValues:{':id':record.id}}});
          }
        }
        if (writes.some(({record}) => record.kind === 'lead' || record.kind === 'customer')) {
          const epoch = await get<{version: number}>('LEADLIST#EPOCH');
          reservations.push(put('LEADLIST#EPOCH', {version: (epoch?.version ?? 0) + 1},
            epoch ? '#d.#v = :v' : 'attribute_not_exists(PK)', epoch?.version));
        }
        if (writes.some(({record}) => serviceBoardKinds.has(record.kind))) {
          const epoch = await get<{version: number}>('SERVICEBOARD#EPOCH');
          reservations.push(put('SERVICEBOARD#EPOCH', {version: (epoch?.version ?? 0) + 1},
            epoch ? '#d.#v = :v' : 'attribute_not_exists(PK)', epoch?.version));
        }
        for (const {record, expectedVersion} of vehicles) reservations.push(...await indexChange(record.id, expectedVersion, record));
        // #267: maintain the SLUG# pointer rows in the same transaction as
        // the website-settings write — the pointer is the only authority
        // slug resolution reads, and its conditional put is the claim race
        // guard (a collision cancels the whole save as a 409).
        const slugItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
        for (const {record, expectedVersion} of writes) if (record.kind === 'website-settings') {
          const old = expectedVersion ? await get<WebsiteSettings>('WEBSITE-SETTINGS#website') : undefined;
          const pointer = (slug: string | null | undefined, currentSlug: string | null, alias: boolean, expiresAt?: string | null) =>
            slug ? [[slug, {tenantId, currentSlug, alias, ...(expiresAt ? {expiresAt} : {})}]] as const : [];
          // An alias already expired at this save is dead: it is neither
          // re-put nor deleted here. Re-putting it would collide with —
          // and lock this save out behind — the tenant who claimed the
          // released name; the stale row is harmless because resolution
          // treats it as expired and a later claim may overwrite it.
          const liveAlias = record.previousSlugExpiresAt && record.previousSlugExpiresAt > record.updatedAt ? record.previousSlug : null;
          const desired = new Map([...pointer(record.slug, record.slug ?? null, false),
            ...pointer(liveAlias, record.slug ?? null, true, record.previousSlugExpiresAt)]);
          const previous = new Map([...pointer(old?.slug, old?.slug ?? null, false),
            ...pointer(old?.previousSlug, old?.slug ?? null, true, old?.previousSlugExpiresAt)]);
          for (const [slug] of previous) {
            if (desired.has(slug)) continue;
            // Delete only a pointer this tenant still owns; if the name
            // was released and claimed by another store, leave their row
            // alone (a failing delete condition would cancel this save).
            const existing = await this.client.send(new GetCommand({TableName: this.table,
              Key: {PK: `SLUG#${slug}`, SK: 'TENANT'}, ConsistentRead: true}));
            if (existing.Item?.data?.tenantId !== tenantId) continue;
            slugItems.push({Delete: {TableName: this.table,
              Key: {PK: `SLUG#${slug}`, SK: 'TENANT'}, ConditionExpression: '#d.#t = :tenant',
              ExpressionAttributeNames: {'#d': 'data', '#t': 'tenantId'}, ExpressionAttributeValues: {':tenant': tenantId}}});
          }
          for (const [slug, data] of desired) slugItems.push({Put: {TableName: this.table,
            Item: {PK: `SLUG#${slug}`, SK: 'TENANT', data},
            // An expired alias pointer no longer owns its name (#267 D-S3);
            // expiry is inclusive, matching resolution.
            ConditionExpression: 'attribute_not_exists(PK) OR #d.#t = :tenant OR #d.#e <= :now',
            ExpressionAttributeNames: {'#d': 'data', '#t': 'tenantId', '#e': 'expiresAt'},
            ExpressionAttributeValues: {':tenant': tenantId, ':now': record.updatedAt}}});
        }
        const items: Transaction = [...slugItems, ...reservations, ...vehicles.flatMap(({record, expectedVersion, event}) => [put(`VEHICLE#${requireId(record.id)}`, record, '#d.#v = :v', expectedVersion), eventPut(event)]), ...writes.flatMap(({record, expectedVersion, event}) => [
          put(`${record.kind.toUpperCase()}#${requireId(record.id)}`, record,
            expectedVersion ? '#d.#v = :v' : 'attribute_not_exists(PK)', expectedVersion || undefined), eventPut(event)])];
        const projections = await this.projectionWrites(tenantId, PK, writes.flatMap(({record}) =>
          record.kind === 'customer' || record.kind === 'deal' ? [record] : []), previousDeals, items.length);
        items.splice(slugItems.length + projectionOffset, 0, ...projections);
        if (items.length > 100) throw new Error('Invalid CRM transaction');
        await transact(items);
      },
      membership: id => get<Membership>(`MEMBER#${requireId(id)}`),
      tenant: () => get<Tenant>('PROFILE'),
      get: id => get<Vehicle>(`VEHICLE#${requireId(id)}`),
      uniqueVehicleId: async (field, value) => {
        const prefix = lookupPrefix(field, value);
        // ADF fields may exceed Dynamo's sort key limit. Such a key cannot exist.
        if (Buffer.byteLength(prefix) >= 1024) return null;
        const ids = new Set<string>();
        if (!await this.indexReady(tenantId, PK, lookupMarker)) {
          // Unbounded until ready. Only a second match can rule out uniqueness early.
          for await (const {data} of vehicleRows()) {
            if (data[field] === value) ids.add(data.id);
            if (ids.size > 1) return null;
          }
        } else {
          // Read the epoch first so a concurrent transfer cannot hide a match.
          const epoch = await get<MigrationEpoch>('MIGRATION#EPOCH');
          for (const v of epoch?.lookup ?? []) if (v[field] === value) ids.add(v.id);
          for await (const {data} of this.indexRows<{id: string}>(PK, prefix)) {
            ids.add(data.id);
            if (ids.size > 1) return null;
          }
        }
        return ids.size === 1 ? [...ids][0] : null;
      },
      list,
      listStatuses,
      searchAvailable: async (text, limit) => {
        const match = publicSearch(text);
        const count = publicSearchLimit(limit);
        if (count <= 0) return [];
        const best: PublicSearchRef[] = [];
        const merge = (refs: PublicSearchRef[]) => {
          for (const ref of refs) {
            if (best.length === count && compareStock(ref, best[count - 1]) >= 0) break;
            if (!match(ref) || best.some(v => v.id === ref.id)) continue;
            best.push(ref);
            best.sort(compareStock);
            if (best.length > count) best.pop();
          }
        };
        if (!await this.indexReady(tenantId, PK, searchMarker)) {
          // Until readiness, only the indexed prefix is safe to skip. Legacy
          // status refs have neither stock nor text, so exact results still
          // require examining the entire unindexed tail, unbounded by design.
          const progress = await this.client.send(new GetCommand({TableName: this.table,
            Key: key('!BACKFILL#' + searchMarker), ConsistentRead: true}));
          const cursor = progress.Item?.cursor;
          if (cursor !== 'done') {
            const start = cursor ? (JSON.parse(cursor) as IndexCursor).key : undefined;
            for await (const {data} of vehicleRows(start)) if (data.status === 'available') merge([data]);
          }
        }
        // Read the epoch first so a concurrent flush cannot hide an import.
        // Backfill may also have already copied some of its members.
        merge((await get<MigrationEpoch>('MIGRATION#EPOCH'))?.search ?? []);
        for await (const {data} of this.indexRows<SearchBucket>(PK, searchPrefix)) merge(data.refs);
        const rows = await Promise.all(best.map(ref => get<Vehicle>('VEHICLE#' + requireId(ref.id))));
        return rows.filter((v): v is Vehicle => v?.tenantId === tenantId && v.status === 'available' && match(v)).sort(compareStock);
      },
      featuredAvailable: async () => {
        if (await this.indexReady(tenantId, PK, statusMarker)) return indexed('available', 3);
        // Unbounded until ready. The newest vehicles may be anywhere in ID order.
        return (await history({status: 'available'})).sort(compareRefs).slice(0, 3);
      },
      listPage: async query => vehiclePage(await list(query), query),
      create: async (v, event) => {
        assertScope(tenantId, v); assertEvent(v.id, v.version, event, 'vehicle.created');
        await transact([put(`VEHICLE#${requireId(v.id)}`, v), eventPut(event), ...lookupPuts(this.table, PK, v), ...(v.status !== 'sold' ? [refPut(v)] : []),
          ...(v.status === 'available' ? await searchChange(v.id, v) : []),
          ...(v.readyAt ? [{Put: {TableName: this.table, Item: {...key(reconKey(v.readyAt, v.id)), data: {id: requireId(v.id)}}}}] : [])]);
      },
      update: async (v, version, event) => {
        assertScope(tenantId, v); assertEvent(v.id, version + 1, event, 'vehicle.updated');
        if (v.version !== version + 1) throw conflict();
        await transact([put(`VEHICLE#${requireId(v.id)}`, v, '#d.#v = :v', version), eventPut(event), ...await indexChange(v.id, version, v)]);
      },
      delete: async (id, version, event) => {
        assertEvent(id, version + 1, event, 'vehicle.deleted');
        await transact([{Delete: {TableName: this.table, Key: key(`VEHICLE#${requireId(id)}`),
          ConditionExpression: '#d.#v = :v', ExpressionAttributeNames: {'#d': 'data', '#v': 'version'}, ExpressionAttributeValues: {':v': version}}}, eventPut(event), ...await indexChange(id, version)]);
      },
      provision: async (tenant, user, membership, event, acceptance) => {
        if (acceptance) {
          if (acceptance.record.kind !== 'terms-acceptance') throw new Error('Invalid provisioning acceptance');
          assertCrmWrites(tenantId, [acceptance]);
        }
        assertScope(tenantId, membership); assertEvent(tenantId, 1, event, 'tenant.created');
        if (tenant.id !== tenantId || membership.userId !== user.id) throw new Error('Invalid provisioning scope');
        await transact([...(this.subjectBindings ? [subjectPut(user.id)] : []), put('PROFILE', tenant), put(statusMarker, true), put(lookupMarker, true), put(searchMarker, true), put(equityMarker, true), put(projectionMarker, true), put(reconMarker, true), put(`USER#${requireId(user.id)}`, user), put(`MEMBER#${user.id}`, membership), eventPut(event), ...(acceptance ? [put(`${acceptance.record.kind.toUpperCase()}#${acceptance.record.id}`, acceptance.record), eventPut(acceptance.event)] : [])]);
      }
    };
    return repository;
  }
}
