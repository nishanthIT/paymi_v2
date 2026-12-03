/**
 * Label output routes (spec §9). Every route prints the same true-size HTML
 * pages; nothing is ever fitted to the paper.
 * - Web: the label document prints from a hidden iframe (browser dialog, incl. Save as PDF).
 * - Native: a PDF at the exact page size, then the system print dialog or the share sheet.
 */
import { File, Paths } from 'expo-file-system';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

import { mmToPt } from '../registry/sizes';
import type { LabelComposition } from '../renderer-contract';
import { buildSheetHtml } from './sheet-html';

export type OutputRoute = 'print' | 'share';

/** Only what the platform can actually tell us. */
export type OutputStatus =
  | 'printed' // iOS confirmed the job completed
  | 'print_dialog' // dialog opened; Android/web don't report completion
  | 'shared' // share sheet opened with the PDF
  | 'cancelled';

export interface OutputJob {
  /** One composition per physical page (roll labels: one per sticker). */
  pages: LabelComposition[];
  title: string;
}

export const canShareFiles = () => Platform.OS !== 'web';

function imageMime(base64: string): string {
  // Photo-provider URIs and catalogue endpoints often have no file extension.
  if (base64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('R0lGOD')) return 'image/gif';
  if (base64.startsWith('UklGR')) return 'image/webp';
  throw new Error('Use a PNG, JPEG, GIF or WebP photo');
}

/** Embed photos before printing; native WebViews cannot share the app's file/image cache. */
async function inlineNativeImages(pages: LabelComposition[]): Promise<LabelComposition[]> {
  const cache = new Map<string, string>();
  const out: LabelComposition[] = [];
  for (const page of pages) {
    const nodes = [];
    for (const n of page.nodes) {
      if (n.kind === 'image' && !n.uri.startsWith('data:')) {
        if (!cache.has(n.uri)) {
          let downloaded: File | undefined;
          try {
            let file: File;
            if (/^https?:/i.test(n.uri)) {
              downloaded = new File(Paths.cache, `label-photo-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
              file = await File.downloadFileAsync(n.uri, downloaded);
            } else if (/^(file|content):/i.test(n.uri)) {
              file = new File(n.uri);
            } else {
              throw new Error('Unsupported photo location');
            }
            const base64 = await file.base64();
            cache.set(n.uri, `data:${imageMime(base64)};base64,${base64}`);
          } catch {
            throw new Error('A label photo could not be loaded. Check your connection, or replace/remove the photo in product details and try again.');
          } finally {
            // Never remove the owner's original photo. Only our temporary download.
            if (downloaded) {
              try { await downloaded.delete(); } catch { /* A failed download may not have created a file. */ }
            }
          }
        }
        nodes.push({ ...n, uri: cache.get(n.uri)! });
      } else nodes.push(n);
    }
    out.push({ ...page, nodes });
  }
  return out;
}

function printHtmlOnWeb(html: string, title: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.title = title;
    Object.assign(frame.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0', visibility: 'hidden' });
    let expiry: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(expiry);
      frame.remove();
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    expiry = setTimeout(() => fail(new Error('The label document took too long to load. Try again.')), 30000);
    frame.onerror = () => fail(new Error('The label document could not be opened. Try again.'));
    frame.onload = async () => {
      frame.onload = null;
      const win = frame.contentWindow;
      if (!win) {
        return fail(new Error('The browser blocked printing'));
      }
      try {
        // A load event also fires when a photo failed. Decode each image first,
        // so a missing photo never becomes a seemingly successful blank space.
        const photos = [...win.document.querySelectorAll('svg image')];
        await Promise.all(photos.map((photo) => new Promise<void>((loaded, failed) => {
          const image = new Image();
          image.onload = () => loaded();
          image.onerror = () => failed(new Error('A label photo could not be loaded. Replace/remove it in product details and try again.'));
          image.src = photo.getAttribute('href') ?? '';
        })));
        await win.document.fonts?.ready;
        if (!frame.isConnected) return; // A timed-out job must never print later.
        clearTimeout(expiry);
        win.document.title = title;
        win.addEventListener('afterprint', cleanup, { once: true });
        win.focus();
        // Some browsers never emit afterprint; don't accumulate hidden documents.
        expiry = setTimeout(cleanup, 60000);
        win.print();
        resolve();
      } catch (error) {
        fail(error);
      }
    };
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}

export async function outputLabels(job: OutputJob, route: OutputRoute): Promise<OutputStatus> {
  if (!job.pages.length) throw new Error('Nothing to print');
  const { widthMm, heightMm } = job.pages[0];
  if (job.pages.some((p) => !Number.isFinite(p.widthMm) || !Number.isFinite(p.heightMm) ||
    p.widthMm <= 0 || p.heightMm <= 0 || p.widthMm !== widthMm || p.heightMm !== heightMm)) {
    throw new Error('All pages in a label PDF must have the same valid paper size.');
  }
  if (Platform.OS === 'web') {
    await printHtmlOnWeb(buildSheetHtml(job.pages), job.title);
    return 'print_dialog';
  }
  if (route === 'share' && !(await Sharing.isAvailableAsync())) {
    throw new Error('PDF sharing is not available on this device. Choose Print to use the system print dialog.');
  }
  const pages = await inlineNativeImages(job.pages);
  // Android's native PrintOptions stores integer points. Round up so truncation
  // cannot make the paper smaller than the mm-sized SVG (especially roll labels).
  // Artwork stays at its true size; Android paper may gain < 1pt of blank space.
  const points = (mm: number) => Platform.OS === 'android' ? Math.ceil(mmToPt(mm)) : mmToPt(mm);
  const { uri } = await Print.printToFileAsync({
    html: buildSheetHtml(pages),
    width: points(widthMm),
    height: points(heightMm),
    textZoom: 100,
    margins: { left: 0, right: 0, top: 0, bottom: 0 },
  });
  if (route === 'share') {
    await Sharing.shareAsync(uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: job.title });
    return 'shared';
  }
  try {
    await Print.printAsync({ uri, orientation: widthMm > heightMm ? 'landscape' : 'portrait' });
  } catch (e: any) {
    if (/did not complete|cancel/i.test(String(e?.message ?? e))) return 'cancelled';
    throw e;
  }
  return Platform.OS === 'ios' ? 'printed' : 'print_dialog';
}

export function outputMessage(status: OutputStatus): { text: string; type: 'success' | 'info' } {
  switch (status) {
    case 'printed':
      return { text: 'Sent to the printer', type: 'success' };
    case 'shared':
      return { text: 'PDF ready — choose where to save or print it', type: 'success' };
    case 'cancelled':
      return { text: 'Printing cancelled — nothing was sent', type: 'info' };
    default:
      return {
        text: Platform.OS === 'web' ? 'Print dialog opened — print at 100% scale, or choose Save as PDF' : 'Print dialog opened — print at 100% scale',
        type: 'info',
      };
  }
}
