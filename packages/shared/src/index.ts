export * from './photo-prep.js';
import type { ReconStep, ReconTemplate } from './recon.js';
export * from './recon.js';
export * from './mcp-grants.js';
export * from './ideas.js';
import type { TermsAcceptance } from './legal.js';
export * from './legal.js';
import type { SignatureRecord } from './signatures.js';
export * from './signatures.js';
import type { PartsReservation, Part, PartsSale, PartsPurchaseOrder, PartsReturn, PricingMatrix } from './parts.js';
export * from './parts.js';
import type { Technician, LaborRate, ServiceAppointment, RepairOrder } from './service.js';
export * from './service.js';
import type { ComplianceRecord, ComplianceCheck, PrivacyRequest } from './compliance.js';
export * from './compliance.js';
import type { SavedReport } from './reports.js';
import type { DealShare, ShareResponse } from './retail.js';
export * from './retail.js';
import type { AccountingLock, BankReconciliation } from './treasury.js';
export * from './treasury.js';
import type { CreditApplication, PayoffQuote } from './credit.js';
export * from './credit.js';
import type { GlAccount, JournalEntry } from './accounting.js';
export * from './accounting.js';
export * from './mfa.js';
import type { DealDocument, DocumentRetention } from './jacket.js';
export * from './jacket.js';
import type { Deal, WorkspaceSettings } from './desking.js';
export * from './desking.js';
export type Role = 'admin' | 'staff';
export interface Tenant { id: string; name: string; createdAt: string; inviteAcceptedAt?: string; address?: string; phone?: string; dealerType?: 'independent' | 'franchise' | 'other'; hearAbout?: string; hearAboutPrompt?: string }
export interface User { id: string; name: string; email?: string }
export interface Membership { tenantId: string; userId: string; role: Role; active: boolean; version?: number }
export interface SessionUser { id: string; name: string; email: string | null }
export interface Session { offlineCaptureEnabled?: boolean; canManagePilotRequests?: boolean; principal: Principal; tenant: Tenant | undefined; mfaEnabled: boolean; user: SessionUser | null }
export interface Principal { tenantId: string; userId: string; role: Role }
export const vehicleStatuses = ['available', 'reserved', 'sold', 'in recon'] as const;
export type VehicleStatus = typeof vehicleStatuses[number];
export interface ReconItem { description: string; amount: number; stepId?: string }
/** All money is integer USD cents. Dates stocked are UTC calendar dates. */
export type VehiclePhotoType = 'image/jpeg' | 'image/png' | 'image/webp';
export type VehiclePhoto =
  | {source: 'url'; url: string}
  | {source: 'upload'; id: string; name: string; type: VehiclePhotoType; size: number; createdAt: string; derivedFrom?: string};
export const MAX_VEHICLE_PHOTOS = 20;
export const MAX_VEHICLE_PHOTO_BYTES = 10 * 1024 * 1024;
export const VEHICLE_PHOTO_PART_BYTES = 3 * 1024 * 1024;
export function effectiveVehiclePhotos(vehicle: Pick<VehicleInput, 'photos' | 'photoUrls'>): VehiclePhoto[] {
  return vehicle.photos ?? (vehicle.photoUrls ?? []).map(url => ({source: 'url', url}));
}
export type VehiclePhotoSize = 'display' | 'thumb' | 'hero' | 'feed';
export function vehiclePhotoUrl(photo: VehiclePhoto, tenantId: string, base = '', size: VehiclePhotoSize = 'display'): string {
  if (photo.source === 'url') return photo.url;
  const suffix = size === 'thumb' || (size !== 'display' && photo.derivedFrom) ? `-${size}` : '';
  return `${base}/public/${encodeURIComponent(tenantId)}/photos/${encodeURIComponent(photo.id + suffix)}`;
}
/** Authenticated staff variant of vehiclePhotoUrl (#213): the API serves
 * uploaded photos to the owning tenant's staff for vehicles in any status,
 * while the public route above stays gated on public visibility. */
