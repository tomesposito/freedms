import { reconNoPlanDays, reconStallDays, type OverviewSection, type ReconBoard, type ReconBoardCar, type ReconProposal, type Vehicle } from '@freedms/shared';
import type { TenantRepository } from './repository.js';

/** Recon board (#231, slice 2 of the ruled design): every car currently in
 * recon, grouped by its current step, with the three tiles and the
 * deterministic proposals. One calculation path — the board page and (in
 * slice 4) the assistant read the same payload. Sections settle
 * independently, the Lot Analytics pattern. Proposals never write. */

const day = 86_400_000;
const daysBetween = (from: string, to: string) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / day));
function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
async function settle<T>(promise: Promise<T>): Promise<OverviewSection<T>> {
  try { return {status: 'fulfilled', value: await promise}; }
  catch { return {status: 'rejected', reason: 'The board could not be loaded. Please retry.'}; }
}

const description = (v: Vehicle) => `${v.year} ${v.make} ${v.model}${v.trim ? ` ${v.trim}` : ''}`;
const reconTotal = (v: Vehicle) => v.reconCosts.reduce((sum, item) => sum + item.amount, 0);

/** The car's current step and how long it has waited there. Days in step
 * run from the step's startedAt; a not-started step waits from the previous
 * step's completion, else from the day the car entered recon, else from
 * the day it was stocked (design's derived-numbers rule). */
export function currentStepOf(v: Vehicle, today: string): {car: Omit<ReconBoardCar, 'ownerName'>} | null {
  if (v.status !== 'in recon') return null;
  const reconCost = reconTotal(v);
  const base = {
    id: v.id, stockNumber: v.stockNumber, vehicle: description(v), version: v.version,
    daysSinceStocked: daysBetween(v.dateStocked, today),
    daysInRecon: daysBetween(v.reconStartedAt ?? v.dateStocked, today),
    reconCost, totalCost: v.cost + reconCost, readyAt: v.readyAt ?? null,
  };
  if (!v.reconSteps?.length) {
    // A car marked in recon before step tracking existed (or not yet
    // started): it belongs on the board and in the counts, under no step.
    return {car: {...base, currentStep: 'Not started', currentStepId: null, currentStepState: null,
      stepSort: -1, daysInStep: daysBetween(v.reconStartedAt ?? v.dateStocked, today),
      ownerId: null, blockedNote: null, noStepStarted: true}};
  }
  const steps = [...v.reconSteps].sort((a, b) => a.sort - b.sort);
  const index = steps.findIndex(step => step.state !== 'done' && step.state !== 'skipped');
  const noStepStarted = steps.every(step => step.state === 'not-started');
  if (index === -1) {
    // Finished: it waits on the dealer's call, counted from its ready date.
    return {car: {...base, currentStep: null, currentStepId: null, currentStepState: null,
      stepSort: Number.MAX_SAFE_INTEGER, daysInStep: daysBetween(v.readyAt ?? v.reconStartedAt ?? v.dateStocked, today),
      ownerId: null, blockedNote: null, noStepStarted: false}};
  }
  const step = steps[index];
  const since = step.startedAt ?? (index > 0 ? steps[index - 1].completedAt : null) ?? v.reconStartedAt ?? v.dateStocked;
  return {car: {...base, currentStep: step.name, currentStepId: step.id, currentStepState: step.state,
    stepSort: step.sort, daysInStep: daysBetween(since, today),
    ownerId: step.ownerId, blockedNote: step.state === 'blocked' ? step.blockedNote : null, noStepStarted}};
}

