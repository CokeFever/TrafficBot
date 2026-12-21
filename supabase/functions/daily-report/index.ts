import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';

const ADMIN_CHAT_ID = '57881522';

// The URL Telegram must point at for the bot to receive updates.
function expectedWebhookUrl(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/$/, '')}/functions/v1/telegram-webhook`;
}

// Check the Telegram webhook registration and, if it is missing or pointing
// at the wrong URL, re-register it automatically. Returns a short human
// readable status line to embed in the daily report / health response.
//
// This is the self-healing guard for the failure we hit on 2026-10-16: a
// cleared webhook (url: "") silently killed every bot command for weeks while
// the daily report kept saying "正常運行中". Now the daily cron (and a
// post-deploy ping) will detect and repair a dropped webhook within a day.
async function checkAndRepairWebhook(botToken: string, supabaseUrl: string): Promise<string> {
  const expected = expectedWebhookUrl(supabaseUrl);
  try {
    const infoResp = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
    const info = await infoResp.json();
    const current: string = info?.result?.url ?? '';
    const pending: number = info?.result?.pending_update_count ?? 0;
    const lastError: string | undefined = info?.result?.last_error_message;

    if (current === expected) {
      let line = '🔗 Webhook：正常';
      if (pending > 0) line += `（待處理 ${pending} 則）`;
      if (lastError) line += `\n   ⚠️ Telegram 最近回報錯誤：${lastError}`;
      return line;
    }

    // Webhook missing or wrong — repair it.
    console.warn(`Webhook drift detected. current="${current}" expected="${expected}". Re-registering.`);
    const setResp = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: expected,
        allowed_updates: ['message', 'callback_query'],
      }),
    });
    const setResult = await setResp.json();

    if (setResult?.ok) {
      const was = current === '' ? '（原本為空）' : `（原本指向 ${current}）`;
      return `🔧 Webhook：偵測到遺失並已自動修復 ✅ ${was}`;
    }
    return `🔴 Webhook：偵測到異常但自動修復失敗，請手動重設。Telegram 回應：${JSON.stringify(setResult)}`;
  } catch (error) {
    console.error('Webhook health check failed:', error);
    return `🔴 Webhook：健康檢查失敗（${String(error)}）`;
  }
}

Deno.serve(async (req) => {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') || '';
    const botToken = Deno.env.get('TELEGRAM_BOT_TOKEN')!;

    // Require Supabase anon or service_role bearer token to prevent external spam triggers
    const authHeader = req.headers.get('Authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || (token !== supabaseKey && (!anonKey || token !== anonKey))) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // Lightweight mode: ?mode=healthcheck only verifies/repairs the Telegram
    // webhook and returns, without generating the full daily report. The CI
    // deploy workflow calls this right after a successful deploy so a dropped
    // webhook is restored immediately instead of waiting for the next cron.
    const mode = new URL(req.url).searchParams.get('mode');
    if (mode === 'healthcheck') {
      const webhookStatus = await checkAndRepairWebhook(botToken, supabaseUrl);
      console.log('Healthcheck:', webhookStatus);
      return new Response(JSON.stringify({ success: true, mode: 'healthcheck', webhookStatus }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Calculate yesterday's date range (UTC+8)
    const now = new Date();
    const taiwanOffset = 8 * 60 * 60 * 1000;
    const taiwanNow = new Date(now.getTime() + taiwanOffset);
    
    const yesterday = new Date(taiwanNow);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    
    // Yesterday 00:00:00 ~ 23:59:59 in UTC
    const startOfDay = new Date(`${yesterdayStr}T00:00:00+08:00`).toISOString();
    const endOfDay = new Date(`${yesterdayStr}T23:59:59+08:00`).toISOString();

    console.log(`Generating MCP report for: ${yesterdayStr} (${startOfDay} ~ ${endOfDay})`);

    // 1. Live MCP Endpoint Health Check (https://mcp.ixo.app/traffic/mcp)
    let mcpHealthLine = '🟢 MCP 端點：正常';
    try {
      const mcpStart = Date.now();
      const mcpRes = await fetch('https://mcp.ixo.app/traffic/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'daily-healthcheck', version: '1.0' },
          },
        }),
      });
      const elapsedMs = Date.now() - mcpStart;
      const sid = mcpRes.headers.get('mcp-session-id');
      if (mcpRes.ok && sid) {
        mcpHealthLine = `🟢 MCP 端點：正常 (${mcpRes.status}, ${elapsedMs}ms)`;
      } else {
        mcpHealthLine = `🔴 MCP 端點：異常 (HTTP ${mcpRes.status}, sid=${sid ? 'ok' : 'missing'})`;
      }
    } catch (e) {
      mcpHealthLine = `🔴 MCP 端點：連線失敗（${String(e)}）`;
    }

    // 2. Yesterday's MCP tool usage from query_logs (query_type LIKE 'mcp:%')
    const { data: yesterdayMcpLogs } = await supabase
      .from('query_logs')
      .select('user_id, query_type, is_trial')
      .like('query_type', 'mcp:%')
      .gte('created_at', startOfDay)
      .lte('created_at', endOfDay);

    const mcpTotal = yesterdayMcpLogs?.length || 0;
    const countTool = (name: string) =>
      yesterdayMcpLogs?.filter((l: any) => l.query_type === `mcp:${name}`).length || 0;
    const mcpUniqueActors = new Set(yesterdayMcpLogs?.map((l: any) => l.user_id) || []).size;
    const mcpTrialCalls = yesterdayMcpLogs?.filter((l: any) => l.is_trial).length || 0;
    const mcpPersonalCalls = yesterdayMcpLogs?.filter((l: any) => !l.is_trial).length || 0;

    // 3. Yesterday's uncached anonymous trial TDX upstream hits (mcp_trial_usage)
    const { data: trialRows } = await supabase
      .from('mcp_trial_usage')
      .select('ip_hash, daily_count')
      .eq('usage_date', yesterdayStr);

    const trialIpCount = trialRows?.length || 0;
    const trialUpstreamHits = trialRows?.reduce((sum: number, r: any) => sum + (r.daily_count || 0), 0) || 0;

    // 4. Bound personal Bearer tokens (mcp_api_tokens) & active cache entries (tdx_cache)
    const { count: totalBoundTokens } = await supabase
      .from('mcp_api_tokens')
      .select('*', { count: 'exact', head: true })
      .eq('revoked', false);

    const { count: activeCacheCount } = await supabase
      .from('tdx_cache')
      .select('*', { count: 'exact', head: true })
      .gt('expires_at', now.toISOString());

    // 5. Legacy Telegram webhook status (kept until 2027/02/27 bot sunset)
    const webhookStatus = await checkAndRepairWebhook(botToken, supabaseUrl);

    // Build MCP-focused daily report
    const report = `