export function staffVehiclePhotoUrl(photo: VehiclePhoto, vehicleId: string, base = '', size: VehiclePhotoSize = 'display'): string {
  if (photo.source === 'url') return photo.url;
  const suffix = size === 'thumb' || (size !== 'display' && photo.derivedFrom) ? `-${size}` : '';
  return `${base}/vehicles/${encodeURIComponent(vehicleId)}/photo-files/${encodeURIComponent(photo.id + suffix)}`;
}
export interface VehicleInput {
  photos?: VehiclePhoto[];
  photoUrls?: string[];
  listingDescription?: string;
  stockNumber: string; vin: string; year: number; make: string; model: string; trim: string;
  mileage: number | null;
  status: VehicleStatus; listPrice: number; cost: number; reconCosts: ReconItem[];
  dateStocked: string; location: string; notes: string;
}
export interface Vehicle extends VehicleInput {
  id: string; tenantId: string; version: number; createdAt: string; updatedAt: string;
  /** Recon pipeline (#230): server-managed, never accepted from vehicle
   * writes. Absent on vehicles that have never entered recon. */
  reconSteps?: ReconStep[];
  /** Steps from finished recon runs (#244): kept on the record so cost
   * lines linked to a prior run's steps stay valid and labelled after a
   * fresh run starts. Server-managed, like reconSteps. */
  reconHistorySteps?: ReconStep[];
  noteCaptures?: string[];
  /** Offline photo capture (#273): hashed capture keys of uploadIds that
   * already landed a photo on this vehicle, so a replayed finalize returns
   * the vehicle instead of adding a duplicate. Server-managed, internal —
   * never projected to public surfaces. */
  photoCaptures?: string[];
  reconStartedAt?: string | null;
  readyAt?: string | null;
}
export interface VehicleView extends Vehicle { agingDays: number; reconTotal: number; photoCount: number; photoUrls: string[] }
export interface OutboxEvent {
  actorType?: 'agent';
  id: string; tenantId: string; actorId: string; aggregateId: string; aggregateVersion: number;
  type: 'description-batch.created' | 'description-batch.updated' | 'description-batch-index.created' | 'description-batch-index.updated' | 'website-settings.created' | 'website-settings.updated' | 'site-copy-slot.created' | 'site-copy-slot.updated' | 'copy-draft.created' | 'copy-draft.updated' | 'assistant-billing.updated' | 'assistant-plan.updated' | 'assistant-waitlist.updated' | 'assistant-waitlist.removed' | 'mcp-grant.authorized' | 'mcp-grant.recorded' | 'mcp-grant.revoked' | 'idea.submitted' | 'idea.status_changed' | 'terms-acceptance.created' | 'parts-reservation.created' | 'parts-reservation.updated' | 'privacy-request.created' | 'privacy-request.updated' | 'signature.created' | 'parts-po.created' | 'parts-po.updated' | 'parts-return.created' | 'pricing-matrix.created' | 'pricing-matrix.updated' | 'technician.created' | 'technician.updated' | 'labor-rate.created' | 'labor-rate.updated' | 'invite.created' | 'invite.updated' | 'invite.accepted' | 'part.created' | 'part.updated' | 'parts-sale.created' | 'service-appointment.created' | 'service-appointment.updated' | 'repair-order.created' | 'repair-order.updated' | 'compliance.created' | 'compliance.updated' | 'compliance-check.created' | 'saved-report.created' | 'saved-report.updated' | 'deal-share.created' | 'deal-share.updated' | 'share-response.created' | 'user.added' | 'user.role_changed' | 'user.deactivated' | 'user.reactivated' | 'accounting-lock.created' | 'accounting-lock.updated' | 'bank-reconciliation.created' | 'bank-reconciliation.updated' | 'credit-application.created' | 'credit-application.updated' | 'payoff-quote.created' | 'gl-account.created' | 'gl-account.updated' | 'journal-entry.created' | 'fi-product.created' | 'fi-product.updated' | 'retention.created' | 'retention.updated' | 'document.disposed' | 'mfa.setup' | 'mfa.enabled' | 'mfa.disabled' | 'mfa.reset' | 'mfa.recovery_regenerated' | 'mfa.verified' | 'webhook.created' | 'webhook.updated' | 'feed.configured' | 'feed.generated' | 'migration.imported' | 'vehicle.imported' | 'document.created' | 'document.updated' | 'deal.created' | 'deal.updated' | 'deal.deleted' | 'customer.deleted' | 'settings.created' | 'settings.updated' | 'recon-template.created' | 'recon-template.updated' | 'vehicle.created' | 'vehicle.updated' | 'vehicle.deleted' | 'tenant.created' | 'customer.created' | 'customer.updated' | 'lead.created' | 'lead.updated' | 'intake.created' | 'intake.updated';
  causeId?: string;
  action?: string;
  disposal?: {documentId: string; name: string; type: DealDocument['type']; dealId: string; disposedBy: string; disposedAt: string};
  occurredAt: string; deliveryStatus: 'pending';
}
export interface DecodedVin { vin: string; year: number | null; make: string; model: string; trim: string; warnings: string[] }
export type ApiEnvelope<T> = { data: T; total?: number; limit?: number; offset?: number } | { error: { code: string; message: string } };
export interface AuthClaims { email?: string; email_verified?: boolean | string; sub: string; 'custom:tenant_id': string; iss: string; aud: string; exp: number; token_use: 'id' }

