import { Stack } from 'expo-router';
import { Colors } from '@/constants/theme';
import { useChatRealtime } from '@/features/chat/hooks/use-chats';
import { View } from 'react-native';
import { AccountSecurityNotice } from '@/features/security/account-security-notice';
import { LocalListsBackground } from '@/features/lists/local/sync-status';

export default function AppLayout() {
  // Includes deep-linked threads that never mount the tab navigator.
  useChatRealtime();
  return (
    <View style={{ flex: 1 }}>
    <LocalListsBackground />
    <AccountSecurityNotice />
    <Stack
      screenOptions={{
        headerShown: false,
        animation: 'slide_from_right',
        contentStyle: {
          backgroundColor: Colors.light.background,
        },
      }}
    >
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="list/[id]" />
      <Stack.Screen name="out-of-stock" />
      <Stack.Screen name="add-product" />
      <Stack.Screen
        name="scanner"
        options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom' }}
      />
      <Stack.Screen name="collect" />
      <Stack.Screen name="report-price" />
      <Stack.Screen name="supermarkets" options={{ title: 'My Supermarkets' }} />
      <Stack.Screen name="cache-storage" />
      <Stack.Screen name="employees" />
      <Stack.Screen name="employee/[id]" />
      <Stack.Screen name="employee/list/[listId]" />
      <Stack.Screen name="chat/[id]" />
      <Stack.Screen name="chat/start" />
      <Stack.Screen name="news/[id]" />
      <Stack.Screen name="manage-expiry" />
      <Stack.Screen name="task-management" />
      <Stack.Screen name="fridge-temperature" />
      <Stack.Screen name="cleaning-status" />
      <Stack.Screen name="incident-logs" />
      <Stack.Screen name="age-restriction-records" />
      <Stack.Screen name="certificate-management" />
      <Stack.Screen name="certificate/[id]" />
      <Stack.Screen name="labels/index" />
      <Stack.Screen name="labels/shelf" />
      <Stack.Screen name="labels/reduced" />
      <Stack.Screen name="labels/templates" />
      <Stack.Screen name="labels/template/[id]" />
      <Stack.Screen name="labels/mixed" />
      <Stack.Screen name="labels/runner" />
      <Stack.Screen name="waste-management-record" />
      <Stack.Screen name="supplier-payout-record" />
      <Stack.Screen name="vat-calculator" />
      <Stack.Screen name="profit-calculator" />
      <Stack.Screen name="shift-sheet" />
      <Stack.Screen name="compare-products" />
      <Stack.Screen name="compare/[productId]" />
    </Stack>
    </View>
  );
}
