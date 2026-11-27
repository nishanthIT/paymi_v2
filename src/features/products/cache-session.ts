import { cachedSessionMatches } from '../../utils/cached-session';

let session: { identity: string; expiresAt: number } | null = null;
let generation = 0;
/** Only an authenticated/restored session may activate its own identity cache. No token retained. */
export function setProductCacheSession(user: { id: string | number; userType: string } | null, token: string | null) {
  generation += 1;
  session = null;
  if (!user || !token || !cachedSessionMatches(token, user)) return;
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
    session = { identity: JSON.stringify([user.userType, String(user.id)]), expiresAt: claims.exp * 1000 };
  } catch { /* invalid session cannot read cached products */ }
}
export function getProductCacheContext(shop: { id: string | null; generation: number }) {
  return session ? {
    scope: JSON.stringify([session.identity, shop.id]),
    generation: generation + shop.generation,
    expiresAt: session.expiresAt,
  } : null;
}
