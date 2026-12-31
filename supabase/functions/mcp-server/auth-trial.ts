// Auth & Anonymous Trial Quota Management for TrafficBot MCP v2.
// Supports:
//  1. Personal Bearer Token (issued via https://mcp.ixo.app/traffic using user's own TDX key) -> Unlimited
//  2. Legacy OAuth Token (mcp_oauth_tokens) -> Unlimited
//  3. Anonymous Free Trial (shared TDX_MCP_API_KEY) -> Rate-limited per IP & globally

import { getCachedTdxToken, getSharedSupabase, sha256Hex } from '../_shared/tdx-cache.ts';
import { validateToken } from './oauth.ts';

export const TRIAL_BURST_PER_MIN = 6;
export const TRIAL_DAILY_PER_IP = 30;
export const TRIAL_GLOBAL_DAILY_CAP = 80;
export const TRAFFIC_PORTAL_URL = 'https://mcp.ixo.app/traffic';

export interface McpAuthContext {
  mode: 'personal' | 'trial';
  tdxApiKey: string;
  ipHash?: string;
  tokenLabel?: string;
}

function getClientIp(req?: Request): string {
  const headers = req?.headers;
  if (!headers || typeof headers.get !== 'function') return 'unknown-ip';
  const cfIp = headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const xff = headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown-ip';
}

function getSharedTrialKey(): string {
  return Deno.env.get('TDX_MCP_API_KEY') || Deno.env.get('TDX_TRIAL_API_KEY') || '';
}

function randomHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

let cachedAesKey: CryptoKey | null = null;
async function getAesKey(): Promise<CryptoKey | null> {
  if (cachedAesKey) return cachedAesKey;
  const secret = Deno.env.get('MCP_ENCRYPTION_KEY') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!secret) return null;
  const raw = new TextEncoder().encode(`ixo-traffic-mcp-v1:${secret}`);
  const digest = await crypto.subtle.digest('SHA-256', raw);
  cachedAesKey = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  return cachedAesKey;
}

async function encryptTdxKey(plaintext: string): Promise<string> {
  const key = await getAesKey();
  if (!key) return plaintext;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return `enc:v1:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(cipherBuf))}`;
}

async function decryptTdxKey(stored: string): Promise<{ value: string; wasPlaintext: boolean }> {
  if (!stored.startsWith('enc:v1:')) {
    return { value: stored, wasPlaintext: true };
  }
  const parts = stored.split(':');
  if (parts.length !== 4) throw new Error('Invalid encrypted TDX key format');
  const key = await getAesKey();
  if (!key) throw new Error('Encryption key unavailable');
  const iv = fromBase64Url(parts[2]);
  const cipher = fromBase64Url(parts[3]);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    cipher as unknown as BufferSource
  );
  return { value: new TextDecoder().decode(plainBuf), wasPlaintext: false };
}

/**
 * Resolve auth context from incoming HTTP request.
 * Never throws or blocks anonymous users — falls back to trial mode.
 */
export async function resolveMcpAuth(req?: Request): Promise<McpAuthContext> {
  const authHeader =
    req?.headers?.get?.('Authorization') || req?.headers?.get?.('authorization') || '';
  const bearer = /^Bearer\s+/i.test(authHeader)
    ? authHeader.replace(/^(?:Bearer\s+)+/i, '').trim()
    : '';

  if (bearer) {
    const supabase = getSharedSupabase();
    // 1. Check new self-service personal tokens (ixo_traffic_...)
    if (supabase && bearer.startsWith('ixo_traffic_')) {
      try {
        const { data } = await supabase
          .from('mcp_api_tokens')
          .select('tdx_api_key, label, total_requests, revoked')
          .eq('token', bearer)
          .eq('revoked', false)
          .maybeSingle();

        if (data?.tdx_api_key) {
          const decrypted = await decryptTdxKey(data.tdx_api_key);
          const updatePayload: Record<string, unknown> = {
            last_used_at: new Date().toISOString(),
            total_requests: (data.total_requests || 0) + 1,
          };
          // Transparently migrate legacy plaintext rows to AES-256-GCM
          if (decrypted.wasPlaintext) {
            updatePayload.tdx_api_key = await encryptTdxKey(decrypted.value);
          }

          supabase
            .from('mcp_api_tokens')
            .update(updatePayload)
            .eq('token', bearer)
            .then(() => {});

          return {
            mode: 'personal',
            tdxApiKey: decrypted.value,
            tokenLabel: data.label || undefined,
          };
        }
      } catch (err) {
        console.warn('Error checking mcp_api_tokens:', err);
      }
    }

    // 2. Fallback to legacy OAuth token if present
    try {
      const legacy = await validateToken(bearer);
      if (legacy?.tdxApiKey) {
        return {
          mode: 'personal',
          tdxApiKey: legacy.tdxApiKey,
        };
      }
    } catch {
      // Ignore
    }
  }

  // 3. Anonymous free trial mode
  const ip = getClientIp(req);
  const ipHash = await sha256Hex(ip);
  return {
    mode: 'trial',
    tdxApiKey: getSharedTrialKey(),
    ipHash,
  };
}