export const leadSources = ['walk-in', 'phone', 'website', 'marketplace', 'referral', 'other'] as const;
export const leadStages = ['new', 'contacted', 'appointment', 'in-store', 'working-deal', 'sold', 'lost'] as const;
export const communicationTypes = ['call', 'text', 'email', 'visit'] as const;
export type LeadStage = typeof leadStages[number];
export interface Consent { status: 'unknown' | 'granted' | 'revoked'; timestamp: string | null; source: string }
export interface CustomerInput { name: string; phone: string; email: string; address: string; consent: Consent; notes: string }
export interface CrmRecord { id: string; tenantId: string; version: number; createdAt: string; updatedAt: string }
export interface Customer extends CrmRecord, CustomerInput { kind: 'customer' }
export interface FollowUp { id: string; type: typeof communicationTypes[number]; dueAt: string; done: boolean; origin?: 'manual' | 'ownership-cycle'; cycleKey?: string; dismissed?: boolean }
export interface Activity { captureId?: string; id: string; kind: 'stage' | 'communication' | 'follow-up' | 'assignment'; actorId: string; timestamp: string; summary: string; type?: typeof communicationTypes[number] | 'note'; direction?: 'inbound' | 'outbound' }
export interface Lead extends CrmRecord {
  kind: 'lead'; customerId: string; vehicleId: string | null; vehicleDescription: string;
  source: typeof leadSources[number]; sourceDetail: string; stage: LeadStage; assigneeId: string | null;
  activities: Activity[]; followUps: FollowUp[];
  captureId?: string; captureDuplicateCustomerIds?: string[];
}
export interface IntakeCredential extends CrmRecord { kind: 'intake'; hash: string; expiresAt?: string }
export * from './fi.js';
import type { FiProduct } from './fi.js';
export interface Invite extends CrmRecord { kind: 'invite'; name: string; email: string; role: Role; tokenHash: string; expiresAt: string; status: 'pending' | 'revoked' | 'accepted'; closedTokenHash?: string; acceptedAt?: string; acceptedUserId?: string; acceptedName?: string }
export interface WebsiteSettings extends CrmRecord { kind: 'website-settings'; storeName: string; logoUrl: string; phone: string; address: string; hours: string; about: string; primaryColor: string; storePhotoUrl: string; chatEnabled: boolean; slug?: string | null; previousSlug?: string | null; previousSlugExpiresAt?: string | null }
/** Website copy layer (#239, design D-W1..D-W7): the closed fact set a
 * draft may claim, assembled on the server from store facts and live
 * inventory only — never vehicle notes, cost, deals, or customer data. */
export interface SiteCopyFacts { storeName: string; city: string; state: string; address: string; phone: string; hours: string; dealerType: string; vehicleCount: number; makes: string[]; yearMin: number | null; yearMax: number | null; priceMinCents: number | null; priceMaxCents: number | null; aboutNote: string; departments: string[] }
export type SiteCopySlotName = 'home-hero' | 'about' | 'local-page';
export interface SiteCopySlot extends CrmRecord { kind: 'site-copy-slot'; slot: SiteCopySlotName; liveText: string | null; liveFactsHash: string; liveFacts: SiteCopyFacts | null; approvedBy: string | null; approvedAt: string | null }
/** Vehicle description facts (#240, slice 2): the closed fact set for one
 * vehicle's description draft — its public fields only, never notes, cost,
 * or recon internals. vehicleVersion is the version the draft was made
 * against; approval requires the vehicle to still be at that version. */
