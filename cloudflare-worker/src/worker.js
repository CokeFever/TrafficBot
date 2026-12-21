/**
 * Cloudflare Worker: Multi-Service MCP Gateway for mcp.ixo.app
 *
 * Routes:
 *   GET  /                     -> ixo.app MCP Hub index page
 *   GET  /traffic              -> TrafficBot MCP Landing & TDX Key Binding Portal
 *   ALL  /traffic/mcp          -> TrafficBot MCP StreamableHTTP endpoint
 *   ALL  /traffic/api/*        -> TrafficBot MCP API (e.g. /traffic/api/bind-tdx)
 *   ALL  /mcp                  -> Alias to TrafficBot MCP endpoint
 *   ALL  /api/*                -> Alias to TrafficBot MCP API
 *   GET  /authorize            -> Legacy OAuth same-window polling page
 *   ALL  /.well-known/*        -> OAuth discovery passthrough
 */

const TRAFFIC_UPSTREAM = 'https://yqpigatgtxvytmkxumxu.supabase.co/functions/v1/mcp-server';

export default {
  /**
   * @param {Request} request
   */
  async fetch(request) {
    const url = new URL(request.url);
    let path = url.pathname;

    // 1. MCP Hub Root
    if (request.method === 'GET' && (path === '/' || path === '')) {
      return new Response(renderHubHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }

    // 2. TrafficBot MCP Landing & Self-Service Binding Portal
    if (request.method === 'GET' && (path === '/traffic' || path === '/traffic/')) {
      return new Response(renderTrafficPortalHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // 3. Namespace rewrite for /traffic/* -> TRAFFIC_UPSTREAM/*
    if (path.startsWith('/traffic/')) {
      path = path.slice('/traffic'.length);
    }

    // 4. Legacy same-window OAuth authorize page
    if (request.method === 'GET' && path === '/authorize') {
      return handleAuthorizePage(url);
    }

    // 5. OAuth well-known normalization
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      path = '/.well-known/oauth-protected-resource';
    } else if (path.startsWith('/.well-known/oauth-authorization-server')) {
      path = '/.well-known/oauth-authorization-server';
    }

    // 6. Proxy to Supabase Edge Function
    const upstreamUrl = TRAFFIC_UPSTREAM + path + url.search;
    const upstreamReq = new Request(upstreamUrl, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });

    const resp = await fetch(upstreamReq);
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  },
};

function renderHubHtml() {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ixo.app MCP Hub</title>
<style>
  :root { --bg:#0b0f17; --card:#131a26; --border:#232e42; --text:#eef2f7; --muted:#94a3b8; --accent:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; }
  .wrap { max-width:680px; width:100%; }
  h1 { font-size:28px; margin:0 0 8px; letter-spacing:-0.02em; }
  p.sub { color:var(--muted); margin:0 0 28px; font-size:15px; line-height:1.6; }
  .grid { display:grid; gap:16px; }
  .card { display:block; text-decoration:none; color:inherit; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px 22px; transition:border-color .15s, transform .15s; }
  .card:hover { border-color:var(--accent); transform:translateY(-2px); }
  .card.disabled { opacity:.55; pointer-events:none; }
  .badge { display:inline-block; font-size:11px; font-weight:600; padding:3px 9px; border-radius:999px; background:rgba(56,189,248,.14); color:var(--accent); margin-bottom:10px; }
  .badge.soon { background:rgba(148,163,184,.14); color:var(--muted); }
  .card h2 { margin:0 0 6px; font-size:18px; }
  .card p { margin:0; color:var(--muted); font-size:14px; line-height:1.5; }
  footer { margin-top:28px; text-align:center; font-size:12px; color:var(--muted); }
  footer a { color:var(--accent); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <h1>ixo.app MCP Gateway</h1>
  <p class="sub">專為 AI Agent（Muse、Claude、Cursor、Gemini）打造的 Model Context Protocol 服務入口。</p>
  <div class="grid">
    <a class="card" href="/traffic">
      <span class="badge">LIVE · MCP v2</span>
      <h2>🚗 TrafficBot 台灣停車與交通 MCP</h2>
      <p>即時路外/路邊車位、充電樁、限高費率、YouBike 2.0、市區與國道即時路況。支援免註冊試用與 TDX 金鑰綁定。</p>
    </a>
  </div>
  <footer>Powered by <a href="https://ixo.app">ixo.app</a> · Cloudflare Workers + Supabase Edge</footer>
</div>
</body>
</html>`;
}

function renderTrafficPortalHtml() {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TrafficBot MCP — 台灣即時停車與交通 AI 服務</title>
<style>
  :root { --bg:#0b0f17; --card:#131a26; --card2:#0f1520; --border:#232e42; --text:#eef2f7; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; --err:#ef4444; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.6; padding:32px 18px 64px; }
  .wrap { max-width:820px; margin:0 auto; }
  .nav { font-size:13px; color:var(--muted); margin-bottom:20px; }
  .nav a { color:var(--accent); text-decoration:none; }
  h1 { font-size:30px; margin:0 0 10px; letter-spacing:-0.02em; }
  .lead { color:var(--muted); font-size:16px; margin:0 0 28px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:22px 24px; margin-bottom:20px; }
  h2 { font-size:18px; margin:0 0 12px; }
  .endpoint-box { display:flex; gap:10px; align-items:center; background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13.5px; overflow-x:auto; }
  .endpoint-box code { flex:1; color:var(--accent); }
  button.btn { background:var(--accent); color:#07121e; border:none; border-radius:8px; padding:8px 14px; font-weight:600; font-size:13px; cursor:pointer; white-space:nowrap; }
  button.btn:hover { opacity:.9; }
  button.btn:disabled { opacity:.5; cursor:not-allowed; }
  .tools { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:12px; margin-top:12px; }
  .tool { background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
  .tool strong { color:var(--accent); font-family:ui-monospace,monospace; font-size:13px; }
  .tool p { margin:6px 0 0; font-size:13px; color:var(--muted); }
  label { display:block; font-size:13px; color:var(--muted); margin:12px 0 6px; }
  input { width:100%; background:var(--card2); border:1px solid var(--border); border-radius:8px; padding:10px 12px; color:var(--text); font-size:14px; }
  input:focus { outline:none; border-color:var(--accent); }
  .msg { margin-top:14px; padding:12px 14px; border-radius:10px; font-size:13.5px; display:none; }
  .msg.ok { display:block; background:rgba(34,197,94,.12); border:1px solid rgba(34,197,94,.35); color:#bbf7d0; }
  .msg.err { display:block; background:rgba(239,68,68,.12); border:1px solid rgba(239,68,68,.35); color:#fecaca; }
  pre { background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; overflow-x:auto; font-size:12.5px; color:#cbd5e1; }
  .note { font-size:13px; color:var(--muted); margin-top:8px; }
  a { color:var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <div class="nav"><a href="/">← ixo.app MCP Hub</a></div>
  <h1>🚗 TrafficBot MCP</h1>
  <p class="lead">專為 AI Agent（Muse、Claude、Cursor、Gemini）設計的台灣即時停車與交通情報服務。資料來源為交通部 TDX 官方平台，支援 Google / Apple Maps 分享短網址與地標解析。</p>

  <div class="card">
    <h2>1. 免註冊直接試用（Zero-Auth Trial）</h2>
    <p style="margin:0 0 12px; font-size:14px; color:var(--muted);">在您的 AI Agent 中加入下方 Streamable HTTP MCP 端點即可立即開始查詢（免登入，單一 IP 每日提供 <strong>8 次</strong>免費試用額度）：</p>
    <div class="endpoint-box">
      <code id="mcpUrl">https://mcp.ixo.app/traffic/mcp</code>
      <button class="btn" onclick="copyText('https://mcp.ixo.app/traffic/mcp', this)">複製 URL</button>
    </div>
    <p class="note">支援任意地點名稱（如「台北體育館」）、座標 <code>lat,lon</code>、Google Maps 短網址 (<code>maps.app.goo.gl</code>) 與 Apple Maps 連結，預設搜尋方圓 1 公里。</p>
    <div style="margin-top:16px;">
      <p style="margin:0 0 8px; font-size:13.5px; color:var(--text);"><strong>一鍵複製給 AI Agent（如 Muse / Duet）的連線指令：</strong></p>
      <pre id="trialPrompt">請幫我連接公開的 Streamable HTTP MCP Server：https://mcp.ixo.app/traffic/mcp
先做連線測試並列出所有可用工具，確認可用後存成可重複使用的技能（名稱：「台灣停車與交通」）。</pre>
      <button class="btn" onclick="copyText(document.getElementById('trialPrompt').textContent, this)">複製連線 Prompt</button>
    </div>
  </div>

  <div class="card">
    <h2>2. 提供的 AI Agent 工具（Tools）</h2>
    <div class="tools">
      <div class="tool"><strong>find_parking</strong><p>即時路外/路邊空位、充電樁、限高、費率、更新時間與多條件排序。</p></div>
      <div class="tool"><strong>check_parking_lot</strong><p>依場站名稱或 ID 精準查詢單一停車場即時餘位。</p></div>
      <div class="tool"><strong>find_bikeshare</strong><p>YouBike 2.0 即時可借車輛（含電輔車）與空柱數，方便停遠轉乘。</p></div>
      <div class="tool"><strong>query_traffic</strong><p>市區道路 VD 車速、壅塞狀態與 CMS 資訊看板訊息。</p></div>
      <div class="tool"><strong>query_freeway</strong><p>國道 1/3/5 號即時車速、壅塞路段與高公局事件公告。</p></div>
    </div>
  </div>

  <div class="card">
    <h2>3. 綁定自己的 TDX Key（解鎖無限使用）</h2>
    <p style="margin:0 0 8px; font-size:14px; color:var(--muted);">前往 <a href="https://tdx.transportdata.tw/" target="_blank" rel="noopener">TDX 運輸資料流通服務平台</a> 免費註冊基礎會員並建立 API 金鑰，在下方貼上後即可取得專屬 <code>Bearer Token</code>，不限次數查詢：</p>
    <form id="bindForm">
      <label for="cid">TDX Client ID</label>
      <input id="cid" required placeholder="例如：yourname-xxxxxxxx-xxxx-xxxx">
      <label for="csec">TDX Client Secret</label>
      <input id="csec" type="password" required placeholder="貼上您的 Client Secret">
      <label for="lbl">裝置備註（選填）</label>
      <input id="lbl" placeholder="例如：Muse iPhone / Claude Desktop">
      <div style="margin-top:16px;">
        <button class="btn" id="submitBtn" type="submit">驗證並產生專屬 Token</button>
      </div>
    </form>
    <div id="resultMsg" class="msg"></div>
    <div id="tokenOutput" style="display:none; margin-top:14px;">
      <p style="margin:0 0 8px; font-size:13.5px;"><strong>給 Muse / Duet 等對話式 AI Agent 的連線指令（含專屬 Token）：</strong></p>
      <pre id="personalPrompt"></pre>
      <button class="btn" onclick="copyText(document.getElementById('personalPrompt').textContent, this)">複製專屬 Prompt</button>
      <p style="margin:16px 0 8px; font-size:13.5px;"><strong>或加入 MCP Client 設定檔（JSON）：</strong></p>
      <pre id="configJson"></pre>
      <button class="btn" onclick="copyText(document.getElementById('configJson').textContent, this)">複製設定 JSON</button>
    </div>
  </div>
</div>

<script>
function copyText(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    const old = btn.textContent;
    btn.textContent = '已複製 ✓';
    setTimeout(() => { btn.textContent = old; }, 1600);
  });
}

document.getElementById('bindForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('submitBtn');
  const msg = document.getElementById('resultMsg');
  const out = document.getElementById('tokenOutput');
  btn.disabled = true;
  btn.textContent = '驗證 TDX 金鑰中...';
  msg.className = 'msg';
  out.style.display = 'none';

  try {
    const res = await fetch('/traffic/api/bind-tdx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: document.getElementById('cid').value.trim(),
        client_secret: document.getElementById('csec').value.trim(),
        label: document.getElementById('lbl').value.trim()
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      msg.className = 'msg err';
      msg.textContent = '❌ ' + (data.error || '驗證失敗');
    } else {
      msg.className = 'msg ok';
      msg.textContent = '✅ 驗證成功！已為您核發專屬 Bearer Token（請妥善保存，不會再次顯示）。';
      const snippet = {
        mcpServers: {
          trafficbot: {
            url: data.mcp_url,
            headers: {
              Authorization: data.auth_header
            }
          }
        }
      };
      const promptText =
        '請幫我連接外部的 Streamable HTTP MCP Server，先做連線測試並列出所有可用工具後存成可重複使用的技能（名稱：「台灣停車與交通」）：\\n' +
        '- MCP URL: ' + data.mcp_url + '\\n' +
        '- HTTP Header: Authorization: ' + data.auth_header;
      document.getElementById('personalPrompt').textContent = promptText;
      document.getElementById('configJson').textContent = JSON.stringify(snippet, null, 2);
      out.style.display = 'block';
    }
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = '❌ 連線失敗，請稍後再試';
  } finally {
    btn.disabled = false;
    btn.textContent = '驗證並產生專屬 Token';
  }
});
</script>
</body>
</html>`;
}

/**
 * Legacy same-window OAuth authorize page (kept for backward compatibility).
 * @param {URL} url
 */
async function handleAuthorizePage(url) {
  const createUrl = TRAFFIC_UPSTREAM + '/authorize/create' + url.search;
  let data;
  try {
    const resp = await fetch(createUrl, { method: 'GET' });
    data = await resp.json();
  } catch (err) {
    return new Response('Upstream error creating authorization session: ' + String(err), {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (!data || data.error) {
    return new Response(
      'Authorization error: ' + (data?.error_description || data?.error || 'unknown'),
      { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }

  const nonce = JSON.stringify(data.nonce);
  const telegramUrl = data.telegram_url;
  const pollUrl = JSON.stringify('/authorize/poll?nonce=' + encodeURIComponent(data.nonce));

  const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<title>TrafficBot 授權綁定</title>
</head>
<body style="font-family:sans-serif;padding:24px;text-align:center;">
  <h2>TrafficBot 授權</h2>
  <p><a href="${telegramUrl}" target="_blank" rel="noopener">開啟 Telegram 綁定</a></p>
  <p id="status">等待綁定中…</p>
  <script>
    const pollUrl = ${pollUrl};
    async function tick() {
      try {
        const r = await fetch(pollUrl);
        const d = await r.json();
        if (d.status === 'ready' && d.redirect) { window.location.href = d.redirect; return; }
      } catch {}
      setTimeout(tick, 2000);
    }
    tick();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