/**
 * Check & consume trial quota for anonymous users.
 */
export async function checkAndConsumeTrialQuota(ipHash: string): Promise<{
  allowed: boolean;
  reason?: 'burst_limit' | 'daily_limit' | 'global_limit';
  message?: string;
  remainingDaily?: number;
}> {
  const supabase = getSharedSupabase();
  if (!supabase) {
    return { allowed: true, remainingDaily: TRIAL_DAILY_PER_IP };
  }

  const now = new Date();
  const taipeiDate = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().split('T')[0];
  const currentMinute = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();

  try {
    // Use atomic Postgres RPC (eliminates concurrent read-then-upsert race conditions)
    const { data: rpcRows, error: rpcErr } = await supabase.rpc('check_and_bump_trial_minute', {
      p_ip_hash: ipHash,
      p_usage_date: taipeiDate,
      p_minute_window: currentMinute,
      p_burst_limit: TRIAL_BURST_PER_MIN,
      p_daily_limit: TRIAL_DAILY_PER_IP,
      p_global_cap: TRIAL_GLOBAL_DAILY_CAP,
    });

    if (!rpcErr && Array.isArray(rpcRows) && rpcRows.length > 0) {
      const r = rpcRows[0];
      if (!r.allowed) {
        const msgMap: Record<string, string> = {
          global_limit:
            `全站免費試用總額度今日已達上限（${TRIAL_GLOBAL_DAILY_CAP} 次）。` +
            `請前往 ${TRAFFIC_PORTAL_URL} 綁定您自己的免費 TDX API Key 即可無限使用！`,
          burst_limit:
            `免費試用請求過於頻繁（每分鐘上限 ${TRIAL_BURST_PER_MIN} 次）。` +
            `請稍候 1 分鐘再試，或前往 ${TRAFFIC_PORTAL_URL} 綁定自己的 TDX Key 解除限制。`,
          daily_limit:
            `此 IP 今日免費試用額度已達上限（每日 ${TRIAL_DAILY_PER_IP} 次）。` +
            `請前往 ${TRAFFIC_PORTAL_URL} 貼上您的免費 TDX API Key，即可取得專屬 Token 無限查詢！`,
        };
        return {
          allowed: false,
          reason: r.reason,
          message: msgMap[r.reason] || msgMap.daily_limit,
        };
      }
      return { allowed: true, remainingDaily: r.remaining_daily };
    }

    // Fallback if migration 014 is not yet applied
    const { data: globalRows } = await supabase
      .from('mcp_trial_usage')
      .select('daily_count')
      .eq('usage_date', taipeiDate);

    if (Array.isArray(globalRows)) {
      const globalTotal = globalRows.reduce((sum, r) => sum + (r.daily_count || 0), 0);
      if (globalTotal >= TRIAL_GLOBAL_DAILY_CAP) {
        return {
          allowed: false,
          reason: 'global_limit',
          message:
            `全站免費試用總額度今日已達上限（${TRIAL_GLOBAL_DAILY_CAP} 次）。` +
            `請前往 ${TRAFFIC_PORTAL_URL} 綁定您自己的免費 TDX API Key 即可無限使用！`,
        };
      }
    }

    // 2. Check per-IP usage row
    const { data: row } = await supabase
      .from('mcp_trial_usage')
      .select('daily_count, minute_window, minute_count')
      .eq('ip_hash', ipHash)
      .eq('usage_date', taipeiDate)
      .maybeSingle();

    const prevDaily = row?.daily_count || 0;
    const sameMinute =
      row?.minute_window && new Date(row.minute_window).toISOString() === currentMinute;
    const prevMinute = sameMinute ? row.minute_count || 0 : 0;

    if (prevMinute >= TRIAL_BURST_PER_MIN) {
      return {
        allowed: false,
        reason: 'burst_limit',
        message:
          `免費試用請求過於頻繁（每分鐘上限 ${TRIAL_BURST_PER_MIN} 次）。` +
          `請稍候 1 分鐘再試，或前往 ${TRAFFIC_PORTAL_URL} 綁定自己的 TDX Key 解除限制。`,
      };
    }

    if (prevDaily >= TRIAL_DAILY_PER_IP) {
      return {
        allowed: false,
        reason: 'daily_limit',
        message:
          `此 IP 今日免費試用額度已達上限（每日 ${TRIAL_DAILY_PER_IP} 次）。` +
          `請前往 ${TRAFFIC_PORTAL_URL} 貼上您的免費 TDX API Key，即可取得專屬 Token 無限查詢！`,
      };
    }

    // Always record minute burst hit (even on cache hit)
    const newMinute = prevMinute + 1;
    await supabase.from('mcp_trial_usage').upsert({
      ip_hash: ipHash,
      usage_date: taipeiDate,
      daily_count: prevDaily,
      minute_window: currentMinute,
      minute_count: newMinute,
      updated_at: now.toISOString(),
    });

    return {
      allowed: true,
      remainingDaily: Math.max(0, TRIAL_DAILY_PER_IP - prevDaily),
    };
  } catch (err) {
    // Graceful fallback if migration 013 hasn't been applied yet
    console.warn('Trial quota check skipped due to DB error:', err);
    return { allowed: true, remainingDaily: TRIAL_DAILY_PER_IP };
  }
}

