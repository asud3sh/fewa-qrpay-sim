import jsQR from 'jsqr';

export function extractTidFromRawQr(rawQrText: string): string {
  return rawQrText.trim();
}

export async function decodeQrStringFromImageFile(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);

  if ('BarcodeDetector' in window) {
    try {
      // @ts-expect-error BarcodeDetector is not yet in all default TS DOM libs
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const results = await detector.detect(bitmap);
      if (results.length > 0 && results[0].rawValue) {
        bitmap.close();
        return results[0].rawValue;
      }
    } catch {
      // Fall back to jsQR canvas decoding
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Could not initialize canvas to decode image.');
  }

  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  bitmap.close();

  const decoded = jsQR(imageData.data, imageData.width, imageData.height);
  if (!decoded?.data) {
    throw new Error('No QR code detected in the selected image.');
  }

  return decoded.data;
}