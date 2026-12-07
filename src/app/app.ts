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

const STORAGE_KEY_UAT_URL = 'fewa_qrpay_uat_url';
const REQUEST_TIMEOUT_MS = 15000;

/** Host + path prefix the dev-server proxy is configured for (see proxy.conf.json). */
const PROXY_HOST = 'rtos-qr-uat.imark.com.np';
const PROXY_PREFIX = '/qrprovider-service/';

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

@Component({
  selector: 'app-root',
  standalone: true,
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnDestroy {
  @ViewChild('videoEl') videoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('fileInputEl') fileInputRef?: ElementRef<HTMLInputElement>;

  // Endpoint state (persisted in localStorage, never displayed verbatim on status pill)
  readonly uatUrl = signal<string>(localStorage.getItem(STORAGE_KEY_UAT_URL) ?? '');
  readonly draftUrl = signal<string>(this.uatUrl());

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
    const raw = this.uatUrl().trim();
    if (!raw) return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  });

  readonly statusLabel = computed(() =>
    this.isEndpointConnected() ? 'Endpoint connected' : 'No endpoint configured'
  );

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
    this.draftUrl.set(this.uatUrl());
    this.settingsOpen.set(true);
  }

  closeSettings(): void {
    this.settingsOpen.set(false);
  }

  saveEndpoint(): void {
    const candidate = this.draftUrl().trim();
    if (!candidate) {
      this.uatUrl.set('');
      localStorage.removeItem(STORAGE_KEY_UAT_URL);
      this.settingsOpen.set(false);
      this.showNotice('ok', 'Endpoint cleared.');
      return;
    }

    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        this.showNotice('err', 'URL must start with http:// or https://');
        return;
      }
      this.uatUrl.set(parsed.toString());
      localStorage.setItem(STORAGE_KEY_UAT_URL, parsed.toString());
      this.settingsOpen.set(false);
      this.showNotice('ok', 'Endpoint connected.');
    } catch {
      this.showNotice('err', 'Please enter a valid URL.');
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

  /**
   * Returns the URL the browser should actually fetch.
   *
   * In dev (`ng serve` with the proxy active — see proxy.conf.json) this returns a
   * RELATIVE path so the request goes through the Vite dev-server proxy and the
   * upstream UAT server never sees a cross-origin request. That's what bypasses
   * the CORS wall on localhost.
   *
   * Anywhere else (ng build, deployed to another host, non-matching host/path),
   * it falls back to the configured absolute URL. That will only succeed if the
   * UAT backend is sending the right Access-Control-Allow-* headers.
   */
  private resolveFetchUrl(): string {
    const endpoint = this.uatUrl().trim();
    try {
      const u = new URL(endpoint);
      if (u.host === PROXY_HOST && u.pathname.startsWith(PROXY_PREFIX)) {
        return u.pathname + u.search;
      }
    } catch {
      /* not absolute — fall through to endpoint as-is */
    }
    return endpoint;
  }

  async submitPayment(): Promise<void> {
    if (!this.isEndpointConnected()) {
      this.openSettings();
      this.showNotice('err', 'Configure a valid UAT endpoint URL first.');
      return;
    }

    if (!this.canSubmit()) return;

    const endpoint = this.uatUrl().trim();      // shown in receipt / dev log
    const fetchUrl = this.resolveFetchUrl();    // actually fetched (proxy in dev)
    const body = this.payload();
    const amountLabel = `NPR ${this.amountInput().trim()}`;
    const timeLabel = this.formatTimestamp(new Date());

    this.isSubmitting.set(true);
    this.notice.set(null);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(fetchUrl, {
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
          requestUrl: fetchUrl,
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
          requestUrl: fetchUrl,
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