// MCP tool & resource definitions for Traffic by ixo.app (MCP v2).
// Unified 6-tool suite designed for AI Agents (Muse, Duet, Claude, Cursor, Gemini):
//   1. query_parking  (spatial nearby search OR specific lot lookup)
//   2. query_youbike  (YouBike 2.0 real-time bikes & docks)
//   3. query_bus      (City & InterCity highway bus real-time ETA)
//   4. query_traffic  (City VD/CMS + National Freeway + Provincial Highway/Expressway)
//   5. query_rail     (THSR seats/schedule + TRA live/delay + Metro live arrivals)
//   6. plan_transit   (north-Taiwan bus/metro/TRA/THSR transfer planning)

import { TdxApiClient } from '../_shared/tdx-client.ts';
import type { ParkingInfo, TrafficInfo } from '../_shared/tdx-client.ts';
import { getSharedSupabase, runWithTdxTracker } from '../_shared/tdx-cache.ts';
import { resolveLocation } from './geocode.ts';
import {
  checkAndConsumeTrialQuota,
  recordTrialUpstreamHit,
  TRAFFIC_PORTAL_URL,
  type McpAuthContext,
} from './auth-trial.ts';

function normalizeRadius(radius: unknown, defaultRadius = 1000): number {
  const r = typeof radius === 'number' ? radius : parseInt(String(radius ?? ''), 10);
  if (!Number.isFinite(r) || r <= 0) return defaultRadius;
  return Math.max(100, Math.min(3000, Math.round(r)));
}

function looksLikeThsrStation(text: string): boolean {
  const raw = text.trim();
  if (!raw) return false;
  if (/高鐵/i.test(raw) || /hsr/i.test(raw)) return true;
  const normalized = raw.replace(/臺/g, '台').replace(/\s+/g, '').replace(/站$/, '');
  return [
    '南港', '台北', '板橋', '桃園', '新竹', '苗栗',
    '台中', '彰化', '雲林', '嘉義', '台南', '左營',
  ].includes(normalized);
}

function buildGoogleMapsUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
}

function buildAppleMapsUrl(lat: number, lon: number, name?: string): string {
  const q = name ? `&q=${encodeURIComponent(name)}` : '';
  return `https://maps.apple.com/?daddr=${lat},${lon}${q}`;
}

function parseMaxHeightMeters(text?: string): number | undefined {
  if (!text) return undefined;
  const m = text.match(/限高\s*(\d+(?:\.\d+)?)\s*(?:m|公尺|米)/i);
  if (m) return parseFloat(m[1]);
  const cm = text.match(/限高\s*(\d{3})\s*(?:cm|公分)/i);
  if (cm) return Math.round(parseFloat(cm[1])) / 100;
  return undefined;
}

function parseHourlyRateNtd(fareText?: string, parsedHourly?: string): number | undefined {
  const src = parsedHourly || fareText || '';
  const m = src.match(/(\d+)\s*元\s*[/／]\s*(?:小時|時)/) || src.match(/每小時\s*(\d+)\s*元/);
  if (m) return parseInt(m[1], 10);
  const half = src.match(/半小時\s*(\d+)\s*元/) || src.match(/(\d+)\s*元\s*[/／]\s*30分/);
  if (half) return parseInt(half[1], 10) * 2;
  return undefined;
}

function parsePaymentMethods(text?: string): string[] | undefined {
  if (!text) return undefined;
  const methods: string[] = [];
  if (/悠遊卡/.test(text)) methods.push('悠遊卡');
  if (/一卡通/.test(text)) methods.push('一卡通');
  if (/LINE\s*Pay/i.test(text)) methods.push('LINE Pay');
  if (/街口/.test(text)) methods.push('街口支付');
  if (/apple\s*pay/i.test(text)) methods.push('Apple Pay');
  if (/車牌辨識/.test(text)) methods.push('車牌辨識');
  if (/現金/.test(text)) methods.push('現金');
  if (/信用卡/.test(text)) methods.push('信用卡');
  return methods.length > 0 ? methods : undefined;
}

function computeDataAgeMinutes(updateTime?: string): number | undefined {
  if (!updateTime) return undefined;
  const t = Date.parse(updateTime);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, Math.round((Date.now() - t) / 60_000));
}

