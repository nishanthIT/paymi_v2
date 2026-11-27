import { useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '@/contexts/AuthContext';
import api from '@/services/api';

type SecurityStatus = { blocked: boolean; reason?: string; warningId?: string; warningCount: number; warningMessage?: string; warningAcknowledged: boolean; restrictedUntil?: string };
export function AccountSecurityNotice() {
  const { user, isAuthenticated } = useAuth();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const status = useQuery<SecurityStatus>({
    queryKey: ['account-security', user?.userType, user?.id],
    queryFn: async () => (await api.get('/security/status')).data,
    enabled: isAuthenticated && user?.userType !== 'ADMIN', refetchInterval: 60000, retry: false,
  });
  const state = status.data;
  if (!isAuthenticated || !state || (!state.blocked && !state.restrictedUntil && (!state.warningId || state.warningAcknowledged))) return null;
  async function acknowledge() {
    setBusy(true); setError('');
    try { await api.post(`/security/warnings/${encodeURIComponent(state!.warningId!)}/acknowledge`); await status.refetch(); }
    catch { setError('Unable to acknowledge. Please retry.'); }
    finally { setBusy(false); }
  }
  return <SafeAreaView edges={['top']} style={{ backgroundColor: '#fff7df' }}><View style={styles.notice} accessibilityLiveRegion="polite">
    <Text style={styles.title}>{state.blocked ? 'Protected data access needs review' : `Account security notice · warning ${state.warningCount}`}</Text>
    <Text style={styles.text}>{state.blocked ? state.reason : state.warningMessage}</Text>
    {state.restrictedUntil && <Text style={styles.text}>Temporary limits until {new Date(state.restrictedUntil).toLocaleString()}.</Text>}
    <View style={styles.actions}>
      <Pressable accessibilityRole="link" onPress={() => { void Linking.openURL('mailto:support@paymi.co.uk?subject=Account%20security%20review').catch(() => setError('Email support@paymi.co.uk to request a review.')); }}><Text style={styles.link}>Request a review</Text></Pressable>
      {!state.blocked && state.warningId && !state.warningAcknowledged && <Pressable accessibilityRole="button" disabled={busy} onPress={acknowledge}><Text style={styles.link}>{busy ? 'Saving…' : 'I understand'}</Text></Pressable>}
    </View>
    {!!error && <Text style={styles.text}>{error}</Text>}
  </View></SafeAreaView>;
}
const styles = StyleSheet.create({
  notice: { backgroundColor: '#fff7df', borderColor: '#e8c568', borderWidth: 1, padding: 12, gap: 5 },
  title: { color: '#634311', fontWeight: '700', fontSize: 14 }, text: { color: '#634311', fontSize: 13 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 18, paddingVertical: 6 }, link: { color: '#634311', fontWeight: '600', textDecorationLine: 'underline' },
});