export interface VehicleCopyFacts { vehicleId: string; stockNumber: string; year: number; make: string; model: string; trim: string; mileage: number | null; listPriceCents: number; photoCount: number; vehicleVersion: number }
export interface CopyDraft extends CrmRecord { kind: 'copy-draft'; batchId?: string; slot: SiteCopySlotName | 'vehicle'; text: string; factsUsed: SiteCopyFacts | VehicleCopyFacts; factsHash: string; flags: string[]; basis: string; status: 'settling' | 'waiting' | 'approved' | 'rejected'; editedByDealer: boolean; creditsCharged: number; chargeCycleStart?: string; vehicleId?: string; vehicleFacts?: VehicleCopyFacts; liveVehicleFacts?: {listPriceCents: number; mileage: number | null} | null }
export interface DescriptionOutcome {
  vehicleId: string; stockNumber: string; creditsCharged: number;
  result: {status: 'drafted'; id: string; version: number} | {status: 'failed'; message: string};
}
export interface DescriptionBatch extends CrmRecord {
  kind: 'description-batch';
  vehicleIds: string[];
  pending: {vehicleId: string; stockNumber: string; factsHash: string; claimId: string; startVersion: number}[];
  processingSince?: string | null;
  outcomes: DescriptionOutcome[];
}
export interface DescriptionBatchIndex extends CrmRecord {kind: 'description-batch-index'; batchId: string}
export interface DescriptionProgress {
  batchId: string; total: number; complete: boolean; processing: boolean; creditsCharged: number;
  outcomes: DescriptionOutcome[];
}
export type CrmEntity = DescriptionBatch | DescriptionBatchIndex | SiteCopySlot | CopyDraft | ReconTemplate | WebsiteSettings | TermsAcceptance | PartsReservation | PrivacyRequest | SignatureRecord | PartsPurchaseOrder | PartsReturn | PricingMatrix | Technician | LaborRate | Invite | Part | PartsSale | ServiceAppointment | RepairOrder | ComplianceRecord | ComplianceCheck | SavedReport | DealShare | ShareResponse | AccountingLock | BankReconciliation | CreditApplication | PayoffQuote | GlAccount | JournalEntry | FiProduct | Customer | Lead | IntakeCredential | Deal | WorkspaceSettings | DealDocument | DocumentRetention;
export interface LeadView extends Lead { customer: Customer; overdue: boolean }
export function isOverdue(task: FollowUp, now: Date): boolean { return !task.done && !task.dismissed && Date.parse(task.dueAt) < now.getTime(); }
export * from './reports.js';

export * from './quick-entry.js';
export * from './analytics.js';

export * from './import.js';

export * from './feed.js';

export * from './webhooks.js';

export * from './users.js';

export * from './ownership.js';
export * from './reports-p3.js';

export const inventorySizes = ['1-25', '26-50', '51-100', '101-200', '201+'] as const;
/** Optional signup attribution (#208): stable values stored on records, labels shown in forms and review screens. */
export const hearAboutOptions = [
  {value: 'referred', label: 'Referred by another dealer'},
  {value: 'ai-assistant', label: 'An AI assistant (ChatGPT, Gemini, or similar)'},
  {value: 'search', label: 'Search (Google, Bing, …)'},
  {value: 'community', label: 'Community or trade press'},
  {value: 'invited', label: 'Invited directly'},
  {value: 'other', label: 'Other'}
] as const;
export type HearAboutValue = typeof hearAboutOptions[number]['value'];
export const hearAboutLabel = (value: string): string => hearAboutOptions.find(option => option.value === value)?.label ?? value;
export interface AccessRequest {
  id: string; tenantId: string; email: string;
  contactName: string; dealershipName: string;
  phone: string; inventorySize: string; currentDms: string; message: string;
  hearAbout: string; hearAboutPrompt: string;
  status: 'pending' | 'handled'; handledAt: string | null;
  version: number; createdAt: string; updatedAt: string;
}

export * from './assistant-billing.js';

export * from './migration.js';