function parkingToRichJson(p: ParkingInfo) {
  const combinedNotes = [p.description, p.fareDescription].filter(Boolean).join(' ');
  const hourlyRateNtd = parseHourlyRateNtd(p.fareDescription, p.hourlyRate);
  const maxHeightM = parseMaxHeightMeters(combinedNotes);
  const paymentMethods = parsePaymentMethods(combinedNotes);
  const dataAgeMin = computeDataAgeMinutes(p.updateTime);
  const occupancyPct =
    p.totalSpaces > 0 && p.availableSpaces >= 0
      ? Math.round(((p.totalSpaces - p.availableSpaces) / p.totalSpaces) * 100)
      : undefined;

  return {
    id: p.id,
    name: p.name,
    category: p.parkingCategory === 'onstreet' ? 'onstreet' : 'offstreet',
    address: p.address || undefined,
    distance_m: p.isApproximate ? undefined : p.distance,
    is_approximate: p.isApproximate || undefined,
    available_spaces: p.availableSpaces >= 0 ? p.availableSpaces : undefined,
    total_spaces: p.totalSpaces > 0 ? p.totalSpaces : undefined,
    occupancy_rate_pct: occupancyPct,
    special_spaces:
      p.chargingSpaces ||
      p.handicapSpaces ||
      p.womenChildrenSpaces ||
      p.heavyMotorcycleSpaces
        ? {
            ev_charging: p.chargingSpaces || 0,
            handicap: p.handicapSpaces || 0,
            women_children: p.womenChildrenSpaces || 0,
            heavy_motorcycle: p.heavyMotorcycleSpaces || 0,
          }
        : undefined,
    hourly_rate_ntd: hourlyRateNtd,
    hourly_rate_label: p.hourlyRate || undefined,
    monthly_rate_label: p.monthlyRate || undefined,
    fare_description: p.fareDescription || undefined,
    service_time: p.serviceTime || undefined,
    max_height_m: maxHeightM,
    payment_methods: paymentMethods,
    description: p.description || undefined,
    update_time: p.updateTime || undefined,
    data_age_minutes: dataAgeMin,
    latitude: p.latitude,
    longitude: p.longitude,
    google_maps_url: buildGoogleMapsUrl(p.latitude, p.longitude),
    apple_maps_url: buildAppleMapsUrl(p.latitude, p.longitude, p.name),
  };
}

function trafficToJson(t: TrafficInfo) {
  return {
    road_name: t.roadName,
    status: t.status,
    distance_m: t.distance,
    message: t.messageText || undefined,
    speed_kmh: t.speed > 0 ? t.speed : undefined,
    type: t.messageText ? 'cms' : 'vd',
  };
}

