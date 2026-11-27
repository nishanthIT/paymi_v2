import { useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import { onlineManager } from '@tanstack/react-query';
import { getActiveListReplica, getListSyncVersion, refreshLocalListSession, subscribeListSync } from './runtime';
import type { ListOperation } from './model';

/** Mount in the authenticated shell; timers are foreground only and never gate navigation. */
export function LocalListsBackground() {
  useEffect(() => {
    let busy = false;
    const sync = () => {
      if (busy || AppState.currentState === 'background' || !onlineManager.isOnline()) return;
      busy = true;
      void refreshLocalListSession().catch(() => {}).finally(() => { busy = false; });
    };
    const initial = setTimeout(sync, 1000);
    const interval = setInterval(sync, 30000);
    const unsubscribe = onlineManager.subscribe(online => { if (online) sync(); });
    const state = AppState.addEventListener('change', value => { if (value === 'active') sync(); });
    return () => { clearTimeout(initial); clearInterval(interval); unsubscribe(); state.remove(); };
  }, []);
  return null;
}
/** Only actionable saved-edit issues belong in the lists screen; routine sync stays silent. */
export function ListSyncIssues() {
  const version = useSyncExternalStore(subscribeListSync, getListSyncVersion, getListSyncVersion);
  const [pending, setPending] = useState<ListOperation[]>([]);
  const [legacy, setLegacy] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void getActiveListReplica().then(async replica => {
      const [operations, old] = await Promise.all([replica.operations(), replica.store.read(replica.scope, 'legacy-paused')]);
      if (active) { setPending(operations); setLegacy(old?.length || 0); }
    }).catch(() => { if (active) { setPending([]); setLegacy(0); } });
    return () => { active = false; };
  }, [version]);
  const conflict = pending.find(item => item.status === 'conflict');
  if (!conflict && !legacy) return null;
  const action = async (discard = false) => {
    try {
      const replica = await getActiveListReplica();
      if (conflict) { if (discard) await replica.discard(conflict.operationId); else await replica.retry(conflict.operationId); }
      await refreshLocalListSession();
      setMessage('');
    } catch (error: any) { setMessage(error.message); }
  };
  return <View style={{ backgroundColor: '#fff5da', paddingHorizontal: 16, paddingVertical: 10, marginBottom: 12, borderRadius: 12 }}>
    {!!conflict && <Text style={{ color: '#473919', fontSize: 12 }}>Saved change needs review: {conflict.error}</Text>}
    {!!legacy && <Text style={{ color: '#473919', fontSize: 12 }}>{legacy} older unsynced change(s) are preserved on this device. Contact support to review their original status before replaying.</Text>}
    {!!message && <Text style={{ color: '#8b2727' }}>{message}</Text>}
    {!!conflict && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 20, marginTop: 6 }}>
      <Pressable accessibilityRole="button" onPress={() => void action()}><Text style={{ color: '#16559e' }}>Retry sync</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => void action(true)}><Text style={{ color: '#8b2727' }}>Discard rejected change</Text></Pressable>
    </View>}
  </View>;
}
