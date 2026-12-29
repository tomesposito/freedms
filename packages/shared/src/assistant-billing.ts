export const assistantTiers = {
  assistant: {name: 'Assistant', pricePerUserCents: 1500, creditsPerUser: 75},
  'assistant-pro': {name: 'Assistant Pro', pricePerUserCents: 2900, creditsPerUser: 175},
  'assistant-heavy': {name: 'Assistant Heavy', pricePerUserCents: 4900, creditsPerUser: 350},
} as const;
export interface AssistantPlan {
  id: 'assistant-plan'; tenantId: string; tier: keyof typeof assistantTiers;
  status: 'active' | 'past_due' | 'cancelled'; cycleAnchor: string;
  stripeCustomerId?: string; stripeSubscriptionId?: string; accessUntil?: string;
  licensedUserIds?: string[]; paidSeats?: number; paidPeriodStart?: string; paidPeriodEnd?: string; paidInvoiceId?: string;
  appliedSeatChangeId?: string; checkoutPurchaseId?: string;
  billingHold?: 'refund' | 'dispute';
  disabled: boolean; overageEnabled: boolean; overageCapCredits: number; perRequestCreditCap: number; version: number;
}
/** A workspace's request to be notified when paid AI plans open. Grants nothing: no plan, no credits, no entitlement. */
export interface AssistantWaitlistEntry {
  id: 'assistant-waitlist'; tenantId: string; tier: keyof typeof assistantTiers;
  requestedById: string; requestedByName: string; requestedByEmail: string; requestedAt: string; version: number;
}
export interface AssistantCycle {
  id: string; tenantId: string; cycleStart: string; cycleEnd: string; billedUserCount: number;
  allotmentCredits: number; topUpCredits: number; adjustmentCredits?: number; version: number;
  paidCapacity?: number;
}
export interface AssistantTokenUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
export interface PhotoBackgroundUsage {
  job: 'photo-background';
  provider: 'bria' | 'stub';
  outcome: 'success' | 'failure';
  // Nominal vendor price, including for failures whose invoice outcome is unknown.
  costBasisMills: number;
}
export interface AssistantLedgerEntry extends AssistantTokenUsage {
  /** Signed portions paid from persistent balances. The remainder uses the cycle pool. */
  funding?: {topUp: number; adjustment: number};
  reservationId?: string;
  originalCycleStart?: string;
  photoBackgroundUsage?: PhotoBackgroundUsage;
  id: string; tenantId: string; actorId: string; action: string;
  actionClass: 'help' | 'read' | 'write' | 'photo' | 'answer' | 'usage' | 'refund'; credits: number; cycleStart: string; createdAt: string;
}