function textResult(payload: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function errorResult(payload: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
}

async function authorizeToolCall(
  ctx?: any
): Promise<{ ok: true; auth: McpAuthContext; trialRemaining?: number } | { ok: false; response: any }> {
  const auth: McpAuthContext | undefined = ctx?.state?.mcpAuth;
  if (!auth) {
    const fallbackKey = Deno.env.get('TDX_MCP_API_KEY') || Deno.env.get('TDX_TRIAL_API_KEY') || '';
    if (!fallbackKey) {
      return { ok: false, response: errorResult({ error: 'No TDX API key configured on server' }) };
    }
    return { ok: true, auth: { mode: 'trial', tdxApiKey: fallbackKey } };
  }

  if (!auth.tdxApiKey) {
    return {
      ok: false,
      response: errorResult({
        error: 'no_tdx_key',
        message: `請前往 ${TRAFFIC_PORTAL_URL} 綁定您的免費 TDX API Key`,
      }),
    };
  }

  if (auth.mode === 'trial' && auth.ipHash) {
    const quota = await checkAndConsumeTrialQuota(auth.ipHash);
    if (!quota.allowed) {
      return {
        ok: false,
        response: errorResult({
          error: quota.reason || 'trial_quota_exceeded',
          message: quota.message,
          setup_url: TRAFFIC_PORTAL_URL,
        }),
      };
    }
    return { ok: true, auth, trialRemaining: quota.remainingDaily };
  }

  return { ok: true, auth };
}

async function executeWithTrialTracking(
  ctx: any,
  toolName: string,
  fn: (client: TdxApiClient) => Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; errorPayload: Record<string, unknown> }>
) {
  const gate = await authorizeToolCall(ctx);
  if (!gate.ok) return gate.response;

  return await runWithTdxTracker(async (tracker) => {
    const client = new TdxApiClient(gate.auth.tdxApiKey);
    const res = await fn(client);
    if (!res.ok) {
      return errorResult(res.errorPayload);
    }

    let remainingDaily = gate.trialRemaining;
    const cacheHit = tracker.misses === 0;
    if (gate.auth.mode === 'trial' && gate.auth.ipHash && !cacheHit) {
      const updated = await recordTrialUpstreamHit(gate.auth.ipHash);
      if (updated !== undefined) remainingDaily = updated;
    }

    // Best-effort usage log to query_logs for daily MCP report
    const supabase = getSharedSupabase();
    if (supabase) {
      const actorId =
        gate.auth.mode === 'personal'
          ? `mcp_personal:${gate.auth.tokenLabel || 'token'}`
          : `mcp_trial:${(gate.auth.ipHash || 'anon').slice(0, 12)}`;
      supabase
        .from('query_logs')
        .insert({
          user_id: actorId,
          query_type: `mcp:${toolName}`,
          is_trial: gate.auth.mode === 'trial',
        })
        .then(() => {});
    }

    return textResult({
      ...res.payload,
      trial_info:
        gate.auth.mode === 'trial'
          ? {
              mode: 'anonymous_trial',
              cache_hit: cacheHit,
              remaining_daily_queries: remainingDaily,
              upgrade_url: TRAFFIC_PORTAL_URL,
            }
          : undefined,
    });
  });
}

