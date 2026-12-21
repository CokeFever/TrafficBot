-- MCP v2: Self-service API tokens, anonymous trial rate limiting, and TDX caching
-- Date: 2026-12-21

-- ============================================================================
-- 1. mcp_api_tokens: Personal Bearer tokens bound to user's own TDX API key
-- ============================================================================
CREATE TABLE IF NOT EXISTS mcp_api_tokens (
  token          TEXT PRIMARY KEY,
  tdx_client_id  TEXT NOT NULL,
  tdx_api_key    TEXT NOT NULL, -- "clientId:clientSecret"
  label          TEXT,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  last_used_at   TIMESTAMPTZ DEFAULT NOW(),
  total_requests INTEGER DEFAULT 0,
  revoked        BOOLEAN DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_mcp_api_tokens_client_id ON mcp_api_tokens(tdx_client_id);

-- ============================================================================
-- 2. mcp_trial_usage: Per-IP daily & burst rate limiting for anonymous trial
-- ============================================================================
CREATE TABLE IF NOT EXISTS mcp_trial_usage (
  ip_hash       TEXT NOT NULL,
  usage_date    DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'Asia/Taipei')::DATE,
  daily_count   INTEGER NOT NULL DEFAULT 0,
  minute_window TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', NOW()),
  minute_count  INTEGER NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (ip_hash, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_mcp_trial_usage_date ON mcp_trial_usage(usage_date);

-- ============================================================================
-- 3. tdx_cache: Persistent cache for TDX access tokens & API responses
-- ============================================================================
CREATE TABLE IF NOT EXISTS tdx_cache (
  cache_key  TEXT PRIMARY KEY,
  payload    JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tdx_cache_expires ON tdx_cache(expires_at);

-- ============================================================================
-- Row Level Security: service_role only
-- ============================================================================
ALTER TABLE mcp_api_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_trial_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE tdx_cache ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access to mcp_api_tokens"
  ON mcp_api_tokens FOR ALL TO service_role
  USING (true) WITH CHECK (true);

CREATE POLICY "Service role full access to mcp_trial_usage"
  ON mcp_trial_usage FOR ALL TO service_role
  USING (true) WITH CHECK (true);

CREATE POLICY "Service role full access to tdx_cache"
  ON tdx_cache FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ============================================================================
-- Cleanup helper for expired cache & old trial logs
-- ============================================================================
CREATE OR REPLACE FUNCTION cleanup_mcp_v2_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM tdx_cache WHERE expires_at < NOW();
  DELETE FROM mcp_trial_usage WHERE usage_date < ((NOW() AT TIME ZONE 'Asia/Taipei')::DATE - INTERVAL '7 days');
END;
$$;
