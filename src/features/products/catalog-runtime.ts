import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import api from '@/services/api';
import { getSupermarketScope } from '../supermarkets/scope';
import { getProductCacheContext } from './cache-session';
import { openCatalog } from './catalog-persistence';
import { syncCatalog } from './catalog-sync';
import type { CatalogBrowseCursor, CatalogBrowsePage, CatalogPage, CatalogProduct } from './catalog-model';
import { presentLocalProduct } from './catalog-pricing';

export const catalogContext = () => getProductCacheContext(getSupermarketScope());
const current = (context: NonNullable<ReturnType<typeof catalogContext>>) => {
  const value = catalogContext();
  return value?.scope === context.scope && value.generation === context.generation && value.expiresAt > Date.now();
};
const running = new Map<string, Promise<void>>();
let lastError: string | null = null;
let lastErrorScope: string | null = null;
let lastStatus: number | null = null;
let lastPageMs = 0;
type DownloadState = { scope: string | null; phase: 'idle' | 'downloading' | 'ready' | 'error'; processed: number; initial: boolean };
let download: DownloadState = { scope: null, phase: 'idle', processed: 0, initial: false };
const downloadListeners = new Set<() => void>();
export const subscribeCatalogDownload = (listener: () => void) => { downloadListeners.add(listener); return () => { downloadListeners.delete(listener); }; };
const changeListeners = new Set<() => void>();
export const subscribeCatalogChanges = (listener: () => void) => { changeListeners.add(listener); return () => { changeListeners.delete(listener); }; };
export const getCatalogDownload = () => download;
const updateDownload = (state: DownloadState) => { download = state; downloadListeners.forEach(listener => listener()); };
const usage = new Map<string, { ids: Set<string>; at: number }>();
let usageTimer: ReturnType<typeof setTimeout> | null = null;
export function recordProductUse(id: string) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return;
  const pending = usage.get(context.scope) ?? { ids: new Set<string>(), at: 0 };
  pending.ids.add(id); pending.at = Date.now(); usage.set(context.scope, pending);
  if (!usageTimer) usageTimer = setTimeout(() => { usageTimer = null; void flushLocalUsage(); }, 50);
}
async function flushLocalUsage() {
  for (const [scope, pending] of [...usage]) {
    usage.delete(scope);
    try { await (await openCatalog()).markUsed(scope, [...pending.ids], pending.at); }
    catch { // Keep unsent usage in memory if disk is temporarily unavailable.
      const newer = usage.get(scope);
      usage.set(scope, { ids: new Set([...pending.ids, ...(newer?.ids ?? [])]), at: Math.max(pending.at, newer?.at ?? 0) });
    }
  }
}
export async function localCatalogBarcode(barcode: string) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return null;
  const product = await (await openCatalog()).byBarcode(context.scope, barcode);
  if (!current(context)) throw new Error('Account or shop changed');
  return product ? presentLocalProduct(product, barcode) : null;
}
export async function localCatalogProduct(id: string) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return null;
  const entry = await (await openCatalog()).byId(context.scope, id);
  if (!current(context)) throw new Error('Account or shop changed');
  return entry ? { ...entry, product: entry.product ? presentLocalProduct(entry.product) : null } : null;
}
export async function localCatalogVariants(title: string) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return [];
  const products = await (await openCatalog()).variants(context.scope, title);
  if (!current(context)) throw new Error('Account or shop changed');
  return products.map(product => presentLocalProduct(product));
}
export async function localCatalogSearch(term: string) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return [];
  const products = await (await openCatalog()).search(context.scope, term);
  if (!current(context)) throw new Error('Account or shop changed');
  return products.map(product => presentLocalProduct(product));
}
/** The Profile inspector reads only this device, never the product API. */
export async function localCatalogBrowse(after: CatalogBrowseCursor | null = null, term = ''): Promise<CatalogBrowsePage> {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) throw new Error('Please sign in to view saved products');
  const store = await openCatalog();
  const page = term.trim() ? { products: await store.search(context.scope, term.trim()), next: null }
    : await store.browse(context.scope, after);
  if (!current(context)) throw new Error('Account or shop changed');
  return page;
}
export async function cacheCatalogProduct(product: CatalogProduct, startedAt: number, context = catalogContext()) {
  if (!context || !current(context)) return null;
  return (await openCatalog()).saveRemote(context.scope, product, startedAt);
}
export function runCatalogSync(active: () => boolean, onChange?: () => void): Promise<void> {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return Promise.resolve();
  const key = JSON.stringify([context.scope, context.generation]);
  const existing = running.get(key);
  if (existing) return existing;
  // A request from a previous shop must not delay this shop's initial download.
  // Each run still checks its captured identity before applying a response.
  const task = (async () => {
    const store = await openCatalog();
    const isActive = () => active() && current(context);
    if (!isActive()) return;
    const complete = store.isComplete ? await store.isComplete(context.scope) : await store.cursor(context.scope) !== '0';
    if (!isActive()) return;
    updateDownload({ scope: context.scope, phase: 'downloading', processed: 0, initial: !complete });
    {
      // Missing/failed usage telemetry must never prevent downloading products.
      // A reset is retried immediately once, rather than leaving the catalog empty until the next timer.
      for (let attempt = 0; attempt < 2 && isActive(); attempt++) {
        try {
          await syncCatalog({ store, scope: context.scope, active: isActive,
            fetch: async cursor => (await api.get<CatalogPage>('/catalog/sync', { params: { cursor, limit: 250, projection: 'identity' } })).data,
            onPage: (page, ms) => {
              if (!isActive()) return;
              lastPageMs = ms;
              updateDownload({ ...download, processed: download.processed + page.changes.length, phase: page.hasMore ? 'downloading' : 'ready' });
              if (page.changes.length) { onChange?.(); changeListeners.forEach(listener => listener()); }
            },
          });
          break;
        } catch (error: any) {
          if (attempt === 0 && isActive() && (error?.code === 'CATALOG_RESET_REQUIRED' || error?.response?.data?.code === 'CATALOG_RESET_REQUIRED')) {
            await store.reset(context.scope);
            updateDownload({ scope: context.scope, processed: 0, phase: 'downloading', initial: true });
            onChange?.();
            changeListeners.forEach(listener => listener());
          } else throw error;
        }
      }
      if (isActive()) { lastError = null; lastErrorScope = context.scope; lastStatus = 200; }
    }
    if (!isActive()) return;
    try {
      await flushLocalUsage();
      const pending = await store.usage(context.scope);
      if (pending.length && isActive()) {
        await api.post('/catalog/usage', { productIds: pending.map(item => item.productId) });
        if (isActive()) await store.acknowledgeUsage(context.scope, pending);
      }
    } catch { /* Durable usage remains queued; the product download already succeeded. */ }
  })().catch(error => {
    if (current(context)) {
      lastError = error?.response?.data?.code ?? error?.message ?? 'Catalog sync failed';
      lastErrorScope = context.scope;
      lastStatus = Number.isInteger(error?.response?.status) && error.response.status >= 100 && error.response.status <= 599 ? error.response.status : null;
      updateDownload({ ...download, scope: context.scope, phase: 'error' });
    }
  })
    .finally(() => { running.delete(key); });
  running.set(key, task);
  return task;
}
/** Downloads after first paint, pauses when backgrounded, retries on reconnect/foreground and every minute. */
export function startCatalogSync(onChange?: () => void) {
  let stopped = false, online = true;
  const active = () => !stopped && online && AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
  const run = () => { if (active()) void runCatalogSync(active, onChange); };
  const startup = setTimeout(run, 1000);
  const interval = setInterval(run, 60_000);
  const network = NetInfo.addEventListener(state => {
    const before = online;
    online = state.isConnected !== false;
    if (online && !before) run();
  });
  const lifecycle = AppState.addEventListener('change', state => { if (state === 'active') run(); else void flushLocalUsage(); });
  return () => { stopped = true; clearTimeout(startup); clearInterval(interval); network(); lifecycle.remove(); void flushLocalUsage(); };
}
export async function catalogDiagnostics(includeBytes = false) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) return { status: 'inactive' as const };
  const safeError = (value: unknown) => {
    const text = String(value ?? '');
    if (!text) return null;
    // Deliberately return fixed categories, never server messages, URLs or SQL.
    if (/CATALOG_RESET_REQUIRED/.test(text)) return 'CATALOG_RESET_REQUIRED';
    if (/SQLITE_FULL|quota|disk is full/i.test(text)) return 'STORAGE_FULL';
    if (/SQLITE|database|storage/i.test(text)) return 'STORAGE_ERROR';
    if (/timeout|timed out/i.test(text)) return 'TIMEOUT';
    if (/network|offline/i.test(text)) return 'NETWORK_ERROR';
    return 'SYNC_ERROR';
  };
  let timer: ReturnType<typeof setTimeout>;
  const read = (async () => {
    const store = await openCatalog();
    const [storage, cursor, complete] = await Promise.all([
      store.stats(context.scope, includeBytes), store.cursor(context.scope), store.isComplete?.(context.scope) ?? Promise.resolve(false),
    ]);
    return { status: 'ready' as const, storage, cursor: /^\d+$/.test(cursor) ? cursor : null, complete };
  })().catch(error => ({ status: 'error' as const, error: safeError(error?.message) }));
  try {
    const result = await Promise.race([read, new Promise<{ status: 'timeout' }>(resolve => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), 2000);
    })]);
    if (!current(context)) return { status: 'inactive' as const };
    const activeDownload = download.scope === context.scope;
    return { ...result, lastError: lastErrorScope === context.scope ? safeError(lastError) : null,
      lastStatus: lastErrorScope === context.scope ? lastStatus : null,
      download: { phase: activeDownload ? download.phase : 'idle', processed: activeDownload ? download.processed : 0,
        initial: activeDownload ? download.initial : false }, lastPageMs: activeDownload ? lastPageMs : null };
  } finally { clearTimeout(timer!); }
}
