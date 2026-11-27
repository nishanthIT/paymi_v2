import type { CatalogPage, CatalogStore } from './catalog-model';
/** Caller controls app lifecycle/network/scope. Every page and its cursor commit together. */
export async function syncCatalog(input: {
  store: CatalogStore; scope: string; active: () => boolean;
  fetch: (cursor: string) => Promise<CatalogPage>;
  onPage?: (page: CatalogPage, elapsedMs: number) => void;
  yield?: () => Promise<void>;
}) {
  while (input.active()) {
    const cursor = await input.store.cursor(input.scope);
    if (!input.active()) break;
    const started = performance.now();
    const page = await input.fetch(cursor);
    if (!input.active()) break;
    await input.store.apply(input.scope, cursor, page);
    input.onPage?.(page, performance.now() - started);
    if (!page.hasMore) break;
    await (input.yield ?? (() => new Promise(resolve => setTimeout(resolve, 40))))();
  }
}
