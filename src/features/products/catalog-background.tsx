import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { startCatalogSync, subscribeCatalogChanges } from './catalog-runtime';
import { resetProductCacheMemory } from './product-cache';

export function CatalogBackground({ enabled }: { enabled: boolean }) {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeCatalogChanges(() => {
      resetProductCacheMemory();
      // Coalesce a large initial import instead of re-rendering after every page.
      if (!timer) timer = setTimeout(() => {
        timer = null;
        void client.invalidateQueries({ queryKey: ['product-search'] });
      }, 2000);
    });
    const stop = startCatalogSync();
    return () => { stop(); unsubscribe(); if (timer) clearTimeout(timer); };
  }, [enabled, client]);
  return null;
}
