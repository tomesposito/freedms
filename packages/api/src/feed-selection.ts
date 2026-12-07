import type { FeedOptions, Vehicle } from '@freedms/shared';
import type { TenantRepository } from './repository.js';

export function destinationFeedVehicles(repo: TenantRepository, config: FeedOptions): Promise<Vehicle[]> {
  // Every destination drops sold vehicles. Other live statuses still need
  // the history read until the repository indexes those statuses as well.
  const liveStatuses = config.includedStatuses.filter(status => status !== 'sold');
  if (!liveStatuses.length) return Promise.resolve([]);
  return repo.list(liveStatuses.every(status => status === 'available') ? {status: 'available'} : {});
}

export const sortedFeedVehicles = (vehicles: Vehicle[]) => [...vehicles].sort((a, b) => a.stockNumber.localeCompare(b.stockNumber) || a.id.localeCompare(b.id));
export const feedExclusion = (v: Vehicle, config: FeedOptions) => !config.includedStatuses.includes(v.status) ? (v.status === 'sold' ? 'sold' : 'status_not_included') : config.requirePrice && v.listPrice <= 0 ? 'missing_price' : null;
