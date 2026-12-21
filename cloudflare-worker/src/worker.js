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
const FAVICON_B64 = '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';

function serveFavicon() {
  const bin = atob(FAVICON_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' },
  });
}

export default {
  /**
   * @param {Request} request
   */
  async fetch(request) {
    const url = new URL(request.url);
    let path = url.pathname;

    // 0. Favicon
    if (request.method === 'GET' && (path === '/favicon.png' || path === '/favicon.ico')) {
      return serveFavicon();
    }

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
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/favicon.png">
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
      <h2>🚗 ixo.app 停車場與交通查詢服務</h2>
      <p>ixo.app Traffic Connector：即時路外/路邊車位、充電樁、限高費率、YouBike 2.0、市區與國道即時路況。支援免註冊試用與 TDX 金鑰綁定。</p>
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
<title>ixo.app 停車場與交通查詢服務 — MCP</title>
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/favicon.png">
<style>
  :root { --bg:#0b0f17; --card:#131a26; --card2:#0f1520; --border:#232e42; --text:#eef2f7; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; --err:#ef4444; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.6; padding:28px 16px 64px; }
  .wrap { max-width:820px; margin:0 auto; }
  .nav { font-size:13px; color:var(--muted); margin-bottom:20px; }
  .nav a { color:var(--accent); text-decoration:none; }
  h1 { font-size:26px; margin:0 0 10px; letter-spacing:-0.02em; }
  .lead { color:var(--muted); font-size:15px; margin:0 0 24px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; margin-bottom:18px; }
  h2 { font-size:18px; margin:0 0 12px; }
  .endpoint-box { display:flex; flex-wrap:wrap; gap:10px; align-items:center; background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13.5px; }
  .endpoint-box code { flex:1 1 240px; min-width:0; word-break:break-all; color:var(--accent); }
  button.btn { background:var(--accent); color:#07121e; border:none; border-radius:8px; padding:9px 14px; font-weight:600; font-size:13px; cursor:pointer; white-space:nowrap; }
  @media (max-width:600px) {
    .endpoint-box { flex-direction:column; align-items:stretch; }
    .endpoint-box code { flex:none; }
    button.btn { width:100%; text-align:center; }
  }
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
  pre { background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; white-space:pre-wrap; word-break:break-word; overflow-x:auto; font-size:12.5px; color:#cbd5e1; }
  .note { font-size:13px; color:var(--muted); margin-top:8px; }
  a { color:var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <div class="nav"><a href="/">← ixo.app MCP Hub</a></div>
  <h1>🚗 ixo.app 停車場與交通查詢服務</h1>
  <p class="lead">ixo.app Traffic Connector：專為 AI Agent（Muse、Duet、Claude、Cursor、Gemini）設計的台灣即時停車與交通情報服務。資料來源為交通部 TDX 官方平台，支援 Google / Apple Maps 分享短網址與地標解析。</p>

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
先做連線測試並列出所有可用工具，確認可用後存成可重複使用的技能：
- Connector 名稱：ixo.app Traffic
- 技能/服務名稱：ixo.app 停車場與交通查詢服務</pre>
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
      <p style="margin:0 0 8px; font-size:13.5px;"><strong>您的專屬 Token（若在 Muse / Duet 等介面獨立欄位輸入 Token，請僅貼上這段，勿加 Bearer）：</strong></p>
      <div class="endpoint-box" style="margin-bottom:14px;">
        <code id="rawToken"></code>
        <button class="btn" onclick="copyText(document.getElementById('rawToken').textContent, this)">複製 Token</button>
      </div>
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
        '請幫我連接外部的 Streamable HTTP MCP Server，先做連線測試並列出所有可用工具後存成可重複使用的技能：\\n' +
        '- Connector 名稱：ixo.app Traffic\\n' +
        '- 技能/服務名稱：ixo.app 停車場與交通查詢服務\\n' +
        '- MCP URL: ' + data.mcp_url + '\\n' +
        '- Bearer Token (若系統會自動加 Bearer 前綴，請僅填 Token 本身): ' + data.token;
      document.getElementById('rawToken').textContent = data.token;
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
