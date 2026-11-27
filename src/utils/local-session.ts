import { cachedSessionMatches } from './cached-session';

/** Explicitly local dependency surface: startup cannot accidentally await /auth/me. */
export async function readLocalSession<T extends { id: string | number; userType: string }>(storage: {
  migrateLegacyToken(): Promise<void>; getToken(): Promise<string | null>; getUser(): Promise<string | null>;
}): Promise<T | null> {
  await storage.migrateLegacyToken();
  const [token, raw] = await Promise.all([storage.getToken(), storage.getUser()]);
  if (!token || !raw) return null;
  try {
    const user = JSON.parse(raw) as T;
    return cachedSessionMatches(token, user) ? user : null;
  } catch { return null; }
}
