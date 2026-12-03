import type { CrmRecord } from './index.js';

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
