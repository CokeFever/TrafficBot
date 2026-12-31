# 🚗 TW Traffic MCP (TrafficBot) — 台灣即時停車與交通 MCP 服務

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
| `query_parking` | 整合周邊停車場與單一場站精準查詢（支援地點搜尋、預設半徑 1000m、`only_available`、`require_ev_charging`、`sort_by`，或指定 `lot_name_or_id`）。回傳即時空位、使用率、充電樁／身障／婦幼／重機格位、費率限高、更新時間與導航連結。 |
| `query_youbike` | 查詢附近 YouBike 2.0 / 公共自行車站點即時可借車輛（含電輔車）與空柱數，方便停遠轉乘。 |
| `query_bus` | 查詢全台市區公車與公路客運（如 9026）即時預估到站時間、發車狀態與附近站牌。 |
| `query_traffic` | 整合市區道路（VD 車速與 CMS 看板）、國道（1/3/5 號等即時車速與高公局公告）及省道／快速道路即時路況。 |
| `query_rail` | 整合台灣高鐵（時刻表與即時餘位）、台鐵（車站即時電子看板與誤點資訊）及捷運（北捷／機捷／中捷／高捷／輕軌即時到站）。 |
| `plan_transit` | 北北基公車／公路客運／北捷／台鐵轉乘規劃（最多 2 次轉乘、首段即時 ETA、步行段與總行程排序，回最多 3 方案）。目的地為外縣市高鐵站時，由南港／台北／板橋接駁＋高鐵班次與標準／商務餘位；高鐵桃園站可作高鐵段終點，但不在北北基接駁範圍。可用 `booked_thsr` 檢查已訂班次銜接 buffer／風險；有接駁方案可銜接已訂班次（單點抵達比發車早 10 分以上）時，檢查只從這些方案中採保守 buffer 最大的一個（不一定是單點最快的方案）；風險等級依 `buffer_min_range` 的保守端判定。`buffer_min_range` 為［保守, 樂觀］，順序與 `total_min_range` 相反，`null` 只出現在 index 0（保守端），表示接駁抵達時間無上界。每段標示 `time_source`；沒有即時或表定資料時以 `estimated_headway_min`（估計值，非官方班距）估等待。每個方案附到達時間區間：`total_min_range`／`arrival_time_range` 為［樂觀, 保守］，`uncertainty_basis` 說明依據（步行 70–90 公尺/分、估計班距段候車 0 至班距、即時／表定段發車固定、不含行車時間變異）；保守端為 `null` 表示無上界：保守情境會錯過固定班次或上游即時 ETA 的那一班，即時段靠 ETA 過後 1 分鐘寬限才搭上（`grace: true`），或估計班距段的保守發車時間晚於 24:30 營運上限。`max_walk_m` 同時限制單段與全程步行（上限 1500）。捷運不含環狀線／機捷／輕軌；高鐵非逐車次即時誤點。 |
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
| 市區路況 / 國道與省道即時路況 | TDX Basic VD / CMS / Freeway & Highway Live API | 設備與路段 24h / 即時 60s |
| 公車與客運即時動態 | TDX City Bus & InterCity Bus EstimatedTimeOfArrival API | 站點路線 24h / 即時 30s |
| 雙鐵與捷運即時動態 | TDX THSR / TRA v3 / Metro LiveBoard & Timetable API | 車站 24h / 時刻 6h / 即時 30~60s |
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