/**
 * Increment daily trial count only when an uncached upstream TDX request was made.
 */
export async function recordTrialUpstreamHit(ipHash: string): Promise<number | undefined> {
  const supabase = getSharedSupabase();
  if (!supabase) return undefined;

  const now = new Date();
  const taipeiDate = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().split('T')[0];
  try {
    const { data: rpcRemaining, error: rpcErr } = await supabase.rpc('bump_trial_daily_count', {
      p_ip_hash: ipHash,
      p_usage_date: taipeiDate,
      p_daily_limit: TRIAL_DAILY_PER_IP,
    });
    if (!rpcErr && typeof rpcRemaining === 'number') {
      return rpcRemaining;
    }

    const { data: row } = await supabase
      .from('mcp_trial_usage')
      .select('daily_count, minute_window, minute_count')
      .eq('ip_hash', ipHash)
      .eq('usage_date', taipeiDate)
      .maybeSingle();

    const newDaily = (row?.daily_count || 0) + 1;
    await supabase.from('mcp_trial_usage').upsert({
      ip_hash: ipHash,
      usage_date: taipeiDate,
      daily_count: newDaily,
      minute_window: row?.minute_window || now.toISOString(),
      minute_count: row?.minute_count || 1,
      updated_at: now.toISOString(),
    });
    return Math.max(0, TRIAL_DAILY_PER_IP - newDaily);
  } catch {
    return undefined;
  }
}

/**
 * Self-service endpoint: validate user's TDX Client ID & Secret and issue a personal Bearer token.
 */
export async function handleBindTdxKey(req: Request): Promise<Response> {
  const corsHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    // Rate limit /api/bind-tdx: max 5 attempts per 5 minutes per IP to protect TDX /token endpoint
    const ipHash = await sha256Hex(getClientIp(req));
    const supabase = getSharedSupabase();
    if (supabase) {
      const rlKey = `bindrl:${ipHash}`;
      const now = Date.now();
      try {
        const { data: rlRow } = await supabase
          .from('tdx_cache')
          .select('payload, expires_at')
          .eq('cache_key', rlKey)
          .gt('expires_at', new Date(now).toISOString())
          .maybeSingle();

        const attempts = Number(rlRow?.payload?.attempts || 0);
        if (attempts >= 5) {
          return new Response(
            JSON.stringify({ ok: false, error: '驗證嘗試過於頻繁，請 5 分鐘後再試' }),
            { status: 429, headers: corsHeaders }
          );
        }
        await supabase.from('tdx_cache').upsert({
          cache_key: rlKey,
          payload: { attempts: attempts + 1 },
          expires_at: rlRow?.expires_at || new Date(now + 5 * 60_000).toISOString(),
          updated_at: new Date(now).toISOString(),
        });
      } catch {
        // Ignore rate-limit store error
      }
    }

    const body = await req.json();
    const clientId = String(body?.client_id || '').trim();
    const clientSecret = String(body?.client_secret || '').trim();
    const label = body?.label ? String(body.label).trim().slice(0, 60) : 'Personal MCP Token';

    if (!clientId || !clientSecret) {
      return new Response(
        JSON.stringify({ ok: false, error: '請填寫完整的 TDX Client ID 與 Client Secret' }),
        { status: 400, headers: corsHeaders }
      );
    }

    const tdxApiKey = `${clientId}:${clientSecret}`;

    // Verify credentials against real TDX OAuth endpoint
    try {
      await getCachedTdxToken(tdxApiKey);
    } catch (err) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: 'TDX 金鑰驗證失敗，請確認 Client ID 與 Client Secret 是否正確',
          detail: err instanceof Error ? err.message : String(err),
        }),
        { status: 400, headers: corsHeaders }
      );
    }

    if (!supabase) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Server database unavailable' }),
        { status: 500, headers: corsHeaders }
      );
    }

    const token = `ixo_traffic_${randomHex(24)}`;
    const encryptedTdxKey = await encryptTdxKey(tdxApiKey);
    const { error } = await supabase.from('mcp_api_tokens').insert({
      token,
      tdx_client_id: clientId,
      tdx_api_key: encryptedTdxKey,
      label,
    });

    if (error) {
      console.error('Failed to save mcp_api_tokens:', error);
      return new Response(
        JSON.stringify({ ok: false, error: '無法儲存 Token，請稍後再試' }),
        { status: 500, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        token,
        mcp_url: 'https://mcp.ixo.app/traffic/mcp',
        auth_header: `Bearer ${token}`,
      }),
      { status: 201, headers: corsHeaders }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid JSON body' }),
      { status: 400, headers: corsHeaders }
    );
  }
}
