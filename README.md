# 🚗 ixo.app Traffic (TrafficBot) — 台灣即時停車與交通 MCP 服務

專為 **AI Agent**（Muse、Duet、Claude、Cursor、Gemini 等）打造的台灣即時停車與交通情報 **Model Context Protocol (MCP)** 服務。整合交通部 **TDX 運輸資料流通服務** 與台北市開放資料，透過 **Cloudflare Workers + Supabase Edge Functions** 提供低延遲、免登入即可試用的 Streamable HTTP MCP 端點。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Deploy to Supabase](https://github.com/CokeFever/TrafficBot/actions/workflows/deploy-supabase.yml/badge.svg)](https://github.com/CokeFever/TrafficBot/actions/workflows/deploy-supabase.yml)

- **服務介紹與金鑰綁定頁**：https://mcp.ixo.app/traffic
- **MCP Streamable HTTP 端點**：`https://mcp.ixo.app/traffic/mcp`
- **MCP Hub 首頁**：https://mcp.ixo.app/

> **服務轉型公告**：原 Telegram（[@ixoTraffic_Bot](https://t.me/ixoTraffic_Bot)）與 LINE（[@292epgxq](https://line.me/R/ti/p/@292epgxq)）聊天機器人預計於 **2027/02/27** 正式下線，服務已全面升級並轉型為 AI Agent MCP。

---

## ✨ 核心功能（AI Agent MCP Tools）

支援任意地點輸入：GPS 座標（`"lat,lon"`）、地標／地址（如「台北體育館」）、Google Maps 分享短網址（`maps.app.goo.gl` / `goo.gl/maps`）及 Apple Maps 連結（`maps.apple.com`）。

| 工具 / 資源名稱 | 說明 |
|---|---|
| `find_parking` | 查詢周邊路外停車場與路邊停車格（預設半徑 1000m，支援 `100~3000m`、`only_available`、`require_ev_charging`、`sort_by`）。回傳即時空位、使用率、充電樁／身障／婦幼／重機格位、解析後時薪與限高、支付方式、資料更新時間及 Google / Apple Maps 導航連結。 |
| `check_parking_lot` | 依場站名稱關鍵字或 TDX `CarParkID` 精準查詢單一停車場即時餘位、地址、費率與座標。 |
| `find_bikeshare` | 查詢附近 YouBike 2.0 / 公共自行車站點即時可借車輛（含電輔車）與空柱數，方便停遠轉乘。 |
| `query_traffic` | 查詢方圓內市區道路 VD 車速、壅塞狀態與 CMS 資訊看板訊息。 |
| `query_freeway` | 查詢國道 1 / 3 / 5 號等即時車速、壅塞路段與高公局 CMS 施工／事件公告（支援國道名稱與交流道關鍵字篩選）。 |
| `trafficbot://coverage` | MCP Resource：提供全台 22 縣市即時／靜態資料覆蓋說明。 |

---

## 🔐 免認證試用與個人金鑰綁定

1. **免認證試用（Zero-Auth Trial）**：
   - AI Agent 直接連線 `https://mcp.ixo.app/traffic/mcp`（不帶 `Authorization` Header）即可立即使用。
   - 內建三層免費額度保護：**快取命中（Cache Hit）不扣次數**；實際打向 TDX 上游時，單一來源 IP 每日 **30 次**、每分鐘 **6 次**，全站匿名試用總上限每日 **80 次**。
2. **綁定個人 TDX API Key（解鎖無限額度）**：
   - 前往 [https://mcp.ixo.app/traffic](https://mcp.ixo.app/traffic) 填入免費註冊的 [TDX](https://tdx.transportdata.tw/) `Client ID` / `Client Secret`，驗證後即可取得專屬 `Bearer Token`（`ixo_traffic_...`），使用個人金鑰無試用次數限制。

---

## 🏗️ 架構說明

### 資料來源與快取策略

| 資料類別 | 來源 | 快取 TTL |
|---|---|---|
| 路外停車場 / 路邊停車格 | TDX OffStreet / OnStreet API + 台北市 TCMSV 靜態資料 | 靜態 24h / 即時 60s |
| YouBike 2.0 | TDX Basic Bike Station & Availability City API | 站點 24h / 即時 60s |
| 市區路況 / 國道即時路況 | TDX Basic VD / CMS / Freeway Live & Section API | 設備與路段 24h / 即時 60s |
| 地標與短網址解析 | Google Maps Preview + Apple Maps URL 解析 + Nominatim 備援 | 24h |
| TDX OAuth Access Token | TDX Identity Endpoint | 最長 4 小時 |

### 技術棧與專案結構

- **Gateway & Portal**：Cloudflare Workers（`mcp.ixo.app` 多服務路由與靜態門戶頁面）
- **Backend Runtime**：Deno on Supabase Edge Functions
- **Database**：PostgreSQL（Supabase，含 RLS）儲存個人 Token、試用額度計數、Session 與 TDX 快取
- **Deployment**：GitHub Actions（`supabase db push --linked` + Edge Functions）＋ Wrangler（Cloudflare Worker）

```text
TrafficBot/
├── cloudflare-worker/              # mcp.ixo.app Cloudflare Worker (Hub, /traffic 門戶, /traffic/mcp 路由)
├── supabase/
│   ├── functions/
│   │   ├── mcp-server/             # Streamable HTTP MCP Server (tools, trial auth, TDX key binding)
│   │   ├── _shared/                # 共用核心 (tdx-client, tdx-cache, geocoding, formatters, core-handler)
│   │   ├── telegram-webhook/       # Legacy Telegram Bot（預計 2027/02/27 下線）
│   │   ├── line-webhook/           # Legacy LINE Bot（預計 2027/02/27 下線）
│   │   └── daily-report/           # 每日統計與 Supabase Keep-Alive
│   └── migrations/                 # PostgreSQL Schema (含 013_mcp_v2_tokens_trial_cache.sql)
├── src/                            # 未部署的舊版 Node.js 程式碼（請勿修改）
├── docs/                           # 交接與架構文件（含 docs/assets/ 官方 Logo）
└── .github/workflows/              # CI/CD 部署與排程
```

---

## 🚀 部署與維運

- **Supabase（資料庫遷移與 Edge Functions）**：推送至 `main` 分支會自動觸發 [`.github/workflows/deploy-supabase.yml`](.github/workflows/deploy-supabase.yml)。
- **Cloudflare Worker（`mcp.ixo.app`）**：
  ```bash
  cd cloudflare-worker
  npx wrangler deploy
  ```
- **Secrets 管理**：線上 Edge Functions 密鑰設定於 **Supabase Dashboard → Edge Functions → Secrets**（`TDX_MCP_API_KEY`、`SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY` 等）。

---

## 📄 授權與致謝

- **License**：MIT License — 詳見 [LICENSE](LICENSE)
- **資料與基礎設施**：[TDX 運輸資料流通服務平台](https://tdx.transportdata.tw/)、[台北市政府資料開放平台](https://data.taipei/)、[Supabase](https://supabase.com/)、[Cloudflare Workers](https://workers.cloudflare.com/)

---

Made with ❤️ in Taiwan · Powered by [ixo.app](https://ixo.app)
