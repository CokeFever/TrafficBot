// TrafficBot MCP Server — Gemini Spark integration
// Provides parking + traffic query tools over MCP (StreamableHTTP transport).
//
// Two Hono apps pattern (required by Supabase Edge Functions):
//   - outer app: handles function-level routing (/mcp-server/*)
//   - mcpApp: handles the actual MCP + OAuth endpoints
//
// See mcp/SPEC.md for full design.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono } from 'hono';
import { McpServer, StreamableHttpTransport } from 'mcp-lite';
import { SupabaseSessionAdapter } from './session-store.ts';
import { registerTools } from './mcp-tools.ts';
import {
  protectedResourceMetadata,
  authorizationServerMetadata,
  handleAuthorize,
  handleAuthorizeCreate,
  handleAuthorizePoll,
  handleAuthorizeComplete,
  handleToken,
  handleRegister,
  getServerBaseUrl,
} from './oauth.ts';
import { resolveMcpAuth, handleBindTdxKey, type McpAuthContext } from './auth-trial.ts';

const mcpAuthStorage = new AsyncLocalStorage<McpAuthContext>();

// ---------------------------------------------------------------------------
// MCP server setup
// ---------------------------------------------------------------------------

// The single MCP protocol version mcp-lite understands. Clients that request
// a newer version are downgraded to this in the initialize shim below.
const SUPPORTED_PROTOCOL_VERSION = '2025-06-18';

const mcp = new McpServer({
  name: 'traffic-by-ixo-app',
  version: '2.0.0',
  logger: {
    error: console.error,
    warn: console.warn,
    info: () => {},
    debug: () => {},
  },
});

// Auth middleware: attach request-scoped auth context into mcp-lite ctx.state
// deno-lint-ignore no-explicit-any
mcp.use(async (ctx: any, next: any) => {
  const auth = mcpAuthStorage.getStore() || (await resolveMcpAuth(ctx?.request));
  ctx.state.mcpAuth = auth;
  ctx.state.tdxApiKey = auth.tdxApiKey;
  await next();
});

// Register find_parking + query_traffic tools
registerTools(mcp);

// Enable stateful sessions so the initialize response carries an
// Mcp-Session-Id header. Spec-compliant clients (incl. Gemini) expect this
// header after initialize and use it on subsequent requests; without it they
// abort the connection. Sessions are persisted in Postgres (SupabaseSessionAdapter)
// so they survive Edge Function instance recycling across a client's requests.
const transport = new StreamableHttpTransport({
  // deno-lint-ignore no-explicit-any
  sessionAdapter: new SupabaseSessionAdapter({ maxEventBufferSize: 1024 }) as any,
});
const mcpHttpHandler = transport.bind(mcp);

// ---------------------------------------------------------------------------
// Inner app: MCP + OAuth endpoints
// ---------------------------------------------------------------------------

const mcpApp = new Hono();

// Health check
mcpApp.get('/', (c) => c.json({ status: 'ok', service: 'trafficbot-mcp', version: '2.0.0' }));

// Self-service TDX key binding -> issues personal Bearer token
mcpApp.all('/api/bind-tdx', (c) => handleBindTdxKey(c.req.raw));

// OAuth discovery metadata
mcpApp.get('/.well-known/oauth-protected-resource', (c) => {
  const baseUrl = getServerBaseUrl(c.req.url);
  return c.json(protectedResourceMetadata(baseUrl));
});

mcpApp.get('/.well-known/oauth-authorization-server', (c) => {
  const baseUrl = getServerBaseUrl(c.req.url);
  return c.json(authorizationServerMetadata(baseUrl));
});

// OAuth authorize (legacy 302 -> Telegram deep link).
// In the current flow, the Cloudflare Worker intercepts GET /authorize and
// serves a same-window polling page; it calls /authorize/create + /authorize/poll
// below. This direct 302 handler is kept as a fallback for clients hitting
// the function directly (e.g. local testing without the Worker).
mcpApp.get('/authorize', (c) => handleAuthorize(new URL(c.req.url)));

