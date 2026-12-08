/*
|--------------------------------------------------------------------------
| REFERENCE-DATA TTL CACHE (Plan D Task 10)
|--------------------------------------------------------------------------
|
| Small in-process 60-second TTL cache for read-heavy reference data
| (colleges, programs, terms, settings). Mutations invalidate their key
| immediately so admins see changes right away.
|
*/

type CacheEntry<T> = { value: T; expiresAt: number };

export class TtlCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly ttlMs: number;

  constructor(ttlMs = 60_000) {
    this.ttlMs = ttlMs;
  }

  async getOrLoad<T>(key: string, loader: () => Promise<T>, now = Date.now()): Promise<T> {
    const existing = this.store.get(key);
    if (existing && existing.expiresAt > now) {
      return existing.value as T;
    }
    const value = await loader();
    this.store.set(key, { value, expiresAt: now + this.ttlMs });
    return value;
  }

  invalidate(prefix?: string): void {
    if (!prefix) {
      this.store.clear();
      return;
    }
    for (const key of this.store.keys()) {
      if (key === prefix || key.startsWith(`${prefix}:`)) {
        this.store.delete(key);
      }
    }
  }
}

export const referenceCache = new TtlCache(60_000);
