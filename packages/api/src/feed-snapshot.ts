import type { FeedRun } from '@freedms/shared';

type DestinationRows =
  | {destination: 'facebook'; rows: NonNullable<FeedRun['facebookRows']>}
  | {destination: 'google'; rows: NonNullable<FeedRun['googleRows']>}
  | {destination: 'carsforsale'; rows: NonNullable<FeedRun['carsforsaleRows']>};

export type FeedDestinationSnapshot = DestinationRows & {tenantId: string; runId: string};

export function splitFeedRun({facebookRows, googleRows, carsforsaleRows, ...core}: FeedRun) {
  const destinations: FeedDestinationSnapshot[] = [];
  const scope = {tenantId: core.tenantId, runId: core.id};
  if (facebookRows !== undefined) destinations.push({...scope, destination: 'facebook', rows: facebookRows});
  if (googleRows !== undefined) destinations.push({...scope, destination: 'google', rows: googleRows});
  if (carsforsaleRows !== undefined) destinations.push({...scope, destination: 'carsforsale', rows: carsforsaleRows});
  return {core, destinations};
}

export function assembleFeedRun(core: FeedRun, destinations: Iterable<FeedDestinationSnapshot> = []): FeedRun {
  const run = {...core};
  // Preserve inline rows from legacy snapshots, including empty arrays.
  for (const snapshot of destinations) {
    switch (snapshot.destination) {
      case 'facebook': run.facebookRows ??= snapshot.rows; break;
      case 'google': run.googleRows ??= snapshot.rows; break;
      case 'carsforsale': run.carsforsaleRows ??= snapshot.rows; break;
    }
  }
  return run;
}
