import { useMutation, useQuery } from '@tanstack/react-query';
import * as listApi from '../api';
import { refreshLocalListsFromServer } from '../local/runtime';
import { listKeys } from '../keys';

export function useLists() {
  const query = useQuery({ queryKey: listKeys.all, queryFn: listApi.fetchLists, networkMode: 'always' });
  return { ...query, refetch: async (...args: Parameters<typeof query.refetch>) => { await refreshLocalListsFromServer().catch(() => {}); return query.refetch(...args); } };
}
// A mutation succeeds after its local transaction commits. Reconnection/retries belong to the outbox.
export function useCreateList() { return useMutation({ mutationKey: ['lists', 'create'], mutationFn: listApi.createList, networkMode: 'always', retry: false }); }
export function useDeleteList() { return useMutation({ mutationKey: ['lists', 'delete'], mutationFn: listApi.deleteList, networkMode: 'always', retry: false }); }
export function useTrackList() { return useMutation({ mutationKey: ['lists', 'track'], mutationFn: listApi.trackList, networkMode: 'always', retry: false }); }
export function useUntrackList() { return useMutation({ mutationKey: ['lists', 'untrack'], mutationFn: listApi.untrackList, networkMode: 'always', retry: false }); }
export function useRenameList() { return useMutation({ mutationKey: ['lists', 'rename'], mutationFn: listApi.renameList, networkMode: 'always', retry: false }); }
