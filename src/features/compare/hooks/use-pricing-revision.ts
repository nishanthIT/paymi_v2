import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '@/services/api';

/** Refresh active customer views after supplier synchronization, including on
 * reconnect. Only a revision number is polled; price histories stay server-side. */
export function usePricingRevision(enabled: boolean) {
  const client = useQueryClient();
  const previous = useRef<string | null>(null);
  const query = useQuery({
    queryKey: ['supplier-pricing-revision'], enabled,
    queryFn: async () => String((await api.get('/products/pricing-revision')).data.revision),
    refetchInterval: enabled ? 15000 : false, refetchIntervalInBackground: false,
    refetchOnReconnect: 'always', refetchOnWindowFocus: 'always', staleTime: 0, retry: false,
  });
  useEffect(() => {
    if (!enabled) { previous.current = null; return; }
    if (query.data == null) return;
    if (previous.current !== query.data) {
      previous.current = query.data;
      // Includes persisted list/search/compare views restored after an offline
      // interval. Exclude this revision query to avoid a refetch feedback loop.
      void client.invalidateQueries({ predicate: item =>
        ['product-search', 'product-comparison', 'compare', 'list', 'lists', 'out-of-stock'].includes(String(item.queryKey[0])) });
    }
  }, [client, enabled, query.data]);
}
