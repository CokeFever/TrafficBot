// Shared Supabase-backed cache for TDX access tokens and API responses.
// Prevents hitting TDX's 20 req/min /token rate limit and protects free-tier daily quotas.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';

declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
};

const tdxMissStorage = new AsyncLocalStorage<{ misses: number }>();

export function runWithTdxTracker<T>(fn: (tracker: { misses: number }) => Promise<T>): Promise<T> {
  const tracker = { misses: 0 };
  return tdxMissStorage.run(tracker, () => fn(tracker));
}

// In-memory isolate cache for fast hot hits
const memTokenCache = new Map<string, { token: string; expiresAt: number }>();

let sharedSupabase: SupabaseClient | null = null;
export function getSharedSupabase(): SupabaseClient | null {
  if (sharedSupabase) return sharedSupabase;
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return null;
  sharedSupabase = createClient(url, key);
  return sharedSupabase;
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Get a TDX Access Token with two-tier caching (in-memory + Supabase tdx_cache).
 */
export async function getCachedTdxToken(apiKey: string): Promise<string> {
  const keyHash = await sha256Hex(apiKey);
  const now = Date.now();

  // 1. In-memory cache
  const mem = memTokenCache.get(keyHash);
  if (mem && mem.expiresAt > now + 60_000) {
    return mem.token;
  }

  const cacheKey = `token:${keyHash}`;
  const supabase = getSharedSupabase();

  // 2. Supabase tdx_cache
  if (supabase) {
    try {
      const { data } = await supabase
        .from('tdx_cache')
        .select('payload, expires_at')
        .eq('cache_key', cacheKey)
        .gt('expires_at', new Date(now + 60_000).toISOString())
        .maybeSingle();

      if (data?.payload?.access_token) {
        const expMs = new Date(data.expires_at).getTime();
        memTokenCache.set(keyHash, { token: data.payload.access_token, expiresAt: expMs });
        return data.payload.access_token;
      }
    } catch {
      // Ignore cache read failures (e.g., before migration runs)
    }
  }

  // 3. Fetch fresh token from TDX
  const [clientId, clientSecret] = apiKey.split(':');
  if (!clientId || !clientSecret) {
    throw new Error('Invalid TDX API key format (expected clientId:clientSecret)');
  }

  const tokenUrl =
    'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`TDX auth failed: ${response.status} ${errText.slice(0, 120)}`);
  }

  const tokenData = await response.json();
  const accessToken: string = tokenData.access_token;
  const expiresInSec = Number(tokenData.expires_in) || 86400;
  // Cap cache TTL at 4 hours (14400s) for safety
  const ttlSec = Math.max(300, Math.min(expiresInSec - 300, 14400));
  const expiresAtMs = now + ttlSec * 1000;

  memTokenCache.set(keyHash, { token: accessToken, expiresAt: expiresAtMs });

  if (supabase) {
    try {
      await supabase.from('tdx_cache').upsert({
        cache_key: cacheKey,
        payload: { access_token: accessToken },
        expires_at: new Date(expiresAtMs).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
    } catch {
      // Ignore cache write failures
    }
  }

  return accessToken;
}

/**
 * Cache-through helper for TDX JSON responses.
 */
export async function withTdxCache<T>(
  cacheKey: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  countUpstreamHit = true
): Promise<{ data: T; fromCache: boolean }> {
  const supabase = getSharedSupabase();
  const now = Date.now();

  if (supabase) {
    try {
      const { data } = await supabase
        .from('tdx_cache')
        .select('payload')
        .eq('cache_key', cacheKey)
        .gt('expires_at', new Date(now).toISOString())
        .maybeSingle();

      if (data?.payload !== undefined && data?.payload !== null) {
        return { data: data.payload as T, fromCache: true };
      }
    } catch {
      // Ignore cache read failures
    }
  }

  if (countUpstreamHit) {
    const tracker = tdxMissStorage.getStore();
    if (tracker) tracker.misses += 1;
  }

  const freshData = await fetcher();

  const isNonEmpty =
    freshData !== null &&
    freshData !== undefined &&
    (Array.isArray(freshData)
      ? freshData.length > 0
      : typeof freshData === 'object'
      ? Object.keys(freshData as Record<string, unknown>).length > 0
      : true);

  if (supabase && isNonEmpty) {
    try {
      await supabase.from('tdx_cache').upsert({
        cache_key: cacheKey,
        payload: freshData,
        expires_at: new Date(now + ttlSeconds * 1000).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
    } catch {
      // Ignore cache write failures
    }
  }

  return { data: freshData, fromCache: false };
}
