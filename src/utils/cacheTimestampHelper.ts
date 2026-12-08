import { auth } from '../firebase/config';

const CACHE_KEY_PREFIX = 'app_cached_';

interface ScopedCacheEnvelope<T> {
  uid: string;
  savedAt: number;
  data: T;
}

interface ScopedTimestampEnvelope {
  uid: string;
  ts: number;
}

const getStorage = (): Storage | null => {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access restrictions
  }
  return null;
};

export const resolveActiveCacheUid = (explicitUid?: string | null): string => {
  if (explicitUid && explicitUid.trim()) return explicitUid.trim();
  const currentUid = auth?.currentUser?.uid;
  return currentUid && currentUid.trim() ? currentUid.trim() : 'anon';
};

export const readScopedCache = <T>(
  key: string,
  ttlMs: number,
  explicitUid?: string | null
): T | null => {
  const storage = getStorage();
  if (!storage) return null;
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return null;

  try {
    const raw = storage.getItem(`${CACHE_KEY_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ScopedCacheEnvelope<T>;
    if (!parsed || typeof parsed.savedAt !== 'number' || parsed.uid !== uid) {
      return null;
    }
    if (Date.now() - parsed.savedAt >= ttlMs) {
      return null;
    }
    return parsed.data ?? null;
  } catch {
    return null;
  }
};

export const writeScopedCache = <T>(
  key: string,
  data: T,
  explicitUid?: string | null
): void => {
  const storage = getStorage();
  if (!storage) return;
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return;

  try {
    const envelope: ScopedCacheEnvelope<T> = {
      uid,
      savedAt: Date.now(),
      data,
    };
    storage.setItem(`${CACHE_KEY_PREFIX}${key}`, JSON.stringify(envelope));
  } catch {
    // Ignore quota exceeded errors
  }
};

export const clearScopedCache = (keyPrefixOrExact: string): void => {
  const storage = getStorage();
  if (!storage) return;
  const fullPrefix = `${CACHE_KEY_PREFIX}${keyPrefixOrExact}`;
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && (k === fullPrefix || k.startsWith(fullPrefix))) {
        keysToDelete.push(k);
      }
    }
    keysToDelete.forEach((k) => storage.removeItem(k));
  } catch {
    // Ignore
  }
};

export const readScopedTimestamp = (
  key: string,
  explicitUid?: string | null
): number => {
  const storage = getStorage();
  if (!storage) return 0;
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return 0;

  try {
    const raw = storage.getItem(`${CACHE_KEY_PREFIX}${key}`);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as ScopedTimestampEnvelope;
    if (!parsed || typeof parsed.ts !== 'number' || parsed.uid !== uid) {
      return 0;
    }
    return parsed.ts;
  } catch {
    return 0;
  }
};

export const writeScopedTimestamp = (
  key: string,
  ts: number = Date.now(),
  explicitUid?: string | null
): void => {
  const storage = getStorage();
  if (!storage) return;
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return;

  try {
    const envelope: ScopedTimestampEnvelope = {
      uid,
      ts,
    };
    storage.setItem(`${CACHE_KEY_PREFIX}${key}`, JSON.stringify(envelope));
  } catch {
    // Ignore
  }
};

export const readScopedTimestampMap = (
  key: string,
  explicitUid?: string | null
): Record<string, number> => {
  const storage = getStorage();
  if (!storage) return {};
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return {};

  try {
    const raw = storage.getItem(`${CACHE_KEY_PREFIX}${key}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { uid?: string; map?: Record<string, number> };
    if (!parsed || parsed.uid !== uid || !parsed.map || typeof parsed.map !== 'object') {
      return {};
    }
    return parsed.map;
  } catch {
    return {};
  }
};

export const writeScopedTimestampMap = (
  key: string,
  mapObj: Record<string, number>,
  explicitUid?: string | null
): void => {
  const storage = getStorage();
  if (!storage) return;
  const uid = resolveActiveCacheUid(explicitUid);
  if (uid === 'anon') return;

  try {
    storage.setItem(
      `${CACHE_KEY_PREFIX}${key}`,
      JSON.stringify({ uid, map: mapObj })
    );
  } catch {
    // Ignore
  }
};
