import {
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  computed,
  signal,
} from '@angular/core';
import jsQR from 'jsqr';
import { decodeQrStringFromImageFile, extractTidFromRawQr } from './qr-decoder.util';

const STORAGE_KEY_DOMAIN = 'fewa_qrpay_domain';
const LEGACY_STORAGE_KEY_UAT_URL = 'fewa_qrpay_uat_url';
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Fixed API path appended to whatever domain the user configures in Settings.
 * Change this constant to point the app at a different endpoint, e.g.:
 *   '/qrprovider-service/api/fonepay-qr/notify-client'
 *   '/qrprovider-service/api/nepalpay-qr/external-dynamic-qr'
 */
const API_PATH = '/qrprovider-service/api/fonepay-qr/notify-client';

export interface PaymentPayload {
  amount: string;
  /** UAT API field name — the backend validates `terminalId`, not `tid`. */
  terminalId: string;
}

export interface ReceiptRecord {
  success: boolean;
  amountDisplay: string;
  tid: string;
  httpStatus: number | string;
  timestamp: string;
  serverResponse: string;
}

/** Loads the stored domain, migrating the old full-URL key if present. */
function loadStoredDomain(): string {
  const current = localStorage.getItem(STORAGE_KEY_DOMAIN);
  if (current) {
    try {
      return new URL(current).origin;
    } catch {
      return '';
    }
  }
  const legacy = localStorage.getItem(LEGACY_STORAGE_KEY_UAT_URL);
  if (legacy) {
    try {
      const origin = new URL(legacy).origin;
      localStorage.setItem(STORAGE_KEY_DOMAIN, origin);
      localStorage.removeItem(LEGACY_STORAGE_KEY_UAT_URL);
      return origin;
    } catch {
      return '';
    }
  }
  return '';
}