export async function reconBoard(repo: TenantRepository, now: Date): Promise<ReconBoard> {
  const today = now.toISOString().slice(0, 10);
  // The queue reads active inventory (unsold). The completion sample
  // reads reconCompletionRows instead (#248): inventoryReportRows drops
  // sold cars, so a finished car used to vanish from the count and the
  // median the moment it sold, though no recon completion had changed.
  // The two loads stay separate so a failed completions read rejects
  // only the tiles section, never the queue sections below.
  const windowStart = new Date(Date.parse(today) - 90 * day).toISOString().slice(0, 10);
  const load = (async () => {
    // Owner names are decoration: a failed user read degrades them to
    // null instead of rejecting every section with the board.
    const [vehicles, users] = await Promise.all([repo.inventoryReportRows(), repo.users().catch(() => [])]);
    const names = new Map(users.map(user => [user.id, user.name]));
    const cars: ReconBoardCar[] = [];
    for (const vehicle of vehicles) {
      const found = currentStepOf(vehicle, today);
      if (found) cars.push({...found.car, ownerName: found.car.ownerId ? names.get(found.car.ownerId) ?? null : null});
    }
    return {vehicles, cars};
  })();
  // Finished cars still in recon count on the board (they wait on the
  // dealer's available call) and in the tiles' car count. The median
  // sample is cars that reached ready in the trailing 90 days, with
  // sane dates only (start on or before ready, ready not in the future).
  // Its clock is reconStartedAt -> readyAt; Lot Analytics' days-to-ready
  // tile uses dateStocked -> readyAt over sold cars, a different start.
  const finishedLoad = repo.reconCompletionRows(windowStart).then(completions =>
    completions.filter(v => v.reconStartedAt && v.readyAt &&
      Date.parse(v.reconStartedAt) <= Date.parse(v.readyAt) && Date.parse(v.readyAt) <= Date.parse(today) &&
      daysBetween(v.readyAt, today) <= 90));
  const [tiles, groups, stalled, ready] = await Promise.all([
    settle(Promise.all([load, finishedLoad]).then(([{cars}, finished]) => {
      const durations = finished.map(v => daysBetween(v.reconStartedAt!, v.readyAt!));
      const waiting = cars.filter(car => car.currentStep !== null)
        .sort((a, b) => b.daysInStep - a.daysInStep || b.daysSinceStocked - a.daysSinceStocked || a.stockNumber.localeCompare(b.stockNumber))[0];
      return {
        carsInRecon: cars.length,
        costTiedUp: cars.reduce((sum, car) => sum + car.totalCost, 0),
        medianDaysToReady: durations.length >= 5 ? median(durations) : null,
        finishedInWindow: durations.length,
        waitingLongest: waiting ? {stockNumber: waiting.stockNumber, vehicle: waiting.vehicle, step: waiting.currentStep!, daysInStep: waiting.daysInStep} : null,
      };
    })),
    settle(load.then(({cars}) => {
      // Cars that finished today form the Ready group; cars that finished
      // earlier and are still marked in recon surface only as ready
      // proposals below, not as a standing group. The grouped payload is
      // bounded at 200 cars (longest waits first); total counts them all.
      const grouped = cars.filter(car => car.currentStep !== null || car.readyAt === today);
      const shownCars = [...grouped].sort((a, b) => b.daysInStep - a.daysInStep || a.stockNumber.localeCompare(b.stockNumber)).slice(0, 200);
      const byStep = new Map<string, {sort: number; cars: ReconBoardCar[]}>();
      for (const car of shownCars) {
        const key = car.currentStep ?? 'Ready';
        const group = byStep.get(key) ?? {sort: car.currentStep === null ? Number.MAX_SAFE_INTEGER : car.stepSort, cars: []};
        if (car.currentStep !== null) group.sort = Math.min(group.sort, car.stepSort);
        group.cars.push(car); byStep.set(key, group);
      }
      const ordered = [...byStep.entries()]
        .map(([step, group]) => ({step, sort: group.sort, cars: group.cars.sort((a, b) => b.daysInStep - a.daysInStep || a.stockNumber.localeCompare(b.stockNumber))}))
        .sort((a, b) => a.sort - b.sort || a.step.localeCompare(b.step));
      return {groups: ordered, total: grouped.length, shown: shownCars.length};
    })),
    settle(load.then(({cars}) => {
      const rows: ReconProposal[] = [];
      for (const car of cars) {
        if (car.currentStep === null) continue;
        if (car.noStepStarted && car.daysInRecon >= reconNoPlanDays) {
          rows.push({id: car.id, stockNumber: car.stockNumber, vehicle: car.vehicle, kind: 'no-plan', step: car.currentStep, days: car.daysInRecon, ownerName: car.ownerName,
            basis: `Stock ${car.stockNumber} has been in recon ${car.daysInRecon} days with no step started.${car.ownerName ? ` Owner: ${car.ownerName}.` : ''}`});
        } else if (car.daysInStep >= reconStallDays) {
          rows.push({id: car.id, stockNumber: car.stockNumber, vehicle: car.vehicle, kind: 'stalled', step: car.currentStep, days: car.daysInStep, ownerName: car.ownerName,
            basis: `Stock ${car.stockNumber} has waited ${car.daysInStep} days on ${car.currentStep}. Owner: ${car.ownerName ?? 'none assigned'}.`});
        }
      }
      rows.sort((a, b) => b.days - a.days || a.stockNumber.localeCompare(b.stockNumber));
      return {rows: rows.slice(0, 50), total: rows.length};
    })),
    settle(load.then(({cars}) => {
      const all = cars.filter(car => car.currentStep === null);
      return {
        rows: all.slice(0, 50).map((car): ReconProposal => ({
          id: car.id, stockNumber: car.stockNumber, vehicle: car.vehicle, kind: 'ready', step: null,
          days: car.daysInStep, ownerName: null,
          basis: car.readyAt === today
            ? `Stock ${car.stockNumber} finished its last step today. Mark it available?`
            : `Stock ${car.stockNumber} finished its last step on ${car.readyAt}. Mark it available?`,
        })),
        total: all.length,
      };
    })),
  ]);
  return {tiles, groups, stalled, ready};
}
