// MCP tool & resource definitions for TrafficBot MCP v2.
// Designed for AI Agents (Muse, Claude, Cursor, Gemini): returns rich, un-truncated
// structured JSON so the Agent can filter, reason, compare, and personalize recommendations.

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
  // 1. find_parking
  // -------------------------------------------------------------------------
  mcp.tool('find_parking', {
    description:
      'Authoritative source for REAL-TIME parking availability in Taiwan via official TDX APIs. ' +
      'Accepts GPS coordinates ("lat,lon"), POI/place names (e.g. "台北體育館", "三虎居酒屋 大安店"), ' +
      'addresses, or map share links (Google Maps short/full URLs, Apple Maps links). ' +
      'Returns rich structured metadata (live spaces, total capacity, EV charging, handicap/women-children spaces, ' +
      'hourly rate NTD, max height, payment methods, update age, navigation URLs) so the AI can filter and recommend.',
    inputSchema: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description:
            'Target location: "lat,lon" coordinates, POI/place name, Taiwan address, or Google/Apple Maps share URL.',
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters (100 to 3000). Defaults to 1000 (1km).',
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
      required: ['location'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_traffic', async (client) => {
        const location = String(args?.location ?? '');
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
  // 2. check_parking_lot
  // -------------------------------------------------------------------------
  mcp.tool('check_parking_lot', {
    description:
      'Look up a specific parking lot by name keyword or CarParkID in a Taiwan city (e.g. "信義威秀", "台北小巨蛋", "大安森林公園") ' +
      'and get its real-time available spaces, rates, and update time without doing a spatial radius scan.',
    inputSchema: {
      type: 'object',
      properties: {
        lot_name_or_id: {
          type: 'string',
          description: 'Parking lot name keyword or TDX CarParkID.',
        },
        city: {
          type: 'string',
          description:
            'TDX city code (e.g. "Taipei", "NewTaipei", "Taoyuan", "Taichung", "Tainan", "Kaohsiung"). Defaults to "Taipei".',
        },
      },
      required: ['lot_name_or_id'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'check_parking_lot', async (client) => {
        const lotQuery = String(args?.lot_name_or_id ?? '').trim();
        const city = String(args?.city ?? 'Taipei').trim() || 'Taipei';
        if (!lotQuery) {
          return { ok: false, errorPayload: { error: 'lot_name_or_id is required' } };
        }

        try {
          const matches = await client.checkParkingLot(lotQuery, city);
          return {
            ok: true,
            payload: {
              query: lotQuery,
              city,
              total_found: matches.length,
              parking_lots: matches.map(parkingToRichJson),
            },
          };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'check_parking_lot failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 3. find_bikeshare
  // -------------------------------------------------------------------------
  mcp.tool('find_bikeshare', {
    description:
      'Find nearby YouBike 2.0 / public bikeshare stations in Taiwan with REAL-TIME available bikes ' +
      '(including e-bikes if available) and empty return docks. Ideal for Park-and-Ride recommendations ' +
      'when parking near the destination is full or expensive.',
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
      return await executeWithTrialTracking(ctx, 'find_bikeshare', async (client) => {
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
              error: 'Bikeshare query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 4. query_traffic
  // -------------------------------------------------------------------------
  mcp.tool('query_traffic', {
    description:
      'Authoritative source for REAL-TIME city road traffic conditions in Taiwan via official TDX APIs. ' +
      'Accepts "lat,lon", POI names, addresses, or Google/Apple Maps links. Returns nearby road speed, ' +
      'congestion status (smooth/slow/congested), and CMS sign messages.',
    inputSchema: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description: 'Location: "lat,lon", POI/place name, address, or Google/Apple Maps link.',
        },
        radius: {
          type: 'number',
          description: 'Search radius in meters (100 to 3000). Defaults to 1000.',
        },
      },
      required: ['location'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_traffic', async (client) => {
        const location = String(args?.location ?? '');
        const radius = normalizeRadius(args?.radius, 1000);

        const resolved = await resolveLocation(location);
        if (!resolved) {
          return { ok: false, errorPayload: { error: 'Could not resolve location', location } };
        }

        try {
          const results = await client.queryNearbyTraffic(resolved.latitude, resolved.longitude, radius);
          const sliced = results.slice(0, 20).map(trafficToJson);
          return {
            ok: true,
            payload: {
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
            },
          };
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
  // 5. query_freeway
  // -------------------------------------------------------------------------
  mcp.tool('query_freeway', {
    description:
      'Query REAL-TIME Taiwan National Freeway (國道1號/3號/5號 etc.) traffic speeds, congested sections, ' +
      'and highway CMS incident/construction alerts via TDX.',
    inputSchema: {
      type: 'object',
      properties: {
        freeway_name: {
          type: 'string',
          description: 'Optional freeway or section filter (e.g. "國道1號", "國道5號", "五股", "圓山"). Omit for nationwide congested sections.',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // deno-lint-ignore no-explicit-any
    handler: async (args: any, ctx?: any) => {
      return await executeWithTrialTracking(ctx, 'query_freeway', async (client) => {
        const filter = args?.freeway_name ? String(args.freeway_name) : undefined;
        try {
          const freewayData = await client.queryFreewayTraffic(filter);
          return {
            ok: true,
            payload: {
              filter: filter || 'all_congested',
              ...freewayData,
            },
          };
        } catch (error) {
          return {
            ok: false,
            errorPayload: {
              error: 'Freeway query failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      });
    },
  });

  // -------------------------------------------------------------------------
  // 6. query_bus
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
          description: 'Bus route name (e.g. "299", "307", "紅30", "藍1"). Optional if location or stop_name is given.',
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
          description: 'TDX city code (e.g. "Taipei", "NewTaipei", "Taichung", "Kaohsiung"). Defaults to "Taipei" (or inferred from location).',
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
            errorPayload: {
              error: 'At least one of route_name, stop_name, or location is required',
            },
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
                latitude !== undefined
                  ? { latitude, longitude, resolved_name: resolvedName }
                  : undefined,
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
  // Resource: coverage guide
  // -------------------------------------------------------------------------
  if (typeof mcp.resource === 'function') {
    mcp.resource(
      'trafficbot://coverage',
      {
        name: 'Taiwan TDX Coverage Guide',
        description: 'Coverage notes for Taiwan 22 cities/counties (live parking, on-street, YouBike, freeway).',
        mimeType: 'application/json',
      },
      () => ({
        contents: [
          {
            uri: 'trafficbot://coverage',
            mimeType: 'application/json',
            text: JSON.stringify({
              live_offstreet_parking: [
                'Taipei (via TCMSV + TDX)',
                'NewTaipei',
                'Taoyuan',
                'Taichung',
                'Tainan',
                'Kaohsiung',
                'Keelung (partial)',
                'Hsinchu',
                'ChanghuaCounty',
                'PingtungCounty',
                'YilanCounty',
                'HualienCounty',
                'TaitungCounty',
              ],
              bikeshare: 'Nationwide YouBike 2.0 / TDX Bike NearBy API',
              freeway: 'Nationwide Freeway 1, 3, 5, etc. live sections & CMS',
              portal_url: TRAFFIC_PORTAL_URL,
            }),
          },
        ],
      })
    );
  }
}
