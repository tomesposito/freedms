import { MAX_VEHICLE_PHOTO_BYTES, VEHICLE_PHOTO_PART_BYTES, type VehicleView } from '@freedms/shared';
import type { CaptureAck, CaptureDraft, CaptureItem, CaptureTarget } from './capture-queue';
import { prepareVehiclePhoto } from './vehicle-photos';

/** Base64-encode a Blob without FileReader (which tests and some webviews
 * lack): read the bytes and convert in chunks. */
export async function encodeBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

export const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];

/** Capture-time validation (#273): the 10 MiB per-photo rule is enforced
 * when the photo is taken, not when it syncs. */
export function validatePhotoFile(file: {type: string; size: number}): void {
  if (!photoTypes.includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP photo.');
  if (file.size > MAX_VEHICLE_PHOTO_BYTES) throw new Error('Choose a photo up to 10 MiB.');
}

export function photoDraft(file: File, target: CaptureTarget | null): CaptureDraft {
  validatePhotoFile(file);
  return {kind: 'photo', blob: file, payload: {name: file.name.slice(0, 160), type: file.type},
    target, label: target?.label ?? file.name.slice(0, 160) ?? 'Photo'};
}

export interface PhotoTransport {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: object): Promise<T>;
}

/** Replay one queued photo through the existing staged upload protocol.
 * The queue item's captureId IS the uploadId: staged parts key on it, so a
 * resumed upload probes and restages only the missing parts, and the
 * server's finalize completion check makes a replayed finalize return the
 * vehicle instead of adding a second photo. A moved vehicle version is
 * retried against the fresh version (a photo append depends on no other
 * field). */
type Prepared = Awaited<ReturnType<typeof prepareVehiclePhoto>>;
export async function sendQueuedPhoto(item: CaptureItem, transport: PhotoTransport,
  prepare: (file: File) => Promise<Prepared> = prepareVehiclePhoto): Promise<CaptureAck> {
  if (item.kind !== 'photo' || !item.target) throw new Error('This photo has no vehicle yet.');
  const path = `/vehicles/${encodeURIComponent(item.target.id)}/photos`;
  const file = new File([item.blob], item.payload.name, {type: item.payload.type});
  validatePhotoFile(file);
  const data = await prepare(file);
  const parts = Math.max(1, Math.ceil(file.size / VEHICLE_PHOTO_PART_BYTES));
  // The whole replay — read, probe, stage, finalize — retries once on a
  // 409: the vehicle's version can move at any step, and a photo append
  // depends on no other field, so the fresh version is always safe to use.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const vehicle = await transport.get<VehicleView>(`/vehicles/${encodeURIComponent(item.target.id)}`);
      const {staged} = await transport.post<{staged: number[]}>(path, {uploadId: item.captureId, probe: true});
      const missing = new Set(Array.from({length: parts}, (_, index) => index).filter(index => !staged.includes(index)));
      for (const part of missing) {
        const start = part * VEHICLE_PHOTO_PART_BYTES;
        const bytes = await encodeBlob(file.slice(start, start + VEHICLE_PHOTO_PART_BYTES));
        await transport.post(path, {uploadId: item.captureId, version: vehicle.version, part, bytes});
      }
      const saved = await transport.post<VehicleView>(path, {uploadId: item.captureId, version: vehicle.version, parts, ...data});
      return {captureId: item.captureId,
        ...(saved.status === 'sold' ? {note: 'Photo added after the vehicle sold.'} : {})};
    } catch (error) {
      if ((error as {status?: number})?.status !== 409 || attempt === 1) throw error;
    }
  }
  throw new Error('The server has not confirmed this photo yet.');
}