@Component({
  selector: 'app-root',
  standalone: true,
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnDestroy {
  @ViewChild('videoEl') videoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('fileInputEl') fileInputRef?: ElementRef<HTMLInputElement>;

  // Exposed to the template so the hint can show the path being used.
  readonly apiPath = API_PATH;

  // Endpoint state — only the origin is user-configurable.
  readonly domain = signal<string>(loadStoredDomain());
  readonly draftDomain = signal<string>(this.domain());

  // Form & payment state
  readonly amountInput = signal<string>('');
  readonly tid = signal<string>('');
  readonly isSubmitting = signal<boolean>(false);
  readonly receipt = signal<ReceiptRecord | null>(null);

  // Modals & accordions
  readonly settingsOpen = signal<boolean>(false);
  readonly scannerOpen = signal<boolean>(false);
  readonly devDetailsOpen = signal<boolean>(false);
  readonly serverResponseOpen = signal<boolean>(false);

  // Feedback state
  readonly scannerError = signal<string>('');
  readonly lastDevLog = signal<string>('No POST request sent yet.');
  readonly notice = signal<{ type: 'ok' | 'err'; text: string } | null>(null);

  readonly presetAmounts = [100, 500, 1000, 5000];

  readonly isEndpointConnected = computed(() => {
    const raw = this.domain().trim();
    if (!raw) return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  });

  readonly statusLabel = computed(() =>
    this.isEndpointConnected() ? 'Domain configured' : 'No domain configured'
  );

  /** Full URL the app will POST to: `${domain}${API_PATH}`. */
  readonly endpointUrl = computed<string>(() => {
    if (!this.isEndpointConnected()) return '';
    return this.domain().trim() + API_PATH;
  });

  /** Preview of the URL that would be used with the current draft input. */
  readonly draftFullUrl = computed<string>(() => {
    const raw = this.draftDomain().trim();
    if (!raw) return '';
    let candidate = raw;
    if (!/^https?:\/\//i.test(candidate)) {
      candidate = 'https://' + candidate;
    }
    try {
      return new URL(candidate).origin + API_PATH;
    } catch {
      return '';
    }
  });

  readonly hasTerminal = computed(() => this.tid().trim().length > 0);

  readonly formattedAmount = computed<string>(() => {
    const trimmed = this.amountInput().trim();
    if (!trimmed) return '';
    const num = Number(trimmed);
    if (Number.isNaN(num) || num <= 0) return trimmed;
    return num.toFixed(2);
  });

  readonly ctaLabel = computed<string>(() => {
    if (this.isSubmitting()) return 'Processing...';
    const trimmed = this.amountInput().trim();
    const num = Number(trimmed);
    if (trimmed && !Number.isNaN(num) && num > 0) {
      return `Pay NPR ${trimmed}`;
    }
    return 'Pay';
  });

  readonly payload = computed<PaymentPayload>(() => ({
    amount: this.formattedAmount(),
    terminalId: this.tid().trim(),
  }));

  readonly payloadJson = computed(() => JSON.stringify(this.payload(), null, 2));

  readonly canSubmit = computed(() => {
    const num = Number(this.amountInput().trim());
    return (
      !this.isSubmitting() &&
      this.isEndpointConnected() &&
      !Number.isNaN(num) &&
      num > 0 &&
      this.tid().trim().length > 0
    );
  });

  private mediaStream: MediaStream | null = null;
  private rafId: number | null = null;

  ngOnDestroy(): void {
    this.stopScanner();
  }

  // --- Form & Preset Actions ---

  onAmountInput(value: string): void {
    const cleaned = value.replace(/[^0-9.]/g, '');
    const parts = cleaned.split('.');
    if (parts.length > 2) return;
    if (parts[1] && parts[1].length > 2) return;
    this.amountInput.set(cleaned);
  }

  onAmountBlur(): void {
    const trimmed = this.amountInput().trim();
    if (!trimmed) return;
    const num = Number(trimmed);
    if (!Number.isNaN(num) && num > 0 && !trimmed.includes('.')) {
      this.amountInput.set(String(num));
    }
  }

  selectPreset(value: number): void {
    this.amountInput.set(String(value));
  }

  onTidInput(value: string): void {
    this.tid.set(value);
  }

  // --- Settings Modal ---

  openSettings(): void {
    this.draftDomain.set(this.domain());
    this.settingsOpen.set(true);
  }

  closeSettings(): void {
    this.settingsOpen.set(false);
  }

  saveDomain(): void {
    const candidate = this.draftDomain().trim();

    if (!candidate) {
      this.domain.set('');
      localStorage.removeItem(STORAGE_KEY_DOMAIN);
      this.settingsOpen.set(false);
      this.showNotice('ok', 'Domain cleared.');
      return;
    }

    // Auto-prepend https:// when the user omits the protocol.
    let normalized = candidate;
    if (!/^https?:\/\//i.test(normalized)) {
      normalized = 'https://' + normalized;
    }

    try {
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        this.showNotice('err', 'URL must start with http:// or https://');
        return;
      }

      const origin = parsed.origin;
      this.domain.set(origin);
      localStorage.setItem(STORAGE_KEY_DOMAIN, origin);
      this.settingsOpen.set(false);

      const hadPath = parsed.pathname && parsed.pathname !== '/';
      this.showNotice(
        'ok',
        hadPath
          ? `Saved ${origin} (path ignored; app uses ${API_PATH}).`
          : `Domain saved: ${origin}`
      );
    } catch {
      this.showNotice('err', 'Please enter a valid domain, e.g. https://iot.fewapos.com');
    }
  }

  // --- QR Scanner & Gallery ---

  async openScanner(): Promise<void> {
    this.scannerError.set('');
    this.scannerOpen.set(true);

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera API requires HTTPS or localhost.');
      }

      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });

      await new Promise((resolve) => setTimeout(resolve, 40));
      const video = this.videoRef?.nativeElement;
      if (!video) return;

      video.srcObject = this.mediaStream;
      await video.play();
      this.scanLoop(video);
    } catch (err) {
      this.scannerError.set((err as Error).message || 'Could not start camera.');
    }
  }

  stopScanner(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    this.scannerOpen.set(false);
  }

  private scanLoop(video: HTMLVideoElement): void {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    const tick = () => {
      if (!this.scannerOpen() || !this.mediaStream) return;

      if (video.readyState === video.HAVE_ENOUGH_DATA && ctx) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(frame.data, frame.width, frame.height);

        if (code?.data) {
          this.applyTid(code.data);
          this.stopScanner();
          return;
        }
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  openGallery(): void {
    this.fileInputRef?.nativeElement.click();
  }

  async onGallerySelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    try {
      const raw = await decodeQrStringFromImageFile(file);
      this.applyTid(raw);
    } catch (err) {
      this.showNotice('err', (err as Error).message || 'Failed to read QR image.');
    }
  }

  private applyTid(rawQr: string): void {
    const extracted = extractTidFromRawQr(rawQr);
    if (!extracted) {
      this.showNotice('err', 'QR contained an empty TID.');
      return;
    }
    this.tid.set(extracted);
    this.showNotice('ok', `Terminal ${extracted} ready.`);
  }

  // --- POST Request Execution ---

  async submitPayment(): Promise<void> {
    if (!this.isEndpointConnected()) {
      this.openSettings();
      this.showNotice('err', 'Configure a valid UAT domain first.');
      return;
    }

    if (!this.canSubmit()) return;

    const endpoint = this.endpointUrl();
    const body = this.payload();
    const amountLabel = `NPR ${this.amountInput().trim()}`;
    const timeLabel = this.formatTimestamp(new Date());

    this.isSubmitting.set(true);
    this.notice.set(null);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      // Note: cross-origin POST with JSON content-type triggers a CORS
      // preflight (OPTIONS). The backend must reply with the appropriate
      // Access-Control-Allow-* headers or the browser will block the call.
      const response = await fetch(endpoint, {
        method: 'POST',
        mode: 'cors',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawBodyText = await response.text();
      let formattedBody = rawBodyText;
      if (rawBodyText) {
        try {
          formattedBody = JSON.stringify(JSON.parse(rawBodyText), null, 2);
        } catch {
          formattedBody = rawBodyText;
        }
      } else {
        formattedBody = '(Empty response body)';
      }

      const logSnapshot = JSON.stringify(
        {
          method: 'POST',
          url: endpoint,
          domain: this.domain(),
          path: API_PATH,
          httpStatus: response.status,
          statusText: response.statusText,
          sentPayload: body,
          response: formattedBody,
        },
        null,
        2
      );
      this.lastDevLog.set(logSnapshot);

      const isOk = response.status >= 200 && response.status < 300;
      this.serverResponseOpen.set(false);
      this.receipt.set({
        success: isOk,
        amountDisplay: amountLabel,
        tid: body.terminalId,
        httpStatus: response.status,
        timestamp: timeLabel,
        serverResponse: formattedBody,
      });
    } catch (err) {
      const errorObj = err as Error;
      const isAbort = errorObj.name === 'AbortError';
      const reason = isAbort
        ? `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : errorObj.message || 'Network or CORS error (status 0)';

      const diagnostic = JSON.stringify(
        {
          method: 'POST',
          url: endpoint,
          domain: this.domain(),
          path: API_PATH,
          httpStatus: 0,
          sentPayload: body,
          error: reason,
          hint: 'Check CORS headers (Access-Control-Allow-Origin / OPTIONS), TLS cert, or network/geo reachability.',
        },
        null,
        2
      );
      this.lastDevLog.set(diagnostic);

      this.serverResponseOpen.set(true);
      this.receipt.set({
        success: false,
        amountDisplay: amountLabel,
        tid: body.terminalId,
        httpStatus: 0,
        timestamp: timeLabel,
        serverResponse: diagnostic,
      });
    } finally {
      clearTimeout(timer);
      this.isSubmitting.set(false);
    }
  }

  startNewPayment(): void {
    this.receipt.set(null);
    this.amountInput.set('');
    this.serverResponseOpen.set(false);
  }

  private formatTimestamp(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const dd = pad(date.getDate());
    const mm = pad(date.getMonth() + 1);
    const yyyy = date.getFullYear();
    const hh = pad(date.getHours());
    const min = pad(date.getMinutes());
    const ss = pad(date.getSeconds());
    return `${dd}/${mm}/${yyyy}, ${hh}:${min}:${ss}`;
  }

  private showNotice(type: 'ok' | 'err', text: string): void {
    this.notice.set({ type, text });
    setTimeout(() => {
      if (this.notice()?.text === text) {
        this.notice.set(null);
      }
    }, 4000);
  }
}