📊 ixo.app Traffic MCP 每日報表
━━━━━━━━━━━━━━━━
📅 統計日期：${yesterdayStr}

📈 昨日 MCP 用量：
• 總工具呼叫：${mcpTotal} 次（活躍來源：${mcpUniqueActors} 個）
• 免費試用呼叫：${mcpTrialCalls} 次 / 個人 Token：${mcpPersonalCalls} 次
• find_parking：${countTool('find_parking')} 次
• check_parking_lot：${countTool('check_parking_lot')} 次
• find_bikeshare：${countTool('find_bikeshare')} 次
• query_traffic：${countTool('query_traffic')} 次
• query_freeway：${countTool('query_freeway')} 次

🛡️ 配額與快取狀態：
• 昨日匿名試用實打 TDX：${trialUpstreamHits}/80 次（${trialIpCount} 個來源 IP）
• 已綁定個人 Token：${totalBoundTokens || 0} 組
• 目前有效快取：${activeCacheCount || 0} 筆

🏥 系統健康檢查：
${mcpHealthLine}
${webhookStatus}（Bot 預計 2027/02/27 下線）
━━━━━━━━━━━━━━━━
    `.trim();

    // Send report to admin via Telegram
    const telegramUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const telegramResponse = await fetch(telegramUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: ADMIN_CHAT_ID,
        text: report,
        disable_web_page_preview: true,
      }),
    });

    if (!telegramResponse.ok) {
      const error = await telegramResponse.text();
      console.error('Failed to send Telegram message:', error);
      return new Response(JSON.stringify({ success: false, error }), { status: 500 });
    }

    console.log('Daily report sent successfully');
    return new Response(JSON.stringify({ success: true, report }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Daily report error:', error);
    return new Response(JSON.stringify({ success: false, error: String(error) }), { status: 500 });
  }
});
