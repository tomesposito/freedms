// Camera VIN scanner sheet (#276). Opens over the vehicle form, reads a VIN
// barcode on-device, and only hands a VIN back after the dealer confirms it —
// nothing fills the form from a raw read. Two decode paths:
//   - BarcodeDetector (Android/desktop Chrome) over a getUserMedia stream.
//   - A lazily loaded ZXing reader (Apache-2.0) for iOS Safari / installed
//     PWAs, which have no BarcodeDetector.
// If neither path can run (permission denied, no camera, decoder failed), the
// sheet falls back to a photo of the VIN plate shown next to a focused field
// for quick type-over. It is never a dead end, and closing the sheet without
// confirming leaves the form untouched.

import { validateScannedVin, vinScanFailureMessage } from './vin.js';

interface BarcodeResult { rawValue?: string }
interface BarcodeDetectorLike { detect(source: HTMLVideoElement): Promise<BarcodeResult[]> }
declare global {
  interface Window { BarcodeDetector?: new (options: { formats: string[] }) => BarcodeDetectorLike }
}

export interface VinScannerHooks {
  onConfirm: (vin: string) => void;
  /** Sheet closed with nothing confirmed; the caller refocuses the VIN field. */
  onDismiss: () => void;
}

export function openVinScanner(hooks: VinScannerHooks): void {
  const overlay = document.createElement('div');
  overlay.className = 'vin-scan-overlay';
  overlay.innerHTML = `
    <section class="vin-scan-sheet" role="dialog" aria-modal="true" aria-label="Scan VIN">
      <h2>Scan VIN</h2>
      <video class="vin-scan-video" autoplay playsinline muted></video>
      <img class="vin-scan-photo" alt="Photo of the VIN plate" hidden>
      <p class="vin-scan-status" role="status">Starting the camera…</p>
      <div class="vin-scan-confirm" hidden>
        <p class="muted">Check this VIN against the plate before it fills the form.</p>
        <p class="vin-scan-value"></p>
        <div class="vin-scan-actions">
          <button type="button" class="vin-scan-keep primary">Use this VIN</button>
          <button type="button" class="vin-scan-again">Scan again</button>
        </div>
      </div>
      <div class="vin-scan-actions vin-scan-main-actions">
        <button type="button" class="vin-scan-photo-btn" hidden>Photograph the plate instead</button>
        <button type="button" class="vin-scan-type">Type it instead</button>
        <button type="button" class="vin-scan-cancel">Cancel</button>
      </div>
      <input type="file" class="vin-scan-file" accept="image/*" capture="environment" hidden>
    </section>`;
  document.body.append(overlay);

  const video = overlay.querySelector<HTMLVideoElement>('.vin-scan-video')!;
  const photo = overlay.querySelector<HTMLImageElement>('.vin-scan-photo')!;
  const status = overlay.querySelector<HTMLElement>('.vin-scan-status')!;
  const confirmBox = overlay.querySelector<HTMLElement>('.vin-scan-confirm')!;
  const valueEl = overlay.querySelector<HTMLElement>('.vin-scan-value')!;
  const photoBtn = overlay.querySelector<HTMLButtonElement>('.vin-scan-photo-btn')!;
  const fileInput = overlay.querySelector<HTMLInputElement>('.vin-scan-file')!;

  let stream: MediaStream | undefined;
  let zxingControls: { stop(): void } | undefined;
  let detectTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let scanning = false;
  let lastRejected = '';

  const stopCapture = () => {
    scanning = false;
    if (detectTimer) { clearTimeout(detectTimer); detectTimer = undefined; }
    try { zxingControls?.stop(); } catch { /* already stopped */ }
    zxingControls = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    video.srcObject = null;
  };

  const close = (confirmed: boolean) => {
    if (closed) return;
    closed = true;
    stopCapture();
    if (photo.src.startsWith('blob:')) URL.revokeObjectURL(photo.src);
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    if (!confirmed) hooks.onDismiss();
  };
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(false); };
  document.addEventListener('keydown', onKey);

  const offerCandidate = (raw: string) => {
    if (closed || !scanning) return;
    const result = validateScannedVin(raw);
    if (!result.ok) {
      // Same bad read fires repeatedly while the barcode is in frame; say it
      // once per distinct value and keep scanning.
      if (result.vin !== lastRejected) {
        lastRejected = result.vin;
        status.textContent = vinScanFailureMessage(result.reason);
      }
      return;
    }
    scanning = false;
    if (detectTimer) { clearTimeout(detectTimer); detectTimer = undefined; }
    try { zxingControls?.stop(); } catch { /* already stopped */ }
    zxingControls = undefined;
    valueEl.textContent = result.vin;
    confirmBox.hidden = false;
    status.textContent = 'Barcode read. Confirm the VIN to fill the form.';
    overlay.querySelector<HTMLButtonElement>('.vin-scan-keep')!.onclick = () => {
      const vin = result.vin;
      close(true);
      hooks.onConfirm(vin);
    };
    overlay.querySelector<HTMLButtonElement>('.vin-scan-again')!.onclick = () => {
      confirmBox.hidden = true;
      void startScanning();
    };
  };

  const fallbackToPhoto = (message: string) => {
    stopCapture();
    status.textContent = message;
    photoBtn.hidden = false;
    video.hidden = true;
  };

  async function startScanning(): Promise<void> {
    if (closed) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      fallbackToPhoto('This device has no camera the browser can use. Photograph the VIN plate and type the number in, or type it instead.');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch {
      fallbackToPhoto('Camera access was not granted. Nothing was scanned. Photograph the VIN plate and type the number in, or type it instead.');
      return;
    }
    if (closed) { stopCapture(); return; }
    video.srcObject = stream;
    video.hidden = false;
    photo.hidden = true;
    photoBtn.hidden = true;
    status.textContent = 'Point the camera at the VIN barcode on the windshield or door jamb.';
    scanning = true;
    lastRejected = '';

    if (window.BarcodeDetector) {
      let detector: BarcodeDetectorLike;
      try { detector = new window.BarcodeDetector({ formats: ['code_39', 'code_128'] }); }
      catch { detector = new window.BarcodeDetector({ formats: [] }); }
      const tick = async () => {
        if (closed || !scanning) return;
        try {
          const results = await detector.detect(video);
          const raw = results.find(r => r.rawValue)?.rawValue;
          if (raw) offerCandidate(raw);
        } catch { /* a failed frame is not fatal; the next tick retries */ }
        if (!closed && scanning) detectTimer = setTimeout(tick, 250);
      };
      void tick();
      return;
    }

    // iOS path: ZXing over the same stream, loaded only when needed so the
    // main bundle does not carry it.
    try {
      const zxing = await import('@zxing/browser');
      if (closed || !scanning) return;
      const hints = new Map();
      const library = await import('@zxing/library');
      hints.set(library.DecodeHintType.POSSIBLE_FORMATS, [library.BarcodeFormat.CODE_39, library.BarcodeFormat.CODE_128]);
      hints.set(library.DecodeHintType.TRY_HARDER, true);
      const reader = new zxing.BrowserMultiFormatReader(hints);
      zxingControls = await reader.decodeFromStream(stream, video, (result) => {
        if (result) offerCandidate(result.getText());
      });
    } catch {
      if (!closed) fallbackToPhoto('Barcode scanning is not available on this device. Photograph the VIN plate and type the number in, or type it instead.');
    }
  }

  photoBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    stopCapture();
    photo.src = URL.createObjectURL(file);
    photo.hidden = false;
    video.hidden = true;
    status.textContent = 'Read the VIN off the photo and type it into the form. The form is waiting behind this sheet.';
  });
  overlay.querySelector('.vin-scan-type')!.addEventListener('click', () => close(false));
  overlay.querySelector('.vin-scan-cancel')!.addEventListener('click', () => close(false));
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(false); });

  void startScanning();
}