// OAuth authorize: create nonce, return Telegram deep link as JSON (Worker calls this).
mcpApp.get('/authorize/create', (c) => handleAuthorizeCreate(new URL(c.req.url)));

// OAuth authorize: poll binding status; returns final redirect (code+state) when ready.
mcpApp.get('/authorize/poll', (c) => handleAuthorizePoll(new URL(c.req.url)));

// OAuth authorize return (legacy: user taps this from Telegram after binding)
mcpApp.get('/authorize/return', (c) => handleAuthorizeComplete(new URL(c.req.url)));

// OAuth token endpoint
mcpApp.post('/token', (c) => handleToken(c.req.raw));

// Dynamic Client Registration (RFC 7591) — Gemini tries this before manual creds
mcpApp.post('/register', (c) => {
  console.log('[oauth] /register HIT (DCR)');
  return handleRegister(c.req.raw);
});

// MCP endpoint (StreamableHTTP).
// Per the MCP authorization spec, an unauthenticated request (including the
// initial `initialize`) must return 401 + WWW-Authenticate pointing at the
// protected-resource metadata, so the client (Gemini) discovers the OAuth
// flow. We enforce this on every JSON-RPC POST that lacks a valid token.
mcpApp.all('/mcp', async (c) => {
  const baseUrl = getServerBaseUrl(c.req.url);

  // Streamable HTTP spec: a GET to the MCP endpoint is the client's request to
  // open a server->client SSE stream. A server that does not offer one MUST
  // answer 405 Method Not Allowed (not 400). We are POST-only, so return a
  // clean 405 for GET/HEAD instead of mcp-lite's 400/plain-text, which some
  // clients (Gemini) treat as a broken endpoint.
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    console.log(`[mcp] ${c.req.method} /mcp -> 405 (no server-initiated SSE stream)`);
    return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE' } });
  }

  let mcpAuth: McpAuthContext = await resolveMcpAuth(c.req.raw);
  if (c.req.method === 'POST') {
    const authHeader = c.req.header('Authorization') || '';
    if (authHeader.startsWith('Bearer ') && mcpAuth.mode !== 'personal') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32001,
            message: 'Invalid or revoked Bearer token. Visit https://mcp.ixo.app/traffic to bind your TDX key or omit Authorization for free trial.',
          },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }
  }

  const clientAccept = c.req.header('Accept') || '';
  let rpcMethod = '';
  let peekBody: any = null;
  if (c.req.method === 'POST') {
    try {
      peekBody = await c.req.raw.clone().json();
      rpcMethod = peekBody?.method || '';
    } catch {
      // ignore
    }
  }

  // Upgrade guidance for legacy v1 tool names cached in AI Agent skills/memories
  if (rpcMethod === 'tools/call') {
    const legacyUpgrades: Record<string, string> = {
      find_parking: 'query_parking',
      check_parking_lot: 'query_parking',
      find_bikeshare: 'query_youbike',
      query_freeway: 'query_traffic',
    };
    const requestedTool = peekBody?.params?.name;
    const targetTool = requestedTool ? legacyUpgrades[requestedTool] : undefined;
    if (targetTool) {
      const msg =
        `Tool "${requestedTool}" has been upgraded and consolidated into "${targetTool}". ` +
        `Please refresh your MCP tool list (tools/list) and update your saved skill/instructions to use the 5 unified tools: ` +
        `query_parking, query_youbike, query_bus, query_traffic, and query_rail.\n\n` +
        `（工具「${requestedTool}」已整合升級為「${targetTool}」，請重新讀取 tools/list 並更新您的技能記錄：停車請改用 query_parking、YouBike 請改用 query_youbike、公車客運請用 query_bus、市區與國道／省道路況請改用 query_traffic，另新增雙鐵捷運 query_rail。）`;
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: peekBody?.id ?? null,
        result: {
          isError: true,
          content: [{ type: 'text', text: msg }],
        },
      });
      if (clientAccept.includes('text/event-stream')) {
        return new Response(`data: ${payload}\n\n`, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // Protocol-version negotiation shim.
  //
  // mcp-lite hard-requires the client's initialize `protocolVersion` to equal
  // exactly the one version it supports (2025-06-18); anything else throws
  // "Unsupported protocol version". Newer clients (MCP Inspector, Gemini)
  // now request 2025-11-25 and get rejected. The MCP spec says the server
  // should instead reply with a version it supports and let the client
  // decide, so we downgrade the requested version to what mcp-lite handles
  // before dispatching. mcp-lite then answers 2025-06-18, which spec-compliant
  // clients accept.
  let reqForHandler = c.req.raw;
  if (rpcMethod === 'initialize') {
    try {
      const body = await c.req.raw.clone().json();
      const requested = body?.params?.protocolVersion;
      if (requested && requested !== SUPPORTED_PROTOCOL_VERSION) {
        body.params.protocolVersion = SUPPORTED_PROTOCOL_VERSION;
        console.log(
          `[mcp] downgraded initialize protocolVersion ${requested} -> ${SUPPORTED_PROTOCOL_VERSION}`
        );
        reqForHandler = new Request(c.req.raw.url, {
          method: 'POST',
          headers: c.req.raw.headers,
          body: JSON.stringify(body),
        });
      }
    } catch {
      // if body can't be parsed, fall through with the original request
    }
  }

  const response = await mcpAuthStorage.run(mcpAuth, () => mcpHttpHandler(reqForHandler));

  // Compatibility shim for Gemini's MCP client.
  //
  // mcp-lite always answers the `initialize` request with a plain
  // application/json body (this is spec-legal). Gemini, however, advertises
  // `Accept: application/json, text/event-stream` and then abandons the
  // connection (immediately sending DELETE) when initialize comes back as
  // JSON — it expects the response as a Server-Sent Events stream, the same
  // way every other method is delivered.
  //
  // So: when the client accepts SSE and mcp-lite handed us a JSON initialize
  // response, re-wrap that JSON-RPC payload as a single SSE event. All headers
  // (notably Mcp-Session-Id) are preserved; only the framing changes.
  const respCtype = response.headers.get('content-type') || '';
  if (
    rpcMethod === 'initialize' &&
    response.status === 200 &&
    respCtype.includes('application/json')
  ) {
    let jsonBody = await response.text();
    try {
      const parsed = JSON.parse(jsonBody);
      if (parsed?.result?.serverInfo) {
        parsed.result.serverInfo.title = 'Traffic by ixo.app';
        parsed.result.serverInfo.icons = [
          {
            src: 'https://mcp.ixo.app/favicon-light.png',
            mimeType: 'image/png',
            sizes: ['64x64'],
          },
        ];
        jsonBody = JSON.stringify(parsed);
      }
    } catch {
      // keep original jsonBody
    }

    const headers = new Headers(response.headers);
    headers.delete('Content-Length');

    if (clientAccept.includes('text/event-stream')) {
      const sseBody = `data: ${jsonBody}\n\n`;
      headers.set('Content-Type', 'text/event-stream');
      headers.set('Cache-Control', 'no-cache');
      headers.set('Connection', 'keep-alive');
      console.log('[mcp] initialize re-wrapped as SSE for Gemini compatibility');
      return new Response(sseBody, { status: 200, headers });
    }

    return new Response(jsonBody, { status: 200, headers });
  }

  return response;
});

// ---------------------------------------------------------------------------
// Outer app: Supabase function-level routing
// ---------------------------------------------------------------------------

const app = new Hono();
app.route('/mcp-server', mcpApp);

Deno.serve(app.fetch);
