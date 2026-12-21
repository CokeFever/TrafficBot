-- Atomic trial rate-limit & quota RPC functions for mcp_trial_usage
-- Eliminates read-then-upsert race conditions under concurrent requests.

CREATE OR REPLACE FUNCTION check_and_bump_trial_minute(
  p_ip_hash TEXT,
  p_usage_date DATE,
  p_minute_window TIMESTAMPTZ,
  p_burst_limit INTEGER,
  p_daily_limit INTEGER,
  p_global_cap INTEGER
)
RETURNS TABLE(allowed BOOLEAN, reason TEXT, remaining_daily INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_global_total INTEGER;
  v_daily INTEGER;
  v_minute_count INTEGER;
BEGIN
  -- 1. Check global anonymous daily cap
  SELECT COALESCE(SUM(daily_count), 0) INTO v_global_total
  FROM mcp_trial_usage
  WHERE usage_date = p_usage_date;

  IF v_global_total >= p_global_cap THEN
    RETURN QUERY SELECT FALSE, 'global_limit'::TEXT, 0;
    RETURN;
  END IF;

  -- 2. Atomic upsert for minute window
  INSERT INTO mcp_trial_usage (ip_hash, usage_date, daily_count, minute_window, minute_count, updated_at)
  VALUES (p_ip_hash, p_usage_date, 0, p_minute_window, 1, NOW())
  ON CONFLICT (ip_hash, usage_date) DO UPDATE
  SET
    minute_count = CASE
      WHEN mcp_trial_usage.minute_window = p_minute_window THEN mcp_trial_usage.minute_count + 1
      ELSE 1
    END,
    minute_window = p_minute_window,
    updated_at = NOW()
  RETURNING mcp_trial_usage.daily_count, mcp_trial_usage.minute_count
  INTO v_daily, v_minute_count;

  IF v_minute_count > p_burst_limit THEN
    RETURN QUERY SELECT FALSE, 'burst_limit'::TEXT, GREATEST(0, p_daily_limit - v_daily);
    RETURN;
  END IF;

  IF v_daily >= p_daily_limit THEN
    RETURN QUERY SELECT FALSE, 'daily_limit'::TEXT, 0;
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, GREATEST(0, p_daily_limit - v_daily);
END;
$$;

CREATE OR REPLACE FUNCTION bump_trial_daily_count(
  p_ip_hash TEXT,
  p_usage_date DATE,
  p_daily_limit INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new_daily INTEGER;
BEGIN
  INSERT INTO mcp_trial_usage (ip_hash, usage_date, daily_count, minute_window, minute_count, updated_at)
  VALUES (p_ip_hash, p_usage_date, 1, date_trunc('minute', NOW()), 1, NOW())
  ON CONFLICT (ip_hash, usage_date) DO UPDATE
  SET
    daily_count = mcp_trial_usage.daily_count + 1,
    updated_at = NOW()
  RETURNING daily_count INTO v_new_daily;

  RETURN GREATEST(0, p_daily_limit - v_new_daily);
END;
$$;

REVOKE ALL ON FUNCTION check_and_bump_trial_minute(TEXT, DATE, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION check_and_bump_trial_minute(TEXT, DATE, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION bump_trial_daily_count(TEXT, DATE, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bump_trial_daily_count(TEXT, DATE, INTEGER) TO service_role;
