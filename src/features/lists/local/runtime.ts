import { onlineManager, type QueryClient } from '@tanstack/react-query';
import api from '@/services/api';
import { recordProductUse } from '@/features/products/catalog-runtime';
import { getListReplicaStore } from './persistent-store';
import { ListReplica } from './replica';
import { detailKey, type ListOperationKind } from './model';
import { listKeys } from '../keys';

interface Session { scope: string; client: QueryClient; replica: Promise<ListReplica>; active: boolean; publishing: boolean; publishAgain?: boolean; timer?: ReturnType<typeof setTimeout> }
let current: Session | null = null;
const listeners = new Set<() => void>();
let version = 0;
export const subscribeListSync = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getListSyncVersion = () => version;
const emit = () => { version += 1; listeners.forEach(listener => listener()); };
function schedule(session: Session, delay = 250) {
  if (!session.active || session.timer) return;
  session.timer = setTimeout(() => {
    session.timer = undefined;
    if (!session.active || !onlineManager.isOnline()) return;
    void session.replica.then(async replica => {
      const first = (await replica.operations())[0];
      if (!first || first.status === 'conflict') return;
      if (first.attempts && delay < 1000) { schedule(session, Math.min(60000, 1000 * 2 ** Math.min(first.attempts, 6)) + Math.round(Math.random() * 500)); return; }
      await replica.flush();
    }).catch(emit);
  }, delay);
}
async function publish(session: Session) {
  if (!session.active) return;
  if (session.publishing) { session.publishAgain = true; return; }
  session.publishing = true;
  try {
    const replica = await session.replica;
    const overview = await replica.overview();
    if (!session.active) return;
    if (overview) session.client.setQueryData(listKeys.all, overview);
    const queries = session.client.getQueryCache().getAll();
    for (const query of queries) {
      const id = query.queryKey[0] === 'list' ? String(query.queryKey[1]) : query.queryKey[0] === 'lists' && query.queryKey[1] === 'out-of-stock' ? 'out-of-stock' : null;
      if (!id) continue;
      const detail = await replica.detail(id);
      if (!session.active) return;
      if (detail) session.client.setQueryData(query.queryKey, detail);
      else if (query.state.data) session.client.setQueryData(query.queryKey, null);
    }
  } finally {
    session.publishing = false; emit();
    if (session.publishAgain) { session.publishAgain = false; void publish(session).catch(emit); }
  }
}
/** Bind before child queries mount. Each callback retains its original identity and shop. */
export function activateLocalLists(scope: string, client: QueryClient) {
  if (current?.scope === scope && current.client === client) return;
  if (current) { current.active = false; if (current.timer) clearTimeout(current.timer); }
  current = null;
  if (scope === 'signed-out') { emit(); return; }
  const session = { scope, client, active: true, publishing: false } as Session;
  session.replica = getListReplicaStore().then(store => new ListReplica(scope, store, {
    overview: async () => (await api.get('/lists')).data.lists || [],
    detail: async id => (await api.get(`/lists/${encodeURIComponent(id)}`)).data,
    apply: async operation => (await api.post('/lists/sync/operations', operation)).data,
  }, () => { void publish(session).catch(emit); schedule(session); }, () => session.active));
  current = session;
  // SQLite hydration is independent of the legacy query JSON restore.
  void publish(session).catch(emit);
  emit();
}
export function deactivateLocalLists(scope: string) {
  if (current?.scope === scope) { current.active = false; if (current.timer) clearTimeout(current.timer); current = null; emit(); }
}
export async function getActiveListReplica() {
  const session = current;
  if (!session?.active) throw new Error('Sign in and select a shop to open your saved lists.');
  const replica = await session.replica;
  if (!session.active) throw new Error('Your shop changed. Open the list again.');
  return replica;
}
export async function readLocalLists() {
  const replica = await getActiveListReplica();
  const local = await replica.overview();
  if (local) return local;
  if (!onlineManager.isOnline()) return [];
  await replica.refresh();
  return await replica.overview() || [];
}
export async function readLocalList(id: string) {
  const replica = await getActiveListReplica();
  const local = await replica.detail(id);
  if (local) return local;
  if (!onlineManager.isOnline()) throw new Error('This list has not been downloaded yet. Connect once to save it on this device.');
  await replica.refresh(id);
  const detail = await replica.detail(id);
  if (!detail) throw new Error('This list is no longer available.');
  return detail;
}
export async function queueListOperation(kind: ListOperationKind, input: Record<string, any>) {
  const replica = await getActiveListReplica();
  const result = await replica.enqueue(kind, input);
  if (input.productId) recordProductUse(input.productId);
  else if (input.preview?.product?.id) recordProductUse(input.preview.product.id);
  else if (input.listProductId) { const row = (await replica.detail(input.listId))?.products.find(item => item.id === input.listProductId); if (row) recordProductUse(row.productId); }
  return result;
}
/** Existing persisted list mutations predate idempotency. Retain them for explicit review, never auto-send twice. */
export async function initializeLocalListSession() {
  const session = current;
  if (!session) return;
  const replica = await session.replica;
  const mutations = session.client.getMutationCache().getAll().filter(item => item.options.mutationKey?.[0] === 'lists' && item.state.isPaused);
  if (mutations.length) {
    const saved = await replica.store.read(session.scope, 'legacy-paused') || [];
    const entries = mutations.map(item => ({ key: item.options.mutationKey, variables: item.state.variables, submittedAt: item.state.submittedAt }));
    await replica.store.commit(session.scope, { documents: [{ key: 'legacy-paused', value: [...saved, ...entries.filter(entry => !saved.some((existing: any) => JSON.stringify(existing) === JSON.stringify(entry)))] }] });
    for (const mutation of mutations) session.client.getMutationCache().remove(mutation);
  } else {
    const documents = session.client.getQueryCache().getAll().flatMap(query => {
      if (!query.state.data) return [];
      if (query.queryKey.length === 1 && query.queryKey[0] === 'lists') return [{ key: 'overview', value: query.state.data }];
      if (query.queryKey[0] === 'list') return [{ key: detailKey(String(query.queryKey[1])), value: query.state.data }];
      return [];
    });
    await replica.seed(documents);
  }
  await publish(session);
  schedule(session, 750);
}
export async function refreshLocalListSession() {
  const session = current;
  if (!session?.active || !onlineManager.isOnline()) return;
  const replica = await session.replica;
  await replica.flush();
  if (!session.active) return;
  await replica.refresh();
  // Prefetch every accessible list into durable storage, one bounded request at a time.
  for (const list of await replica.overview() || []) {
    if (!session.active || !onlineManager.isOnline()) return;
    const local = await replica.detail(list.id);
    const observed = session.client.getQueryCache().find({ queryKey: listKeys.detail(list.id), exact: true })?.getObserversCount();
    if (!local || local.updatedAt !== list.updatedAt || observed) {
      await replica.refresh(list.id).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
}

/** Explicit refresh and socket events update SQLite, then publish to every mounted local view. */
export async function refreshLocalListsFromServer(listId?: string) {
  const replica = await getActiveListReplica();
  if (!onlineManager.isOnline()) return;
  await replica.refresh(listId);
  if (listId) await replica.refresh();
}
