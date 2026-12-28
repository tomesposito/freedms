export const migrationEntities = ['inventory', 'customers', 'leads', 'deals'] as const;
export type MigrationEntity = typeof migrationEntities[number];
export const migrationLabels: Record<MigrationEntity, string> = {
  inventory: 'Inventory', customers: 'Customers', leads: 'Leads', deals: 'Open deals'
};
export const migrationBatchLimit = 47;
// Per-file row counts a dealer can rely on when splitting an export. The CSV
// parser accepts up to migrationBatchLimit rows for any entity, but approval
// writes a single 100-item transaction and the API's migrationItemCount
// charges extra items per record — a projection per customer, a pointer per
// lead, a vehicle guard per open deal — which caps customers, leads and open
// deals at 32. Deals already marked sold charge more again, so a sold-deal
// file can fit fewer; the preview rejects an oversized file by name. The
// help article and the in-app guidance both quote these numbers, and the
// API migration tests pin them against migrationItemCount.
export const migrationEntityRowLimits: Record<MigrationEntity, number> = {
  inventory: migrationBatchLimit, customers: 32, leads: 32, deals: 32
};

export interface MigrationColumn {
  header: string;
  field: string | null;
  issue?: 'Unmapped' | 'Ambiguous';
}

export interface MigrationRow {
  rowNumber: number;
  status: 'ready' | 'skipped';
  reasons: string[];
  changes: {field: string; before: string; after: string; reason: string}[];
  values: Record<string, string | number>;
  recordId?: string;
}

export interface MigrationTotals { count: number; amountCents?: number }

export interface MigrationPreview {
  entity: MigrationEntity;
  fields: string[];
  columns: MigrationColumn[];
  rows: MigrationRow[];
  expected: MigrationTotals;
  actual: MigrationTotals;
  approval: string;
}

export interface MigrationImport extends Omit<MigrationPreview, 'approval' | 'fields'> {
  id: string;
  tenantId: string;
  actorId: string;
  createdAt: string;
}

export interface MigrationHistory extends Omit<MigrationImport, 'columns' | 'rows'> {
  totalRows: number;
}
