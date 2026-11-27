// Request scope is captured before asynchronous token reads. Switching never mutates a request in flight.
let scope: string | null = null;
let generation = 0;
let writes = 0;
const listeners = new Set<() => void>();
export const subscribeSupermarketScope = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getSupermarketScope = () => ({ id: scope, generation });
export const setSupermarketScope = (id: string | null) => { scope = id; generation += 1; listeners.forEach(listener => listener()); };
export const beginScopedWrite = () => { writes += 1; };
export const endScopedWrite = () => { writes = Math.max(0, writes - 1); };
export const hasScopedWrites = () => writes > 0;