// deno-lint-ignore no-explicit-any
export function registerTools(mcp: any): void {
  // -------------------------------------------------------------------------
  // 1. query_parking (unified spatial search + specific lot lookup)
  // -------------------------------------------------------------------------
  mcp.tool('query_parking', {
    description:
      'Authoritative source for REAL-TIME parking availability in Taiwan via official TDX APIs. ' +
      'Supports two modes: (1) Spatial search around a location ("lat,lon", POI name, address, or Google/Apple Maps link, default 1000m); ' +
      '(2) Specific lot lookup by lot_name_or_id (e.g. "台北小巨蛋", "TPE0476") in a city. ' +
      'Returns rich structured metadata (live spaces, capacity, EV charging, handicap/women-children/heavy-moto spaces, ' +
      'hourly rate NTD, max height, payment methods, update age, navigation URLs).',
    inputSchema: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description:
            'Target location for spatial search: "lat,lon", POI/place name, address, or Google/Apple Maps URL. Required unless lot_name_or_id is provided.',
        },
        lot_name_or_id: {
          type: 'string',
          description:
            'Specific parking lot name keyword or TDX CarParkID (e.g. "台北小巨蛋", "TPE0476"). When provided without location, checks that specific lot directly.',
        },
        city: {
          type: 'string',
          description: 'TDX city code when using lot_name_or_id (e.g. "Taipei", "NewTaipei", "Taichung"). Defaults to "Taipei".',
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters (100 to 3000) for spatial search. Defaults to 1000.',
        },
        vehicle_type: {
          type: 'string',
          description: 'Vehicle type: "car", "motorcycle", or "all". Defaults to "all".',
          enum: ['car', 'motorcycle', 'all'],
        },
        category: {
          type: 'string',
          description: 'Parking category filter: "all", "offstreet" (停車場), or "onstreet" (路邊停車格). Defaults to "all".',
          enum: ['all', 'offstreet', 'onstreet'],
        },
        only_available: {
          type: 'boolean',
          description: 'If true, exclude lots known to be full (available_spaces === 0).',
        },
        require_ev_charging: {
          type: 'boolean',
          description: 'If true, prioritize/filter lots with EV charging spaces.',
        },
        sort_by: {
          type: 'string',
          description: 'Sort order: "distance" (default), "available_spaces", "price", or "recommended".',
          enum: ['distance', 'available_spaces', 'price', 'recommended'],
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_parking', async (client) => {
        const lotQuery = args?.lot_name_or_id ? String(args.lot_name_or_id).trim() : '';
        const location = args?.location ? String(args.location).trim() : '';
        const city = String(args?.city ?? 'Taipei').trim() || 'Taipei';

        if (!location && !lotQuery) {
          return {
            ok: false,
            errorPayload: { error: 'Provide either location or lot_name_or_id' },
          };
        }

        // Mode A: Specific parking lot lookup
        if (lotQuery && !location) {
          try {
            const matches = await client.checkParkingLot(lotQuery, city);
            return {
              ok: true,
              payload: {
                mode: 'lot_lookup',
                query: lotQuery,
                city,
                total_matching: matches.length,
                returned_count: matches.length,
                parking_lots: matches.map(parkingToRichJson),
              },
            };
          } catch (error) {
            return {
              ok: false,
              errorPayload: {
                error: 'Parking lot lookup failed',
                detail: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }

        // Mode B: Spatial nearby parking search
        const radius = normalizeRadius(args?.radius, 1000);
        const vehicleType = (args?.vehicle_type as string) || 'all';
        const category = (args?.category as string) || 'all';
        const onlyAvailable = Boolean(args?.only_available);
        const requireEv = Boolean(args?.require_ev_charging);
        const sortBy = (args?.sort_by as string) || 'distance';

        const resolved = await resolveLocation(location);
        if (!resolved) {
          return {
            ok: false,
            errorPayload: {
              error: 'Could not resolve location',
              location,
              hint: 'Provide a Taiwan place name, address, "lat,lon" coordinates, or a Google/Apple Maps link.',
            },
          };
        }

        try {
          const vt = vehicleType === 'all' ? undefined : (vehicleType as 'car' | 'motorcycle');
          const rawResults = await client.queryNearbyParking(
            resolved.latitude,
            resolved.longitude,
            radius,
            vt
          );

          let enriched = rawResults.map(parkingToRichJson);
          if (lotQuery) {
            const lq = lotQuery.toLowerCase();
            enriched = enriched.filter((p) => p.name.toLowerCase().includes(lq) || p.id.toLowerCase() === lq);
          }
          if (category !== 'all') {
            enriched = enriched.filter((p) => p.category === category);
          }
          if (onlyAvailable) {
            enriched = enriched.filter((p) => p.available_spaces === undefined || p.available_spaces > 0);
          }
          if (requireEv) {
            const evLots = enriched.filter((p) => (p.special_spaces?.ev_charging || 0) > 0);
            if (evLots.length > 0) enriched = evLots;
          }

          if (sortBy === 'available_spaces') {
            enriched.sort((a, b) => (b.available_spaces ?? -1) - (a.available_spaces ?? -1));
          } else if (sortBy === 'price') {
            enriched.sort((a, b) => (a.hourly_rate_ntd ?? 9999) - (b.hourly_rate_ntd ?? 9999));
          } else if (sortBy === 'recommended') {
            enriched.sort((a, b) => {
              const score = (x: typeof a) => {
                const availBonus = x.available_spaces && x.available_spaces > 0 ? Math.min(x.available_spaces, 30) : -20;
                const distPenalty = (x.distance_m ?? 500) / 50;
                const pricePenalty = (x.hourly_rate_ntd ?? 50) / 10;
                return availBonus - distPenalty - pricePenalty;
              };
              return score(b) - score(a);
            });
          }

          const sliced = enriched.slice(0, 35);
          return {
            ok: true,
            payload: {
              mode: 'nearby',
              query_location: {
                latitude: resolved.latitude,
                longitude: resolved.longitude,
                resolved_name: resolved.resolvedName,
                input_source: resolved.source,
              },
              radius_m: radius,
              vehicle_type: vehicleType,
              total_matching: enriched.length,
              returned_count: sliced.length,
              parking_lots: sliced,
            },
          };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'Parking query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 2. query_youbike
  // -------------------------------------------------------------------------
  mcp.tool('query_youbike', {
    description:
      'Query nearby YouBike 2.0 / public bikeshare stations in Taiwan with REAL-TIME available bikes ' +
      '(including general bikes and YouBike 2.0E e-bikes) and empty return docks.',
    inputSchema: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description: 'Target location: "lat,lon", POI/place name, address, or Google/Apple Maps link.',
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters (100 to 2000). Defaults to 800.',
        },
      },
      required: ['location'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_youbike', async (client) => {
        const location = String(args?.location ?? '');
        const radius = Math.min(2000, normalizeRadius(args?.radius, 800));

        const resolved = await resolveLocation(location);
        if (!resolved) {
          return { ok: false, errorPayload: { error: 'Could not resolve location', location } };
        }

        try {
          const stations = await client.findBikeshare(resolved.latitude, resolved.longitude, radius);
          const sliced = stations.slice(0, 20);
          return {
            ok: true,
            payload: {
              query_location: {
                latitude: resolved.latitude,
                longitude: resolved.longitude,
                resolved_name: resolved.resolvedName,
              },
              radius_m: radius,
              total_matching: stations.length,
              returned_count: sliced.length,
              stations: sliced,
            },
          };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'YouBike query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 3. query_bus
  // -------------------------------------------------------------------------
  mcp.tool('query_bus', {
    description:
      'Query REAL-TIME Taiwan city bus & intercity/highway coach arrival times (ETA) via official TDX APIs. ' +
      'Supports city buses (e.g. "299", "307", "忠孝幹線") AND 4-digit highway/intercity buses (e.g. "9026", "1815"), ' +
      'querying by route_name, stop_name (e.g. "台北小巨蛋"), or location ("lat,lon", POI, Google/Apple Maps link).',
    inputSchema: {
      type: 'object',
      properties: {
        route_name: {
          type: 'string',
          description: 'Bus route name (e.g. "299", "9026", "紅30"). Optional if location or stop_name is given.',
        },
        stop_name: {
          type: 'string',
          description: 'Bus stop name keyword (e.g. "台北小巨蛋", "台北車站"). Can be used alone or to filter a route.',
        },
        location: {
          type: 'string',
          description: 'Optional location ("lat,lon", POI, address, or Maps link) to find nearby bus stops.',
        },
        city: {
          type: 'string',
          description: 'TDX city code (e.g. "Taipei", "NewTaipei", "Taichung"). Defaults to "Taipei" (or inferred from location).',
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters when location is given (100 to 1500). Defaults to 500.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_bus', async (client) => {
        const routeName = args?.route_name ? String(args.route_name).trim() : undefined;
        const stopName = args?.stop_name ? String(args.stop_name).trim() : undefined;
        const location = args?.location ? String(args.location).trim() : undefined;
        const city = args?.city ? String(args.city).trim() : undefined;
        const radius = Math.min(1500, normalizeRadius(args?.radius, 500));

        if (!routeName && !stopName && !location) {
          return {
            ok: false,
            errorPayload: { error: 'At least one of route_name, stop_name, or location is required' },
          };
        }

        let latitude: number | undefined;
        let longitude: number | undefined;
        let resolvedName: string | undefined;

        if (location) {
          const resolved = await resolveLocation(location);
          if (!resolved) {
            return { ok: false, errorPayload: { error: 'Could not resolve location', location } };
          }
          latitude = resolved.latitude;
          longitude = resolved.longitude;
          resolvedName = resolved.resolvedName;
        }

        try {
          const busData = await client.queryBusEta({
            city,
            routeName,
            stopName,
            latitude,
            longitude,
            radius,
          });
          return {
            ok: true,
            payload: {
              query_location:
                latitude !== undefined ? { latitude, longitude, resolved_name: resolvedName } : undefined,
              ...busData,
            },
          };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'Bus query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 4. query_traffic (unified city VD/CMS + Freeway + Provincial Highway)
  // -------------------------------------------------------------------------
  mcp.tool('query_traffic', {
    description:
      'Query REAL-TIME Taiwan road traffic conditions via official TDX APIs. ' +
      'Supports: (1) City road traffic around a location (VD speeds + CMS signs); ' +
      '(2) National Freeways (國道1/3/5號) & Provincial Highways/Expressways (省道/快速道路如台61/台64/蘇花改) ' +
      'live speeds, congested sections, and CMS construction/incident alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description: 'Optional city location ("lat,lon", POI, address, or Maps link) for local VD/CMS road conditions.',
        },
        highway_name: {
          type: 'string',
          description: 'Optional freeway, provincial highway, or section filter (e.g. "國道1號", "國道3號", "汐止", "台64").',
        },
        scope: {
          type: 'string',
          description: 'Traffic scope when querying highways without location: "all" (default), "freeway", or "provincial".',
          enum: ['all', 'freeway', 'provincial'],
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters when location is given (100 to 3000). Defaults to 1000.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_traffic', async (client) => {
        const location = args?.location ? String(args.location).trim() : '';
        const highwayName = args?.highway_name ? String(args.highway_name).trim() : undefined;
        const scope = (args?.scope as 'freeway' | 'provincial' | 'all') || 'all';
        const radius = normalizeRadius(args?.radius, 1000);

        const payload: Record<string, unknown> = {};

        try {
          // 1. City traffic if location provided
          if (location) {
            const resolved = await resolveLocation(location);
            if (!resolved) {
              return { ok: false, errorPayload: { error: 'Could not resolve location', location } };
            }
            const results = await client.queryNearbyTraffic(resolved.latitude, resolved.longitude, radius);
            const sliced = results.slice(0, 20).map(trafficToJson);
            payload.city_traffic = {
              query_location: {
                latitude: resolved.latitude,
                longitude: resolved.longitude,
                resolved_name: resolved.resolvedName,
              },
              radius_m: radius,
              total_matching: results.length,
              returned_count: sliced.length,
              traffic: sliced,
              coverage_note:
                results.length === 0
                  ? `No active VD or CMS sensors reported live data within ${radius}m. Do not assume traffic is smooth solely from empty sensor results.`
                  : undefined,
            };
          }

          // 2. Highway / Freeway traffic if highway_name provided OR no location given
          if (highwayName || !location) {
            payload.highway_traffic = await client.queryHighwayTraffic({
              highwayName,
              scope,
            });
          }

          return { ok: true, payload };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'Traffic query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 5. query_rail (THSR + TRA + Metro)
  // -------------------------------------------------------------------------
  mcp.tool('query_rail', {
    description:
      'Query REAL-TIME Taiwan rail transit via official TDX APIs: ' +
      '(1) "thsr" (高鐵): daily timetable + live standard/business seat availability between origin & destination; ' +
      '(2) "tra" (台鐵): live station arrival/departure board with real-time delay_minutes; ' +
      '(3) "metro" (捷運): live train arrival countdown for TRTC (台北捷運), TYMC (桃捷), TMRT (中捷), KRTC/KLRT (高雄捷運/輕軌).',
    inputSchema: {
      type: 'object',
      properties: {
        system: {
          type: 'string',
          description: 'Rail system: "thsr" (高鐵), "tra" (台鐵), or "metro" (捷運).',
          enum: ['thsr', 'tra', 'metro'],
        },
        station: {
          type: 'string',
          description: 'Station name for TRA or Metro (e.g. "台北", "板橋", "台北小巨蛋").',
        },
        origin: {
          type: 'string',
          description: 'Origin station name for THSR (e.g. "台北", "板橋", "台中").',
        },
        destination: {
          type: 'string',
          description: 'Destination station name for THSR (e.g. "左營", "台南", "台北").',
        },
        date: {
          type: 'string',
          description: 'Travel date for THSR in YYYY-MM-DD (defaults to today in Asia/Taipei).',
        },
        time_after: {
          type: 'string',
          description: 'Optional earliest departure time for THSR in HH:MM (e.g. "18:00").',
        },
        metro_system: {
          type: 'string',
          description: 'Metro operator code when system="metro": TRTC (default), TYMC, TMRT, KRTC, KLRT.',
          enum: ['TRTC', 'TYMC', 'TMRT', 'KRTC', 'KLRT'],
        },
      },
      required: ['system'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_rail', async (client) => {
        const system = String(args?.system ?? '') as 'thsr' | 'tra' | 'metro';
        if (!['thsr', 'tra', 'metro'].includes(system)) {
          return { ok: false, errorPayload: { error: 'system must be one of: thsr, tra, metro' } };
        }

        try {
          const railData = await client.queryRail({
            system,
            station: args?.station ? String(args.station) : undefined,
            origin: args?.origin ? String(args.origin) : undefined,
            destination: args?.destination ? String(args.destination) : undefined,
            date: args?.date ? String(args.date) : undefined,
            timeAfter: args?.time_after ? String(args.time_after) : undefined,
            metroSystem: args?.metro_system as any,
          });
          return { ok: true, payload: railData };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'Rail query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 6. plan_transit (north-Taiwan bus/metro/TRA + THSR feeder planning)
  // -------------------------------------------------------------------------
  mcp.tool('plan_transit', {
    description:
      'Plan a door-to-door transit trip in Taipei/New Taipei/Keelung using city buses, intercity buses, ' +
      'TRTC metro, and TRA, with up to 2 transfers and real-time first-boarding ETA. ' +
      'If the destination is an out-of-area THSR station (e.g. "高鐵台中站" / "台中"), plans a feeder to ' +
      'Nangang/Taipei/Banqiao plus the THSR train (timetable + standard/business seat status). ' +
      'Optionally checks a booked THSR train with booked_thsr and returns buffer/risk. When a feeder connects to the booked train ' +
      '(its point arrival is 10 minutes or more before the departure), the check uses one of those feeders: the one with the largest conservative buffer, ' +
      'which is not always the fastest itinerary. buffer_min_range is [conservative, optimistic] minutes before the departure. ' +
      'This order is the opposite of total_min_range. The null value is at index 0 (the conservative end) and means that the feeder arrival has no upper bound. ' +
      'The risk level uses the conservative end of buffer_min_range. ' +
      'Each leg is labelled realtime/scheduled/estimated. An estimated wait uses estimated_headway_min, which is a planner estimate and not an official headway. ' +
      'Each itinerary has an arrival range: total_min_range and arrival_time_range are [optimistic, conservative], and uncertainty_basis tells what the range includes. ' +
      'A null conservative end means no upper bound: the conservative case misses a fixed departure or the one vehicle of an upstream ETA, ' +
      'a realtime leg used the 1-minute grace after its ETA (grace: true), ' +
      'or its estimated-headway departure is after the 24:30 service limit. The range does not include ride-time variation. ' +
      'Metro covers the TRTC red/orange/green/blue/brown lines only (no Circular line, Airport MRT, or light rail). THSR is not per-train live delay.',
    inputSchema: {
      type: 'object',
      properties: {
        origin: {
          type: 'string',
          description: 'Origin: "lat,lon", Taiwan place/address, or Google/Apple Maps URL.',
        },
        destination: {
          type: 'string',
          description:
            'Destination: "lat,lon", Taiwan place/address, or a THSR station name (e.g. "高鐵台中站", "台中").',
        },
        depart_at: {
          type: 'string',
          description: 'Optional departure time as ISO 8601. Defaults to now in Asia/Taipei.',
        },
        max_transfers: {
          type: 'number',
          description:
            'Maximum number of transfers (ride segments minus 1), 0-2. Defaults to 2. A THSR ride counts as a ride segment.',
        },
        max_walk_m: {
          type: 'number',
          description:
            'Walking limit in meters (straight line x1.35). It applies to each walking leg and to the total walking of the trip. Defaults to 1000. Range 100-1500.',
        },
        prefer: {
          type: 'string',
          description: 'Ranking preference: "fastest" (default) or "fewest_transfers".',
          enum: ['fastest', 'fewest_transfers'],
        },
        booked_thsr: {
          type: 'object',
          description:
            'Optional booked THSR train anchor. Plans the feeder to from_station and returns buffer_min/risk_level.',
          properties: {
            train_no: { type: 'string', description: 'THSR train number, e.g. "0621".' },
            date: { type: 'string', description: 'Travel date YYYY-MM-DD.' },
            from_station: { type: 'string', description: 'Booked origin THSR station, e.g. "台北".' },
            to_station: { type: 'string', description: 'Booked destination THSR station, e.g. "左營".' },
          },
          required: ['train_no', 'date', 'from_station', 'to_station'],
        },
      },
      required: ['origin', 'destination'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'plan_transit', async (client) => {
        const originText = String(args?.origin ?? '').trim();
        const destinationText = String(args?.destination ?? '').trim();
        if (!originText || !destinationText) {
          return {
            ok: false,
            errorPayload: { error: 'origin and destination are required', code: 'insufficient_data' },
          };
        }

        const originResolved = await resolveLocation(originText);
        if (!originResolved) {
          return {
            ok: false,
            errorPayload: {
              error: 'Could not resolve origin',
              code: 'insufficient_data',
              origin: originText,
            },
          };
        }

        const destinationResolved = await resolveLocation(destinationText);
        if (
          !destinationResolved &&
          !looksLikeThsrStation(destinationText) &&
          !args?.booked_thsr
        ) {
          return {
            ok: false,
            errorPayload: {
              error: 'Could not resolve destination',
              code: 'insufficient_data',
              destination: destinationText,
              hint: 'Provide coordinates, a Taiwan place name, or a THSR station such as "高鐵台中站".',
            },
          };
        }

        const rawBooked = args?.booked_thsr;
        const bookedThsr =
          rawBooked && typeof rawBooked === 'object'
            ? {
                train_no: String(rawBooked.train_no ?? ''),
                date: String(rawBooked.date ?? ''),
                from_station: String(rawBooked.from_station ?? ''),
                to_station: String(rawBooked.to_station ?? ''),
              }
            : undefined;

        try {
          const payload = await client.planTransit({
            origin: {
              lat: originResolved.latitude,
              lon: originResolved.longitude,
              name: originResolved.resolvedName,
            },
            destination: destinationResolved
              ? {
                  lat: destinationResolved.latitude,
                  lon: destinationResolved.longitude,
                  name: destinationResolved.resolvedName,
                  text: destinationText,
                }
              : { text: destinationText },
            departAt: args?.depart_at ? String(args.depart_at) : undefined,
            maxTransfers:
              args?.max_transfers !== undefined ? Number(args.max_transfers) : undefined,
            maxWalkM: args?.max_walk_m !== undefined ? Number(args.max_walk_m) : undefined,
            prefer: args?.prefer === 'fewest_transfers' ? 'fewest_transfers' : 'fastest',
            bookedThsr,
          });
          return { ok: true, payload };
        } catch (error) {
          const code = (error as { code?: string })?.code || 'upstream_error';
          return {
            ok: false,
            errorPayload: {
              error: 'Transit planning failed',
              code,
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // Resource: coverage guide
  // -------------------------------------------------------------------------
  if (typeof mcp.resource === 'function') {
    mcp.resource(
      'trafficbot://coverage',
      {
        name: 'Taiwan TDX Coverage Guide',
        description: 'Coverage notes for Taiwan 22 cities/counties (parking, YouBike, bus, road traffic, rail, transit planning).',
        mimeType: 'application/json',
      },
      () => ({
        contents: [
          {
            uri: 'trafficbot://coverage',
            mimeType: 'application/json',
            text: JSON.stringify({
              tools: [
                'query_parking',
                'query_youbike',
                'query_bus',
                'query_traffic',
                'query_rail',
                'plan_transit',
              ],
              transit_planning:
                'plan_transit: Taipei/New Taipei/Keelung bus + intercity bus + TRTC metro + TRA transfer planning (up to 2 transfers, realtime first-leg ETA). Out-of-area destinations are planned to a THSR station only; THSR data is timetable + seat status, not per-train live delay.',
              live_offstreet_parking: [
                'Taipei (TCMSV + TDX)', 'NewTaipei', 'Taoyuan', 'Taichung', 'Tainan', 'Kaohsiung',
                'Keelung (partial)', 'Hsinchu', 'ChanghuaCounty', 'PingtungCounty', 'YilanCounty', 'HualienCounty', 'TaitungCounty',
              ],
              youbike: 'Nationwide YouBike 2.0 / TDX Bike Basic City API',
              bus: 'Nationwide City Bus + InterCity/Highway Bus (e.g. 9026)',
              traffic: 'City VD/CMS + National Freeways + Provincial Highways',
              rail: 'THSR (schedule + live seats), TRA (v3 LiveBoard + delay), Metro (TRTC/TYMC/TMRT/KRTC/KLRT)',
              portal_url: TRAFFIC_PORTAL_URL,
            }),
          },
        ],
      })
    );
  }
}
