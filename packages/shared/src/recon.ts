import type { CrmRecord } from './index.js';
import type { OverviewSection } from './reports.js';

/** Recon pipeline (#230, design D-R1 to D-R6 ruled 2026-12-02). Steps live on
 * the vehicle record as copies of the tenant's template: a car keeps the steps
 * it started with even when the template later changes. Dates are UTC
 * calendar dates (YYYY-MM-DD), the repo's vehicle convention. */
export const reconStepStates = ['not-started', 'in-progress', 'done', 'skipped', 'blocked'] as const;
export type ReconStepState = typeof reconStepStates[number];

export interface ReconStep {
  id: string;
  name: string;
  state: ReconStepState;
  ownerId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  blockedNote: string | null;
  sort: number;
}

/** The default pipeline (D-R2): seeded into every tenant's template until the
 * dealer edits it. */
export const defaultReconStepNames = ['Inspection', 'Mechanical', 'Body & paint', 'Tires', 'Detail', 'Photos'] as const;

/** Tenant step template: a settings record like WorkspaceSettings. Editing it
 * changes future cars only; cars mid-pipeline keep their copied steps. */
export interface ReconTemplate extends CrmRecord { kind: 'recon-template'; steps: string[] }

export const maxReconTemplateSteps = 20;

/** A car is "stalled" after this many days in one step (D-R6). */
export const reconStallDays = 5;
/** A car in recon with no step started gets a review proposal after this
 * many days (design: no-plan proposal). */
export const reconNoPlanDays = 2;
/** The median days-to-ready tile needs at least this many finished cars. */
export const reconMedianMinCars = 5;

/** One car on the recon board (#231, slice 2). The current step is the first
 * step (by sort) that is not done or skipped; a car whose steps are all
 * closed has currentStep null and is ready. */
export interface ReconBoardCar {
  id: string; stockNumber: string; vehicle: string; version: number;
  currentStep: string | null; currentStepId: string | null;
  currentStepState: ReconStepState | null; stepSort: number;
  daysInStep: number; daysSinceStocked: number; daysInRecon: number;
  reconCost: number; totalCost: number;
  ownerId: string | null; ownerName: string | null;
  blockedNote: string | null; readyAt: string | null;
  /** True when every step is still not-started: no work has begun. */
  noStepStarted: boolean;
}
export interface ReconBoardGroup { step: string; sort: number; cars: ReconBoardCar[] }
/** Deterministic proposals in the D-A4 pattern: computed server-side from
 * the same records as the board, basis written out, never a write. */
export interface ReconProposal {
  id: string; stockNumber: string; vehicle: string;
  kind: 'stalled' | 'no-plan' | 'ready';
  step: string | null; days: number; ownerName: string | null; basis: string;
}
export interface ReconBoard {
  tiles: OverviewSection<{
    carsInRecon: number; costTiedUp: number;
    medianDaysToReady: number | null; finishedInWindow: number;
    waitingLongest: {stockNumber: string; vehicle: string; step: string; daysInStep: number} | null;
  }>;
  groups: OverviewSection<{groups: ReconBoardGroup[]; total: number; shown: number}>;
  stalled: OverviewSection<{rows: ReconProposal[]; total: number}>;
  ready: OverviewSection<{rows: ReconProposal[]; total: number}>;
}
