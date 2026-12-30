// Pure transit planning logic for plan_transit.
//
// This module is intentionally dependency-free (no Deno, env, network, or
// Supabase imports) so it can be unit tested with plain `deno test`.
//
// Time model: all `departMin` / `departures[].departMin` values are minutes
// since midnight in Asia/Taipei. Values may exceed 1440 for after-midnight
// trips (e.g. 1500 = 01:00 next day).

export type PlanMode = 'bus' | 'intercity_bus' | 'metro' | 'tra' | 'thsr';
export type TimeSource = 'realtime' | 'scheduled' | 'estimated';
export type PlanPreference = 'fastest' | 'fewest_transfers';
export type PlanFailureReason = 'no_route' | 'no_service';
export type NodeKind = 'bus' | 'metro' | 'tra' | 'thsr' | 'origin' | 'destination';

export interface PlanStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  kind: NodeKind;
}

export interface PlanPatternStop {
  stopId: string;
  seq: number;
  /** Scheduled arrival/departure at this stop (TRA), minutes since midnight. */
  arriveMin?: number;
  departMin?: number;
  /**
   * Path distance from the previous stop of the pattern, in metres. Set when
   * stops between the two were removed, so the ride time keeps the full path.
   */
  pathFromPrevM?: number;
}

export interface PlanDeparture {
  stopId: string;
  departMin: number;
}

export interface PlanPattern {
  id: string;
  mode: PlanMode;
  routeName: string;
  direction?: string;
  stops: PlanPatternStop[];
  /**
   * Planner estimate of the headway in minutes. It is never an official
   * timetable headway. 0 means the pattern has no headway estimate.
   */
  estimatedHeadwayMin: number;
  speedKmh: number;
  dwellSec: number;
  /** Scheduled departures. When present, the headway estimate is not used. */
  departures?: PlanDeparture[];
  /**
   * Optional alternative-diversification family. TRA uses route line or
   * train-type + direction so every train is not its own family.
   */
  family?: string;
}

export interface PlanLegEndpoint {
  stopId: string;
  name: string;
  lat: number;
  lon: number;
}

export interface PlanLeg {
  type: 'walk' | 'ride';
  mode?: PlanMode;
  routeName?: string;
  direction?: string;
  from: PlanLegEndpoint;
  to: PlanLegEndpoint;
  /** HH:MM (Asia/Taipei). */
  depart: string;
  /** HH:MM (Asia/Taipei). */
  arrive: string;
  wait_min?: number;
  ride_min?: number;
  /** Headway used for an estimated wait. Never an official timetable headway. */
  estimated_headway_min?: number;
  walk_m?: number;
  /** [min, max] minutes for the walking estimate. */
  walk_min_range?: [number, number];
  walk_method?: string;
  time_source: TimeSource;
  /** True when the ride time comes from S2S/timetable while the wait is estimated. */
  scheduled_ride?: boolean;
  /** True when a departed realtime ETA was accepted within the 1-minute grace. */
  grace?: boolean;
  /**
   * True when the wait is longer than the headway estimate because a realtime
   * ETA at an earlier stop of the route shows that no vehicle can be here
   * sooner. time_source is then `estimated`, and the wait is that ETA plus the
   * estimated ride time to this stop.
   */
  wait_from_upstream_eta?: boolean;
  /** Alternative-diversification family (e.g. TRA line or train type + direction). */
  family?: string;
  train_no?: string;
  standard_seat_status?: string;
  business_seat_status?: string;
}

export interface PlanItinerary {
  legs: PlanLeg[];
  total_min: number;
  transfers: number;
  rank_reason: string;
}

export interface PlanItinerariesInput {
  stops: PlanStop[];
  patterns: PlanPattern[];
  origin: { lat: number; lon: number; name?: string };
  destination: { lat: number; lon: number; name?: string };
  departMin: number;
  maxTransfers?: number;
  /**
   * Maximum number of ride legs. Defaults to maxTransfers + 1. A THSR feeder
   * search passes maxTransfers so the THSR ride fits in the transfer budget.
   * 0 allows a walk-only result.
   */
  maxRides?: number;
  maxWalkM?: number;
  prefer?: PlanPreference;
  /**
   * Legacy relative realtime waits in minutes. Looked up as
   * `${pattern.id}:${stopId}` first, then `pattern.id`.
   */
  realtimeWaits?: Record<string, number>;
  /**
   * Realtime arrivals as absolute minutes in the same frame as departMin.
   * Looked up as `${pattern.id}:${stopId}` for bus and TRA. Metro uses
   * `${pattern.id}:${boardStopId}:${alightStopId}`. A short-turn train is
   * then never used for an alighting stop after its terminal.
   * An arrival applies to each boarding that gets to the stop no later than
   * one minute after it. The caller gives arrivals only for stops near the
   * origin, so in practice this is the first boarding.
   */
  realtimeDepartures?: Record<string, number>;
  /**
   * Current time in the same frame as departMin. Used to gate realtime ETA
   * to departures within 30 minutes. Omit when the caller has already gated.
   */
  nowMin?: number;
  /** `${pattern.id}:${stopId}` -> true when realtime says there is no more service. */
  blockedBoardings?: Record<string, boolean>;
  /** Metro station-to-station minutes, keyed `${pattern.id}:${fromStopId}:${toStopId}`. */
  s2sMinutes?: Record<string, number>;
  /**
   * Optional walking-time overrides (e.g. TDX LineTransfer), keyed
   * `${fromStopId}|${toStopId}`; the reverse direction is also accepted.
   */
  walkTimeOverrides?: Record<string, number>;
  /**
   * Optional graph built once with buildPlanGraph(). Callers that search the
   * same stops/patterns for several destinations should reuse this.
   */
  preparedGraph?: PlanGraph;
  /** Shared work counter for several calls of one request. See MAX_SEARCH_STEPS. */
  searchBudget?: { steps: number };
}

export interface PlanItinerariesResult {
  itineraries: PlanItinerary[];
  reason?: PlanFailureReason;
  /** True when a search stopped at MAX_SEARCH_STEPS. The result can be incomplete. */
  search_truncated?: boolean;
}

export interface WalkEstimate {
  distance_m: number;
  minutes: number;
  min_minutes: number;
  max_minutes: number;
  method: string;
}

export interface BookedThsrAssessment {
  buffer_min: number;
  risk_level: 'ok' | 'tight' | 'at_risk';
  suggested_action: string;
}

export interface BusStopRecord {
  /** Globally unique stop key. City and intercity must use StopUID. */
  stopUid: string;
  stopId?: string;
  stationId?: string;
  name: string;
  lat: number;
  lon: number;
  /** Feed scope, e.g. Taipei / NewTaipei / Keelung / InterCity. */
  scope?: string;
}

export interface BusRouteStopRef {
  stopUid?: string;
  stopId?: string;
}

export interface AggregatedBusStops {
  nodes: PlanStop[];
  stopUidToNode: Map<string, string>;
}

export interface PatternFilterInput {
  patterns: PlanPattern[];
  stops: PlanStop[];
  origin: { lat: number; lon: number };
  destination: { lat: number; lon: number };
  railStations?: Array<{ lat: number; lon: number }>;
  /** Walking reach around the origin. */
  seedRadiusM?: number;
  transferRadiusM?: number;
  /** Walking reach around each destination centre. Defaults to seedRadiusM. */
  destinationRadiusM?: number;
  maxPatterns?: number;
  maxNodes?: number;
  /** More destination centres, e.g. each candidate THSR feeder station. */
  extraSeedCenters?: Array<{ lat: number; lon: number }>;
  /** Same meaning as extraSeedCenters. */
  extraDestinationCenters?: Array<{ lat: number; lon: number }>;
  /** Trip start. A cut then keeps the soonest scheduled patterns. */
  departMin?: number;
}

export interface PatternFilterResult {
  patterns: PlanPattern[];
  stops: PlanStop[];
  warnings: string[];
  truncated: boolean;
  counts: {
    inputPatterns: number;
    inputStops: number;
    seedStops: number;
    firstLayerPatterns: number;
    transferStops: number;
    secondLayerPatterns: number;
    outputPatterns: number;
    outputNodes: number;
  };
}

const ORIGIN_ID = '__origin__';
const DESTINATION_ID = '__destination__';
const WALK_METHOD = 'straight_line_x1.35_80m_per_min';
const TRANSFER_METHOD = 'tdx_line_transfer_table';
const MAX_SERVICE_MIN = 24 * 60 + 30; // 24:30
export const HEADWAY_SERVICE_START_MIN = 5 * 60; // 05:00
export const HEADWAY_SERVICE_END_MIN = 24 * 60 + 30; // 24:30
export const DEFAULT_MAX_PATTERNS = 250;
export const DEFAULT_MAX_NODES = 4000;
export const MAX_WALK_LIMIT_M = 1500;
export const MAX_SCHEDULED_WAIT_MIN = 90;
export const THSR_MIN_TRANSFER_MIN = 10;
/**
 * Planner estimates of the headway in minutes, by mode. They are fixed
 * values, not official headways and not timetable data.
 */
export const ESTIMATED_HEADWAY_MIN = { bus: 12, intercity_bus: 30, metro: 4 } as const;
export const ESTIMATED_HEADWAY_WARNING =
  `公車/客運/捷運沒有即時或表定資料時，等待時間以 estimated_headway_min（市區公車 ${ESTIMATED_HEADWAY_MIN.bus}、客運 ${ESTIMATED_HEADWAY_MIN.intercity_bus}、捷運 ${ESTIMATED_HEADWAY_MIN.metro} 分）的一半估算；此值為估計值，非官方班距，該段 time_source 標為 estimated。`;
export const METRO_COVERAGE_WARNING =
  '捷運僅含北捷紅/橘/綠/藍/棕線；不含環狀線、機場捷運（機捷）與輕軌，相關行程請自行補上。';
/**
 * Candidate labels that the searches can make. One planItineraries call has
 * this budget, or several calls share it through `searchBudget`. A search
 * over the limit stops and the result reports search_truncated.
 */
export const MAX_SEARCH_STEPS = 1500000;
/** Stop names per feed in one realtime ETA query. */
export const ETA_STOP_NAMES_PER_FEED = 8;
export const MAX_WALK_NEIGHBORS = 12;
/** Slots of the 12 that go to the nearest rail nodes first. */
export const RAIL_NEIGHBOR_RESERVE = 4;

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLambda = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Walking estimate: straight-line distance x1.35 detour factor at 80 m/min.
 * The range uses 70-90 m/min so callers can show an honest interval.
 */
export function walkEstimate(straightM: number): WalkEstimate {
  const distance = Math.max(0, Math.round((Number.isFinite(straightM) ? straightM : 0) * 1.35));
  if (distance === 0) {
    return { distance_m: 0, minutes: 0, min_minutes: 0, max_minutes: 0, method: WALK_METHOD };
  }
  const minutes = distance / 80;
  const minMinutes = Math.max(1, Math.floor(distance / 90));
  const maxMinutes = Math.max(minMinutes, Math.ceil(distance / 70));
  return {
    distance_m: distance,
    minutes,
    min_minutes: minMinutes,
    max_minutes: maxMinutes,
    method: WALK_METHOD,
  };
}

/**
 * Headway-style bus/metro service is only usable inside the strict service
 * window 05:00-24:30. There is no 00:00-00:30 previous-service-day tail.
 */
export function isHeadwayServiceTime(min: number): boolean {
  if (!Number.isFinite(min)) return false;
  return min >= HEADWAY_SERVICE_START_MIN && min <= HEADWAY_SERVICE_END_MIN;
}

/** Route-name key: no whitespace, 臺 folded to 台, lower case. */
export function normalizeRouteName(routeName: string): string {
  return String(routeName ?? '')
    .replace(/\s+/g, '')
    .replace(/臺/g, '台')
    .toLowerCase();
}

/**
 * Route-name family used to diversify alternatives. Numeric prefixes are the
 * family key, so 966, 966A, and 966副 are the same family.
 */
export function routeFamily(routeName: string): string {
  const value = normalizeRouteName(routeName);
  const numeric = value.match(/^(\d+)/);
  if (numeric) return numeric[1];
  const stripped = value.replace(/副$/, '').replace(/[a-z]+$/, '');
  return stripped || value;
}

export const METRO_LINE_NAMES: Record<string, string> = {
  R: 'R淡水信義線',
  O: 'O中和新蘆線',
  G: 'G松山新店線',
  BL: 'BL板南線',
  BR: 'BR文湖線',
  Y: 'Y環狀線',
};

export function metroLineName(lineId: string, fallback?: string): string {
  return METRO_LINE_NAMES[lineId] || fallback || lineId;
}

/** Scope-prefix a StopUID so city and InterCity feeds cannot collide. */
export function scopedStopUid(scope: string | undefined, stopUid: string): string {
  const uid = String(stopUid ?? '');
  const sc = String(scope ?? '').trim();
  if (!sc || !uid) return uid;
  return uid.startsWith(`${sc}:`) ? uid : `${sc}:${uid}`;
}

const TRA_TRIP_LINES: Record<string, string> = { '1': '山線', '2': '海線', '3': '成追線' };

/**
 * TRA alternative family. The route line (山線/海線) is used when the feed
 * gives one. TripLine 0 means the train uses neither line, so the family is
 * then train type + direction. A train number is never a family.
 */
export function traRouteFamily(info: {
  lineName?: string;
  tripLine?: string;
  trainType?: string;
  direction?: string;
  firstStationId?: string;
  lastStationId?: string;
}): string {
  const line = String(info.lineName ?? '').trim();
  if (line) return `tra:line:${line}`;
  const tripLine = TRA_TRIP_LINES[String(info.tripLine ?? '').trim()];
  if (tripLine) return `tra:line:${tripLine}`;
  const type = String(info.trainType ?? '').trim() || 'train';
  const direction =
    String(info.direction ?? '').trim() ||
    `${String(info.firstStationId ?? '')}>${String(info.lastStationId ?? '')}`;
  return `tra:type:${type}:${direction}`;
}

export interface EtaEntry {
  minutes: number;
  /** Terminal station ID of the train, when the feed gives one. */
  destinationId?: string;
}

/**
 * Metro terminal-aware ETA selection.
 *
 * `sequence` is the pattern stop order in the direction of travel. A train is
 * usable only when its terminal is at or after the alighting stop. A terminal
 * outside the pattern is usable only when `adjacency` shows that it lies after
 * the last pattern stop. An entry without a terminal is never used, because
 * the feed direction does not prove that the train reaches the alighting stop.
 */
export function selectTerminalAwareEta(
  entries: EtaEntry[],
  sequence: string[],
  alightIndex: number,
  adjacency?: Map<string, Set<string>>
): number | undefined {
  if (alightIndex < 1 || alightIndex >= sequence.length) return undefined;

  const beyondCache = new Map<string, boolean>();
  const isBeyondPatternEnd = (terminalId: string): boolean => {
    const cached = beyondCache.get(terminalId);
    if (cached !== undefined) return cached;
    let found = false;
    if (adjacency) {
      // Search from the last stop without going back through the pattern.
      const visited = new Set<string>(sequence.slice(0, -1));
      const queue = [sequence[sequence.length - 1]];
      while (queue.length > 0 && !found) {
        const node = queue.pop()!;
        if (visited.has(node)) continue;
        visited.add(node);
        if (node === terminalId) found = true;
        for (const next of adjacency.get(node) || []) {
          if (!visited.has(next)) queue.push(next);
        }
      }
    }
    beyondCache.set(terminalId, found);
    return found;
  };

  let best: number | undefined;
  for (const entry of entries) {
    if (!entry || !entry.destinationId) continue;
    if (!Number.isFinite(entry.minutes) || entry.minutes < 0) continue;
    const terminalIndex = sequence.indexOf(entry.destinationId);
    const serves =
      terminalIndex >= 0 ? terminalIndex >= alightIndex : isBeyondPatternEnd(entry.destinationId);
    if (!serves) continue;
    if (best === undefined || entry.minutes < best) best = entry.minutes;
  }
  return best;
}

/** Number of transfers once the THSR ride is appended to a feeder. */
export function thsrCombinedTransfers(feeder: Pick<PlanItinerary, 'legs' | 'transfers'>): number {
  const hasFeederRide = feeder.legs.some((leg) => leg.type === 'ride');
  return feeder.transfers + (hasFeederRide ? 1 : 0);
}

/**
 * Wait between feeder arrival and THSR departure. Null when the wait is less
 * than the 10-minute minimum, which includes a departure before the arrival.
 */
export function thsrConnectionWait(
  feederArrivalMin: number,
  thsrDepartureMin: number
): number | null {
  const wait = thsrDepartureMin - feederArrivalMin;
  return Number.isFinite(wait) && wait >= THSR_MIN_TRANSFER_MIN ? wait : null;
}

/**
 * Earliest train that the feeder can connect to. The wait must be at least 10
 * minutes and at most `maxWaitMin`. A longer scheduled wait is not a usable
 * connection.
 */
export function pickThsrTrain<T extends { _depMin: number }>(
  feederArrivalMin: number,
  trains: T[],
  maxWaitMin: number = MAX_SCHEDULED_WAIT_MIN
): T | undefined {
  let best: T | undefined;
  for (const train of trains) {
    const wait = thsrConnectionWait(feederArrivalMin, train._depMin);
    if (wait === null || wait > maxWaitMin + 1e-9) continue;
    if (!best || train._depMin < best._depMin) best = train;
  }
  return best;
}

export interface ThsrTrainLeg {
  trainNo: string;
  /** Minutes in the same frame as the trip departMin. */
  depMin: number;
  arrMin: number;
  standardSeatStatus?: string;
  businessSeatStatus?: string;
}

/**
 * Append a THSR ride to a feeder itinerary. Returns null when the feeder
 * arrives less than 10 minutes before the train, when the train arrives before
 * it departs, or when the transfers (THSR included) exceed maxTransfers.
 */
export function combineFeederWithThsr(input: {
  feeder: PlanItinerary;
  departMin: number;
  maxTransfers: number;
  from: PlanLegEndpoint;
  to: PlanLegEndpoint;
  train: ThsrTrainLeg;
  /** Upper limit for the wait. Omit for a booked train. */
  maxWaitMin?: number;
}): PlanItinerary | null {
  const { feeder, departMin, train } = input;
  const feederArrival = departMin + feeder.total_min;
  const wait = thsrConnectionWait(feederArrival, train.depMin);
  if (wait === null) return null;
  if (input.maxWaitMin !== undefined && wait > input.maxWaitMin + 1e-9) return null;
  if (!Number.isFinite(train.arrMin) || train.arrMin < train.depMin) return null;
  const transfers = thsrCombinedTransfers(feeder);
  if (transfers > input.maxTransfers) return null;
  const total = Math.round(train.arrMin - departMin);
  const leg: PlanLeg = {
    type: 'ride',
    mode: 'thsr',
    routeName: `高鐵 ${train.trainNo}`,
    from: input.from,
    to: input.to,
    depart: formatHHMM(train.depMin),
    arrive: formatHHMM(train.arrMin),
    wait_min: Math.round(wait),
    ride_min: Math.round(train.arrMin - train.depMin),
    time_source: 'scheduled',
    train_no: train.trainNo,
    standard_seat_status: train.standardSeatStatus,
    business_seat_status: train.businessSeatStatus,
  };
  return {
    legs: [...feeder.legs, leg],
    total_min: total,
    transfers,
    rank_reason: `經${input.from.name}站轉高鐵 ${train.trainNo}，全程約 ${total} 分`,
  };
}

/**
 * Aggregate per-route bus stops into station-level nodes.
 *
 * StationID is the preferred station key. Stops without StationID fall back
 * to a stop-name + ~100 m coordinate grid key. The returned map is keyed by
 * scope-prefixed StopUID so city and intercity stops cannot collide.
 */
export function aggregateBusStops(
  stops: BusStopRecord[],
  options?: { gridM?: number }
): AggregatedBusStops {
  const gridM = Math.max(10, options?.gridM ?? 100);
  const stopUidToNode = new Map<string, string>();
  const nodeMap = new Map<
    string,
    { id: string; name: string; latSum: number; lonSum: number; count: number }
  >();

  for (const stop of stops) {
    if (!stop || !stop.stopUid || !stop.name) continue;
    if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
    const stationId = String(stop.stationId ?? '').trim();
    const scope = String(stop.scope ?? '').trim();
    let nodeId: string;
    if (stationId) {
      nodeId = scope ? `bus:${scope}:station:${stationId}` : `bus:station:${stationId}`;
    } else {
      const cosLat = Math.cos((stop.lat * Math.PI) / 180) || 1;
      const gx = Math.round((stop.lon * 111320 * cosLat) / gridM);
      const gy = Math.round((stop.lat * 110540) / gridM);
      nodeId = `bus:grid:${stop.name.trim()}:${gx}:${gy}`;
    }

    stopUidToNode.set(scopedStopUid(scope, stop.stopUid), nodeId);
    const existing = nodeMap.get(nodeId);
    if (existing) {
      existing.latSum += stop.lat;
      existing.lonSum += stop.lon;
      existing.count += 1;
    } else {
      nodeMap.set(nodeId, {
        id: nodeId,
        name: stop.name,
        latSum: stop.lat,
        lonSum: stop.lon,
        count: 1,
      });
    }
  }

  const nodes: PlanStop[] = [];
  for (const node of nodeMap.values()) {
    nodes.push({
      id: node.id,
      name: node.name,
      lat: node.latSum / node.count,
      lon: node.lonSum / node.count,
      kind: 'bus',
    });
  }
  return { nodes, stopUidToNode };
}

/**
 * Resolve a route's StopUID references to aggregated node IDs, dropping
 * consecutive duplicates. `stopIdToUid` must be scoped to a single agency;
 * it is only a fallback for feeds that omit StopUID.
 */
export function resolveBusRouteStops(
  refs: BusRouteStopRef[],
  stopUidToNode: Map<string, string>,
  stopIdToUid?: Map<string, string>,
  scope?: string
): string[] {
  const nodeIds: string[] = [];
  const lookupUid = (uid: string): string | undefined => {
    if (!uid) return undefined;
    const scoped = scopedStopUid(scope, uid);
    return stopUidToNode.get(scoped) ?? stopUidToNode.get(uid);
  };
  for (const ref of refs) {
    let nodeId = ref.stopUid ? lookupUid(ref.stopUid) : undefined;
    if (!nodeId && ref.stopId) {
      const scopedUid = stopIdToUid?.get(ref.stopId);
      if (scopedUid) nodeId = lookupUid(scopedUid);
    }
    if (!nodeId) continue;
    if (nodeIds.length > 0 && nodeIds[nodeIds.length - 1] === nodeId) continue;
    nodeIds.push(nodeId);
  }
  return nodeIds;
}

/**
 * Stop names to query for realtime ETA, by feed scope. Each scope with a stop
 * inside `radiusM` of the origin gets its nearest distinct names. The scopes
 * are therefore the origin city, each adjacent city with a stop in reach, and
 * InterCity.
 */
export function selectEtaStopNames(
  stops: BusStopRecord[],
  origin: { lat: number; lon: number },
  radiusM: number,
  perScopeLimit: number = ETA_STOP_NAMES_PER_FEED
): Map<string, string[]> {
  const nearestByScope = new Map<string, Map<string, number>>();
  for (const stop of stops) {
    if (!stop || !stop.name || !stop.scope) continue;
    const distance = haversine(origin.lat, origin.lon, stop.lat, stop.lon);
    if (!(distance <= radiusM)) continue;
    const names = nearestByScope.get(stop.scope) || new Map<string, number>();
    const previous = names.get(stop.name);
    if (previous === undefined || distance < previous) names.set(stop.name, distance);
    nearestByScope.set(stop.scope, names);
  }
  const result = new Map<string, string[]>();
  for (const [scope, names] of nearestByScope) {
    result.set(
      scope,
      Array.from(names.entries())
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        .slice(0, Math.max(1, perScopeLimit))
        .map(([name]) => name)
    );
  }
  return result;
}

/** `stop_skipped` blocks one stop. The other statuses can block the whole pattern. */
export type BusBlockedStatus =
  | 'not_departed'
  | 'last_bus_passed'
  | 'no_service_today'
  | 'stop_skipped';

export interface BusEtaRecord {
  /** Feed scope of the record: Taipei / NewTaipei / Keelung / InterCity. */
  scope: string;
  routeName: string;
  /** Optional SubRouteUID from TDX. Preferred over RouteName when present. */
  subRouteUid?: string;
  /** Optional SubRouteName from TDX. Used when SubRouteUID is absent. */
  subRouteName?: string;
  /** outbound / inbound / loop. A record without a direction is not used. */
  direction?: string;
  stopUid?: string;
  stopId?: string;
  /** Minutes until the bus arrives. */
  estimateMin?: number;
  blockedStatus?: BusBlockedStatus;
}

export interface BusPatternRef {
  patternId: string;
  scope: string;
  routeName: string;
  subRouteUid?: string;
  subRouteName?: string;
  direction?: string;
  nodeIds: string[];
}

export interface BusEtaMapping {
  /** `${patternId}:${nodeId}` -> absolute arrival minute. */
  realtimeDepartures: Record<string, number>;
  /** `${patternId}:${nodeId}` -> true when the first boarding is not possible. */
  blockedBoardings: Record<string, boolean>;
  /** Patterns with a blocked status and no active ETA at any queried stop. */
  blockedPatterns: Array<{
    patternId: string;
    routeName: string;
    direction: string;
    status: BusBlockedStatus;
  }>;
}

/**
 * Attach bus ETA records to patterns. A record matches a pattern only when the
 * feed scope, direction, and subroute/route identity match and the pattern stops
 * at the node of the record. SubRouteUID is preferred when present, then
 * SubRouteName, falling back to RouteName only when subroute identity does not
 * conflict so a stopped branch never blocks sibling branches of the same route.
 */
export function mapBusEtaToPatterns(input: {
  records: BusEtaRecord[];
  patterns: BusPatternRef[];
  stopUidToNode: Map<string, string>;
  stopIdToUidByScope?: Map<string, Map<string, string>>;
  nowMin: number;
}): BusEtaMapping {
  const uidKey = (scope: string, subRouteUid: string, direction: string) =>
    `${scope}|${subRouteUid}|${direction}`;
  const nameKey = (scope: string, name: string, direction: string) =>
    `${scope}|${normalizeRouteName(name)}|${direction}`;

  const patternsBySubRouteUid = new Map<string, BusPatternRef[]>();
  const patternsBySubRouteName = new Map<string, BusPatternRef[]>();
  const patternsByRoute = new Map<string, BusPatternRef[]>();
  for (const pattern of input.patterns) {
    if (!pattern.direction) continue;
    const rKey = nameKey(pattern.scope, pattern.routeName, pattern.direction);
    const rList = patternsByRoute.get(rKey) || [];
    rList.push(pattern);
    patternsByRoute.set(rKey, rList);

    const subUid = String(pattern.subRouteUid ?? '').trim();
    if (subUid) {
      const uKey = uidKey(pattern.scope, subUid, pattern.direction);
      const uList = patternsBySubRouteUid.get(uKey) || [];
      uList.push(pattern);
      patternsBySubRouteUid.set(uKey, uList);
    }
    const subName = String(pattern.subRouteName ?? '').trim();
    if (subName) {
      const sKey = nameKey(pattern.scope, subName, pattern.direction);
      const sList = patternsBySubRouteName.get(sKey) || [];
      sList.push(pattern);
      patternsBySubRouteName.set(sKey, sList);
    }
  }

  const findCandidates = (record: BusEtaRecord): BusPatternRef[] => {
    const scope = record.scope;
    const direction = record.direction!;
    const recUid = String(record.subRouteUid ?? '').trim();
    const recSubNameRaw = String(record.subRouteName ?? '').trim();
    const recSubName = recSubNameRaw ? normalizeRouteName(recSubNameRaw) : '';
    const recRouteName = normalizeRouteName(record.routeName);

    if (recUid) {
      const byUid = patternsBySubRouteUid.get(uidKey(scope, recUid, direction));
      if (byUid && byUid.length > 0) return byUid;
      // Never cross-match a pattern that explicitly carries a different SubRouteUID.
      if (recSubName) {
        const bySubName = (
          patternsBySubRouteName.get(nameKey(scope, recSubNameRaw, direction)) || []
        ).filter((p) => !String(p.subRouteUid ?? '').trim());
        if (bySubName.length > 0) return bySubName;
        return (patternsByRoute.get(nameKey(scope, record.routeName, direction)) || []).filter(
          (p) =>
            !String(p.subRouteUid ?? '').trim() &&
            !String(p.subRouteName ?? '').trim() &&
            normalizeRouteName(p.routeName) === recSubName
        );
      }
      return (patternsByRoute.get(nameKey(scope, record.routeName, direction)) || []).filter(
        (p) => !String(p.subRouteUid ?? '').trim() && !String(p.subRouteName ?? '').trim()
      );
    }

    if (recSubName) {
      const bySubName = patternsBySubRouteName.get(nameKey(scope, recSubNameRaw, direction));
      if (bySubName && bySubName.length > 0) return bySubName;
      return (patternsByRoute.get(nameKey(scope, record.routeName, direction)) || []).filter(
        (p) =>
          !String(p.subRouteName ?? '').trim() && normalizeRouteName(p.routeName) === recSubName
      );
    }

    const byRoute = patternsByRoute.get(nameKey(scope, record.routeName, direction)) || [];
    if (byRoute.length === 0) return [];
    const hasSubNames = byRoute.some((p) => Boolean(String(p.subRouteName ?? '').trim()));
    if (hasSubNames) {
      const matchingMain = byRoute.filter((p) => {
        const sn = String(p.subRouteName ?? '').trim();
        return !sn || normalizeRouteName(sn) === recRouteName;
      });
      if (matchingMain.length > 0) return matchingMain;
    }
    // Fallback to RouteName when all matching patterns belong to at most one subroute.
    const distinctSubs = new Set(
      byRoute.map((p) => {
        const u = String(p.subRouteUid ?? '').trim();
        if (u) return `u:${u}`;
        const sn = String(p.subRouteName ?? '').trim();
        if (sn) return `n:${normalizeRouteName(sn)}`;
        return '';
      }).filter(Boolean)
    );
    if (distinctSubs.size <= 1) return byRoute;
    return [];
  };

  const nodeSets = new Map<string, Set<string>>();
  const stopsAt = (pattern: BusPatternRef, nodeId: string): boolean => {
    let set = nodeSets.get(pattern.patternId);
    if (!set) {
      set = new Set(pattern.nodeIds);
      nodeSets.set(pattern.patternId, set);
    }
    return set.has(nodeId);
  };

  const realtimeDepartures: Record<string, number> = {};
  const blockedAtNode = new Map<string, BusBlockedStatus>();
  const blockedStatusByPattern = new Map<string, BusBlockedStatus>();
  const activePatterns = new Set<string>();
  const refs = new Map<string, BusPatternRef>();

  for (const record of input.records) {
    if (!record || !record.direction || !record.scope) continue;
    const candidates = findCandidates(record);
    if (candidates.length === 0) continue;
    const [nodeId] = resolveBusRouteStops(
      [{ stopUid: record.stopUid, stopId: record.stopId }],
      input.stopUidToNode,
      input.stopIdToUidByScope?.get(record.scope),
      record.scope
    );
    if (!nodeId) continue;
    const estimate = record.estimateMin;
    const hasEstimate = typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0;
    for (const pattern of candidates) {
      if (!stopsAt(pattern, nodeId)) continue;
      refs.set(pattern.patternId, pattern);
      const key = `${pattern.patternId}:${nodeId}`;
      if (record.blockedStatus) {
        blockedAtNode.set(key, record.blockedStatus);
        if (record.blockedStatus !== 'stop_skipped' && !blockedStatusByPattern.has(pattern.patternId)) {
          blockedStatusByPattern.set(pattern.patternId, record.blockedStatus);
        }
      } else if (hasEstimate) {
        activePatterns.add(pattern.patternId);
        const arrival = input.nowMin + estimate!;
        const previous = realtimeDepartures[key];
        if (previous === undefined || arrival < previous) realtimeDepartures[key] = arrival;
      }
    }
  }

  const blockedBoardings: Record<string, boolean> = {};
  for (const key of blockedAtNode.keys()) {
    if (realtimeDepartures[key] === undefined) blockedBoardings[key] = true;
  }
  const blockedPatterns: BusEtaMapping['blockedPatterns'] = [];
  for (const [patternId, status] of blockedStatusByPattern) {
    if (activePatterns.has(patternId)) continue;
    const pattern = refs.get(patternId)!;
    for (const nodeId of pattern.nodeIds) blockedBoardings[`${patternId}:${nodeId}`] = true;
    blockedPatterns.push({
      patternId,
      routeName: pattern.subRouteName || pattern.routeName,
      direction: pattern.direction!,
      status,
    });
  }
  return { realtimeDepartures, blockedBoardings, blockedPatterns };
}

export interface MetroServiceBuildInput {
  lineId: string;
  lineName: string;
  stationIds: string[];
  s2sEdges: Array<{ from: string; to: string; minutes: number }>;
  /** Pattern ID prefix, e.g. `metro:TRTC:`. */
  patternPrefix?: string;
  /** Optional unique suffix appended to each pattern ID to prevent collisions. */
  patternIdSuffix?: string;
  estimatedHeadwayMin?: number;
}

export interface MetroServiceBuildResult {
  patterns: PlanPattern[];
  s2sMinutes: Record<string, number>;
  /** Station sequence of each through service. Each one gives two patterns. */
  services: string[][];
  /** Stations of the line that have no S2S edge. */
  skippedStations: string[];
  /** Undirected S2S adjacency of the line, by station ID. */
  adjacency: Map<string, Set<string>>;
}

/**
 * Build one metro pattern for each through service and direction, from S2S
 * station-to-station edges.
 *
 * StationOfLine order is only used to make output deterministic. It never
 * invents an edge.
 *
 * A line without a junction is one service. At a junction (three or more
 * neighbours) the S2S data does not say which trains run through, so these
 * rules estimate it from the shape of the line:
 *   - The arm with the most stations is the trunk.
 *   - A train runs through between the trunk and each other arm.
 *   - No train runs through between two arms that are not the trunk.
 *   - An arm of one station is a shuttle. No train runs through to it.
 * A rider changes trains at the junction for each pair that has no through
 * train. For TRTC this gives 南勢角-迴龍, 南勢角-蘆洲, 象山-淡水, 新店-松山,
 * and the shuttles 北投-新北投 and 七張-小碧潭.
 */
export function buildMetroServicePatterns(
  input: MetroServiceBuildInput
): MetroServiceBuildResult {
  const stationSet = new Set(input.stationIds);
  const order = new Map<string, number>();
  input.stationIds.forEach((id, index) => {
    if (!order.has(id)) order.set(id, index);
  });

  const adjacency = new Map<string, Set<string>>();
  const edgeMinutes = new Map<string, number>();
  for (const edge of input.s2sEdges) {
    if (!stationSet.has(edge.from) || !stationSet.has(edge.to)) continue;
    if (!Number.isFinite(edge.minutes) || edge.minutes <= 0) continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
    adjacency.get(edge.from)!.add(edge.to);
    adjacency.get(edge.to)!.add(edge.from);
    const key = `${edge.from}|${edge.to}`;
    if (!edgeMinutes.has(key)) edgeMinutes.set(key, edge.minutes);
    const reverse = `${edge.to}|${edge.from}`;
    if (!edgeMinutes.has(reverse)) edgeMinutes.set(reverse, edge.minutes);
  }

  const sortNeighbors = (id: string): string[] =>
    Array.from(adjacency.get(id) || []).sort(
      (a, b) => (order.get(a) ?? 999999) - (order.get(b) ?? 999999)
    );

  const special = new Set<string>();
  for (const id of adjacency.keys()) {
    if ((adjacency.get(id)?.size ?? 0) !== 2) special.add(id);
  }

  const visitedEdges = new Set<string>();
  const edgeKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const segments: string[][] = [];

  const walkFrom = (start: string, next: string): string[] => {
    const path = [start];
    let prev = start;
    let current = next;
    for (;;) {
      visitedEdges.add(edgeKey(prev, current));
      path.push(current);
      if (special.has(current)) break;
      const following = sortNeighbors(current).find((n) => n !== prev);
      if (!following) break;
      prev = current;
      current = following;
    }
    return path;
  };

  const orderedNodes = Array.from(adjacency.keys()).sort(
    (a, b) => (order.get(a) ?? 999999) - (order.get(b) ?? 999999)
  );
  for (const start of orderedNodes) {
    if (!special.has(start)) continue;
    for (const next of sortNeighbors(start)) {
      if (visitedEdges.has(edgeKey(start, next))) continue;
      segments.push(walkFrom(start, next));
    }
  }

  // A pure cycle has no degree != 2 node. Keep it as one closed segment.
  for (const start of orderedNodes) {
    for (const next of sortNeighbors(start)) {
      if (visitedEdges.has(edgeKey(start, next))) continue;
      segments.push(walkFrom(start, next));
    }
  }

  // The number of stations on the arm of `junction` that starts at `first`.
  const armSize = (junction: string, first: string): number => {
    const seen = new Set<string>([junction]);
    const stack = [first];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const next of adjacency.get(node) || []) {
        if (!seen.has(next)) stack.push(next);
      }
    }
    return seen.size - 1;
  };

  // An arm is named by the neighbour of the junction that starts it.
  const junctionArms = new Map<string, { trunk?: string; shuttles: Set<string> }>();
  for (const id of orderedNodes) {
    if ((adjacency.get(id)?.size ?? 0) < 3) continue;
    let trunk: string | undefined;
    let trunkSize = 0;
    const shuttles = new Set<string>();
    for (const neighbour of sortNeighbors(id)) {
      const size = armSize(id, neighbour);
      if (size === 1) shuttles.add(neighbour);
      if (size > trunkSize) {
        trunk = neighbour;
        trunkSize = size;
      }
    }
    junctionArms.set(id, { trunk, shuttles });
  }
  const runsThrough = (junction: string, armA: string, armB: string): boolean => {
    const arms = junctionArms.get(junction);
    if (!arms || arms.shuttles.has(armA) || arms.shuttles.has(armB)) return false;
    return (armA === arms.trunk) !== (armB === arms.trunk);
  };

  const segmentByFirstHop = new Map<string, string[]>();
  for (const segment of segments) {
    if (segment.length < 2) continue;
    for (const path of [segment, [...segment].reverse()]) {
      segmentByFirstHop.set(`${path[0]}|${path[1]}`, path);
    }
  }

  // A service is a chain of segments. It goes on through a junction while a
  // train runs through there.
  const services: string[][] = [];
  const serviceKeys = new Set<string>();
  const extend = (path: string[]): void => {
    const end = path[path.length - 1];
    const before = path[path.length - 2];
    let extended = false;
    for (const next of sortNeighbors(end)) {
      if (next === before || !runsThrough(end, before, next)) continue;
      const segment = segmentByFirstHop.get(`${end}|${next}`);
      if (!segment || segment.slice(1).some((id) => path.includes(id))) continue;
      extended = true;
      extend([...path, ...segment.slice(1)]);
    }
    if (extended) return;
    const key = path.join('>');
    if (serviceKeys.has(key) || serviceKeys.has([...path].reverse().join('>'))) return;
    serviceKeys.add(key);
    services.push(path);
  };
  for (const path of segmentByFirstHop.values()) {
    const [start, second] = path;
    const startsHere = !sortNeighbors(start).some(
      (neighbour) => neighbour !== second && runsThrough(start, neighbour, second)
    );
    if (startsHere) extend(path);
  }

  const skippedStations = input.stationIds.filter((id) => !adjacency.has(id));
  const patterns: PlanPattern[] = [];
  const s2sMinutes: Record<string, number> = {};
  const prefix = input.patternPrefix ?? 'metro:';
  const suffix = input.patternIdSuffix ? `:${input.patternIdSuffix}` : '';
  const estimatedHeadwayMin = input.estimatedHeadwayMin ?? ESTIMATED_HEADWAY_MIN.metro;

  for (let serviceIndex = 0; serviceIndex < services.length; serviceIndex++) {
    const service = services[serviceIndex];
    for (const dir of [0, 1]) {
      const seqIds = dir === 0 ? service : [...service].reverse();
      const patternDir = dir === 0 ? 'outbound' : 'inbound';
      const patternId = `${prefix}${input.lineId}:${serviceIndex}:${dir}${suffix}`;
      patterns.push({
        id: patternId,
        mode: 'metro',
        routeName: input.lineName,
        direction: patternDir,
        stops: seqIds.map((sid, index) => ({ stopId: `metro:${sid}`, seq: index + 1 })),
        estimatedHeadwayMin,
        speedKmh: 35,
        dwellSec: 30,
      });
      for (let i = 0; i + 1 < seqIds.length; i++) {
        const minutes = edgeMinutes.get(`${seqIds[i]}|${seqIds[i + 1]}`);
        if (minutes !== undefined) {
          s2sMinutes[`${patternId}:metro:${seqIds[i]}:metro:${seqIds[i + 1]}`] = minutes;
        }
      }
    }
  }

  return { patterns, s2sMinutes, services, skippedStations, adjacency };
}

export interface MetroLineInput {
  lineId: string;
  lineName?: string;
  /** StationOfLine order. It only makes the output order stable. */
  stationIds: string[];
}

export interface MetroNetworkInput {
  lines: MetroLineInput[];
  /** S2S edges of every line. An edge goes to the line that has both stations. */
  s2sEdges: Array<{ from: string; to: string; minutes: number }>;
  /** Station IDs that have coordinates. Other stations are ignored. */
  knownStationIds?: Iterable<string>;
  excludedLineIds?: string[];
  patternPrefix?: string;
  estimatedHeadwayMin?: number;
}

export interface MetroNetworkResult {
  patterns: PlanPattern[];
  s2sMinutes: Record<string, number>;
  /** Undirected S2S adjacency of all lines. A station ID belongs to one line. */
  adjacency: Map<string, Set<string>>;
  /** Stations that get no metro ride in this network. */
  unservedStations: string[];
  warnings: string[];
}

/**
 * Build the metro patterns of a system from S2S edges only.
 *
 * When the S2S data is missing, the result has no patterns and a warning.
 * It never falls back to StationOfLine order, because that order joins the
 * branch stations to the wrong neighbour.
 */
export function buildMetroNetwork(input: MetroNetworkInput): MetroNetworkResult {
  const known = input.knownStationIds ? new Set(input.knownStationIds) : undefined;
  const excluded = new Set(input.excludedLineIds || []);
  const result: MetroNetworkResult = {
    patterns: [],
    s2sMinutes: {},
    adjacency: new Map(),
    unservedStations: [],
    warnings: [],
  };
  // Merge multiple StationOfLine records with the same LineID (e.g. main + branch LineNo).
  const mergedLines = new Map<
    string,
    { lineId: string; lineName?: string; stationIds: string[]; seen: Set<string> }
  >();
  for (const line of input.lines) {
    if (!line || !line.lineId || excluded.has(line.lineId)) continue;
    let entry = mergedLines.get(line.lineId);
    if (!entry) {
      entry = { lineId: line.lineId, lineName: line.lineName, stationIds: [], seen: new Set() };
      mergedLines.set(line.lineId, entry);
    } else if (!entry.lineName && line.lineName) {
      entry.lineName = line.lineName;
    }
    for (const id of line.stationIds || []) {
      if (!id || (known && !known.has(id)) || entry.seen.has(id)) continue;
      entry.seen.add(id);
      entry.stationIds.push(id);
    }
  }

  const usableEdges = (input.s2sEdges || []).filter(
    (edge) => edge && edge.from && edge.to && Number.isFinite(edge.minutes) && edge.minutes > 0
  );
  if (usableEdges.length === 0) {
    result.warnings.push(
      '捷運 S2S 站間資料不可用，本次不提供捷運乘車，不以路線站序推定直達；捷運站（含蘆洲、新北投、小碧潭支線站）可能查無路線。'
    );
    for (const line of mergedLines.values()) {
      result.unservedStations.push(...line.stationIds);
    }
    return result;
  }

  const usedPatternIds = new Set<string>();
  let lineIndex = 0;
  for (const line of mergedLines.values()) {
    const lineName = metroLineName(line.lineId, line.lineName);
    const stationIds = line.stationIds;
    if (stationIds.length < 2) continue;
    const built = buildMetroServicePatterns({
      lineId: line.lineId,
      lineName,
      stationIds,
      s2sEdges: usableEdges,
      patternPrefix: input.patternPrefix,
      patternIdSuffix: `l${lineIndex++}`,
      estimatedHeadwayMin: input.estimatedHeadwayMin,
    });
    if (built.patterns.length === 0) {
      result.warnings.push(`捷運 ${lineName} 缺少 S2S 站間資料，本次不提供該線乘車。`);
      result.unservedStations.push(...stationIds);
      continue;
    }
    if (built.skippedStations.length > 0) {
      result.warnings.push(
        `捷運 ${lineName} 有車站缺少 S2S 站間資料，本次不提供這些車站乘車：${built.skippedStations.join('、')}。`
      );
      result.unservedStations.push(...built.skippedStations);
    }
    const idRemap = new Map<string, string>();
    for (const pattern of built.patterns) {
      let id = pattern.id;
      if (usedPatternIds.has(id)) {
        let n = 2;
        while (usedPatternIds.has(`${id}#${n}`)) n += 1;
        id = `${id}#${n}`;
      }
      usedPatternIds.add(id);
      if (id !== pattern.id) {
        idRemap.set(pattern.id, id);
        result.patterns.push({ ...pattern, id });
      } else {
        result.patterns.push(pattern);
      }
    }
    for (const [key, minutes] of Object.entries(built.s2sMinutes)) {
      let targetKey = key;
      for (const [oldId, newId] of idRemap) {
        if (key.startsWith(`${oldId}:`)) {
          targetKey = `${newId}${key.slice(oldId.length)}`;
          break;
        }
      }
      result.s2sMinutes[targetKey] = minutes;
    }
    for (const [stationId, neighbours] of built.adjacency) {
      const existing = result.adjacency.get(stationId);
      if (existing) {
        for (const n of neighbours) existing.add(n);
      } else {
        result.adjacency.set(stationId, new Set(neighbours));
      }
    }
  }
  return result;
}

/**
 * Attach metro live-board arrivals to patterns. The result is keyed
 * `${pattern.id}:${boardStopId}:${alightStopId}`, because the terminal of a
 * train decides which alighting stops it serves.
 */
export function mapMetroEtaToPatterns(input: {
  patterns: PlanPattern[];
  adjacency: Map<string, Set<string>>;
  /** Live arrivals by station ID (no `metro:` prefix). */
  liveByStation: Map<string, EtaEntry[]>;
  nowMin: number;
}): Record<string, number> {
  const realtimeDepartures: Record<string, number> = {};
  for (const pattern of input.patterns) {
    if (pattern.mode !== 'metro') continue;
    const sequence = pattern.stops.map((stop) => stop.stopId.replace(/^metro:/, ''));
    for (let i = 0; i + 1 < sequence.length; i++) {
      const entries = input.liveByStation.get(sequence[i]);
      if (!entries || entries.length === 0) continue;
      for (let j = i + 1; j < sequence.length; j++) {
        const live = selectTerminalAwareEta(entries, sequence, j, input.adjacency);
        if (live === undefined) continue;
        realtimeDepartures[`${pattern.id}:${pattern.stops[i].stopId}:${pattern.stops[j].stopId}`] =
          input.nowMin + live;
      }
    }
  }
  return realtimeDepartures;
}

/**
 * Booked THSR anchor check.
 * buffer >= 20 min: ok, 10-19: tight, <10 (including negative): at_risk.
 */
export function assessBookedThsr(
  feederArrivalMin: number,
  thsrDepartureMin: number
): BookedThsrAssessment {
  const buffer = Math.round(thsrDepartureMin - feederArrivalMin);
  if (buffer >= 20) {
    return {
      buffer_min: buffer,
      risk_level: 'ok',
      suggested_action: '接駁時間充裕，可依原計畫前往高鐵站。',
    };
  }
  if (buffer >= 10) {
    return {
      buffer_min: buffer,
      risk_level: 'tight',
      suggested_action: '轉乘時間偏緊，建議提早出門或改搭更早的接駁班次。',
    };
  }
  if (buffer < 0) {
    return {
      buffer_min: buffer,
      risk_level: 'at_risk',
      suggested_action: '已錯過已訂班次或無法銜接，建議改搭其他班次（可改簽/候補），並確認接駁時間。',
    };
  }
  return {
    buffer_min: buffer,
    risk_level: 'at_risk',
    suggested_action: '可能趕不上已訂班次，建議改搭更早接駁或評估改簽/候補。',
  };
}

/** Downgrade a booked-THSR assessment when the feeder wait is a long headway estimate. */
export function downgradeForUncertainWait(
  assessment: BookedThsrAssessment,
  longEstimatedHeadway: boolean
): BookedThsrAssessment {
  if (!longEstimatedHeadway) return assessment;
  const risk =
    assessment.risk_level === 'ok'
      ? 'tight'
      : assessment.risk_level === 'tight'
      ? 'at_risk'
      : 'at_risk';
  return {
    ...assessment,
    risk_level: risk,
    suggested_action: `${assessment.suggested_action} 接駁等待為班距估算，實際候車時間不確定。`,
  };
}

/** Check whether a booked train stops at `to` after `from`. */
export function assessBookedTrainStopOrder(
  stationIds: string[],
  fromId: string,
  toId: string
): 'ok' | 'reverse' | 'missing' {
  const fromIndex = stationIds.indexOf(fromId);
  if (fromIndex < 0) return 'missing';
  const toAfter = stationIds.indexOf(toId, fromIndex + 1);
  if (toAfter >= 0) return 'ok';
  return stationIds.includes(toId) ? 'reverse' : 'missing';
}

export function formatHHMM(min: number): string {
  const rounded = Math.round(min);
  const wrapped = ((rounded % 1440) + 1440) % 1440;
  const hh = Math.floor(wrapped / 60);
  const mm = wrapped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

class MinHeap<T> {
  private items: T[] = [];
  constructor(private readonly less: (a: T, b: T) => boolean) {}

  get size(): number {
    return this.items.length;
  }

  push(value: T): void {
    const items = this.items;
    items.push(value);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(items[i], items[parent])) break;
      [items[i], items[parent]] = [items[parent], items[i]];
      i = parent;
    }
  }

  pop(): T | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < items.length && this.less(items[left], items[smallest])) smallest = left;
        if (right < items.length && this.less(items[right], items[smallest])) smallest = right;
        if (smallest === i) break;
        [items[i], items[smallest]] = [items[smallest], items[i]];
        i = smallest;
      }
    }
    return top;
  }
}

const RAIL_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['metro', 'tra', 'thsr']);

/**
 * Two-hop pattern filter.
 *
 * Seeds are stops in walking reach of the origin or of a destination centre.
 * Layer 1 patterns stop at a seed. Transfer roots are layer-1 stops within
 * transferRadiusM of a rail station, and the destination seeds. Transfer stops
 * are the roots and each node within transferRadiusM of a root. Layer 2
 * patterns stop at a transfer stop.
 *
 * When the result is over a cap, the cut keeps each class of pattern, so the
 * middle ride of a transfer is not the first thing to go:
 * direct, metro, origin-side, destination-side, and other patterns are taken
 * in turn. A cut can still remove a usable route, and the warning says so.
 * A node over the node cap is removed from its patterns. The pattern still
 * runs through, but nobody boards or alights there.
 */
export function filterPatternsTwoHop(input: PatternFilterInput): PatternFilterResult {
  const seedRadiusM = Math.max(0, input.seedRadiusM ?? 1500);
  const transferRadiusM = Math.max(0, input.transferRadiusM ?? 400);
  const destinationRadiusM = Math.max(0, input.destinationRadiusM ?? seedRadiusM);
  const maxPatterns = Math.max(0, Math.floor(input.maxPatterns ?? DEFAULT_MAX_PATTERNS));
  const maxNodes = Math.max(0, Math.floor(input.maxNodes ?? DEFAULT_MAX_NODES));
  const warnings: string[] = [];
  let truncated = false;

  const stopMap = new Map<string, PlanStop>();
  for (const stop of input.stops) {
    if (!stop || !stop.id) continue;
    if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
    stopMap.set(stop.id, stop);
  }

  const destinationCenters = [
    input.destination,
    ...(input.extraSeedCenters || []),
    ...(input.extraDestinationCenters || []),
  ];
  const distanceToDestination = (stop: PlanStop): number => {
    let best = Infinity;
    for (const center of destinationCenters) {
      const d = haversine(stop.lat, stop.lon, center.lat, center.lon);
      if (d < best) best = d;
    }
    return best;
  };
  const distanceToOrigin = (stop: PlanStop): number =>
    haversine(stop.lat, stop.lon, input.origin.lat, input.origin.lon);

  const originSeeds = new Set<string>();
  const destinationSeeds = new Set<string>();
  for (const stop of stopMap.values()) {
    if (distanceToOrigin(stop) <= seedRadiusM) originSeeds.add(stop.id);
    if (distanceToDestination(stop) <= destinationRadiusM) destinationSeeds.add(stop.id);
  }

  // Layer 1, with the side of each pattern. Keyed by pattern object reference
  // so duplicate pattern IDs cannot overwrite one another.
  const side = new Map<PlanPattern, { origin: boolean; destination: boolean; direct: boolean }>();
  const originSideStops = new Set<string>();
  const destinationSideStops = new Set<string>();
  const layer1Stops = new Set<string>();
  for (const pattern of input.patterns) {
    // A ride goes forward along the pattern. A pattern is direct only when it
    // stops near the origin before it stops near the destination.
    let firstOrigin = -1;
    let lastDestination = -1;
    pattern.stops.forEach((stop, i) => {
      if (firstOrigin < 0 && originSeeds.has(stop.stopId)) firstOrigin = i;
      if (destinationSeeds.has(stop.stopId)) lastDestination = i;
    });
    const origin = firstOrigin >= 0;
    const destination = lastDestination >= 0;
    if (!origin && !destination) continue;
    side.set(pattern, { origin, destination, direct: origin && firstOrigin < lastDestination });
    for (const stop of pattern.stops) {
      if (!stopMap.has(stop.stopId)) continue;
      layer1Stops.add(stop.stopId);
      if (origin) originSideStops.add(stop.stopId);
      if (destination) destinationSideStops.add(stop.stopId);
    }
  }

  // One grid of transferRadiusM cells serves each "within the radius" test.
  const cellM = Math.max(50, transferRadiusM);
  const cellOf = (point: { lat: number; lon: number }): [number, number] => [
    Math.floor((point.lon * 111320 * (Math.cos((point.lat * Math.PI) / 180) || 1)) / cellM),
    Math.floor((point.lat * 110540) / cellM),
  ];
  const gridKey = (cx: number, cy: number) => `${cx},${cy}`;
  const forCellsAround = (point: { lat: number; lon: number }, visit: (key: string) => void) => {
    const [cx, cy] = cellOf(point);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) visit(gridKey(cx + dx, cy + dy));
    }
  };

  const railGrid = new Map<string, Array<{ lat: number; lon: number }>>();
  for (const station of input.railStations || []) {
    if (!Number.isFinite(station.lat) || !Number.isFinite(station.lon)) continue;
    const key = gridKey(...cellOf(station));
    railGrid.set(key, [...(railGrid.get(key) || []), station]);
  }
  const nearRail = (stop: PlanStop): boolean => {
    let found = false;
    forCellsAround(stop, (key) => {
      if (found) return;
      found = (railGrid.get(key) || []).some(
        (station) => haversine(stop.lat, stop.lon, station.lat, station.lon) <= transferRadiusM
      );
    });
    return found;
  };

  const stopGrid = new Map<string, PlanStop[]>();
  const stopCellKey = new Map<string, string>();
  for (const stop of stopMap.values()) {
    const key = gridKey(...cellOf(stop));
    stopCellKey.set(stop.id, key);
    const list = stopGrid.get(key);
    if (list) list.push(stop);
    else stopGrid.set(key, [stop]);
  }

  // A transfer happens between two nodes with different IDs: a bus stop and
  // the metro station next to it, or two bus stops across a street. Each node
  // within transferRadiusM of a transfer root is therefore a transfer stop too.
  const transferStops = new Set<string>();
  for (const stopId of layer1Stops) {
    const stop = stopMap.get(stopId)!;
    if (!destinationSeeds.has(stopId) && !nearRail(stop)) continue;
    transferStops.add(stopId);
    forCellsAround(stop, (key) => {
      for (const nearby of stopGrid.get(key) || []) {
        if (haversine(stop.lat, stop.lon, nearby.lat, nearby.lon) <= transferRadiusM) {
          transferStops.add(nearby.id);
        }
      }
    });
  }

  let secondLayerAdded = 0;
  let candidates = input.patterns.filter((pattern) => {
    if (side.has(pattern)) return true;
    if (!pattern.stops.some((stop) => transferStops.has(stop.stopId))) return false;
    secondLayerAdded += 1;
    return true;
  });

  const stopScoreCache = new Map<string, number>();
  const stopScore = (stopId: string): number => {
    let score = stopScoreCache.get(stopId);
    if (score === undefined) {
      const stop = stopMap.get(stopId);
      score = stop ? Math.min(distanceToOrigin(stop), distanceToDestination(stop)) : Infinity;
      stopScoreCache.set(stopId, score);
    }
    return score;
  };

  if (candidates.length > maxPatterns) {
    // Cells within about one transfer radius of a set of stops.
    const cellsNear = (stopIds: Iterable<string>): Set<string> => {
      const cells = new Set<string>();
      for (const id of stopIds) forCellsAround(stopMap.get(id)!, (key) => cells.add(key));
      return cells;
    };
    const touches = (pattern: PlanPattern, cells: Set<string>): boolean =>
      pattern.stops.some((stop) => cells.has(stopCellKey.get(stop.stopId) ?? ''));
    const metroStops = new Set<string>();
    for (const pattern of candidates) {
      if (pattern.mode !== 'metro') continue;
      for (const stop of pattern.stops) if (stopMap.has(stop.stopId)) metroStops.add(stop.stopId);
    }
    const nearOriginSide = cellsNear(originSideStops);
    const nearDestinationSide = cellsNear(destinationSideStops);
    const nearMetro = cellsNear(metroStops);

    // Lower is better. A side pattern that reaches the other side comes
    // first. A middle pattern that reaches both sides comes first. Then a
    // pattern that reaches the metro, then the rest.
    const connection = (pattern: PlanPattern, otherSide: Set<string> | 'both' | null): number => {
      const joins =
        otherSide === 'both'
          ? touches(pattern, nearOriginSide) && touches(pattern, nearDestinationSide)
          : otherSide !== null && touches(pattern, otherSide);
      if (joins) return 0;
      return touches(pattern, nearMetro) ? 1 : 2;
    };
    const nextDeparture = (pattern: PlanPattern): number => {
      if (!pattern.departures || input.departMin === undefined) return 0;
      let next = Infinity;
      for (const d of pattern.departures) {
        if (d.departMin >= input.departMin && d.departMin < next) next = d.departMin;
      }
      return next;
    };
    const ranked = (patterns: PlanPattern[], otherSide: Set<string> | 'both' | null) =>
      patterns
        .map((pattern) => ({
          pattern,
          connection: connection(pattern, otherSide),
          score: Math.min(...pattern.stops.map((stop) => stopScore(stop.stopId))),
          next: nextDeparture(pattern),
        }))
        .sort((a, b) => a.connection - b.connection || a.score - b.score || a.next - b.next)
        .map((entry) => entry.pattern);

    const direct: PlanPattern[] = [];
    const metro: PlanPattern[] = [];
    const originSide: PlanPattern[] = [];
    const destinationSide: PlanPattern[] = [];
    const other: PlanPattern[] = [];
    for (const pattern of candidates) {
      const s = side.get(pattern);
      if (s?.direct) direct.push(pattern);
      else if (pattern.mode === 'metro') metro.push(pattern);
      else if (s?.origin) originSide.push(pattern);
      else if (s?.destination) destinationSide.push(pattern);
      else other.push(pattern);
    }
    const kept = new Set<PlanPattern>();
    // Direct patterns share the cut with the rest, so 250 of them cannot push
    // out each transfer option.
    const queues = [
      ranked(direct, null),
      ranked(metro, 'both'),
      ranked(originSide, nearDestinationSide),
      ranked(destinationSide, nearOriginSide),
      ranked(other, 'both'),
    ];
    for (let round = 0; kept.size < maxPatterns && queues.some((q) => round < q.length); round++) {
      for (const queue of queues) {
        if (round < queue.length && kept.size < maxPatterns) kept.add(queue[round]);
      }
    }
    candidates = candidates.filter((pattern) => kept.has(pattern));
    warnings.push(
      `候選 pattern 超過 ${maxPatterns} 個，已保留直達、捷運、起點側、終點側與轉乘路線各一部分，共 ${maxPatterns} 個；其餘路線未納入，結果可能缺少部分可行方案。`
    );
    truncated = true;
  }

  const usedNodeIds = new Set<string>();
  for (const pattern of candidates) {
    for (const stop of pattern.stops) {
      if (stopMap.has(stop.stopId)) usedNodeIds.add(stop.stopId);
    }
  }

  if (usedNodeIds.size > maxNodes) {
    // Stations first, then seeds, then transfer stops, then the nearest others.
    const nodeClass = (id: string): number => {
      if (RAIL_KINDS.has(stopMap.get(id)!.kind)) return 0;
      if (originSeeds.has(id) || destinationSeeds.has(id)) return 1;
      return transferStops.has(id) ? 2 : 3;
    };
    const keptNodes = new Set(
      Array.from(usedNodeIds)
        .map((id) => ({ id, nodeClass: nodeClass(id), score: stopScore(id) }))
        .sort((a, b) => a.nodeClass - b.nodeClass || a.score - b.score)
        .slice(0, maxNodes)
        .map((entry) => entry.id)
    );
    candidates = candidates
      .map((pattern) => {
        const stops: PlanPatternStop[] = [];
        let pathM = 0;
        let previous: PlanStop | undefined;
        let removedSinceKept = false;
        for (const patternStop of pattern.stops) {
          const node = stopMap.get(patternStop.stopId);
          if (!node) continue;
          if (previous) pathM += haversine(previous.lat, previous.lon, node.lat, node.lon);
          previous = node;
          if (!keptNodes.has(node.id)) {
            removedSinceKept = true;
            continue;
          }
          stops.push(
            removedSinceKept && stops.length > 0
              ? { ...patternStop, pathFromPrevM: pathM }
              : patternStop
          );
          pathM = 0;
          removedSinceKept = false;
        }
        return { ...pattern, stops };
      })
      .filter((pattern) => pattern.stops.length >= 2);
    warnings.push(
      `候選節點超過 ${maxNodes} 個，已優先保留車站、起訖點附近站牌與轉乘站牌，共 ${maxNodes} 個；其餘站牌不可上下車。`
    );
    truncated = true;
  }

  const outputNodeIds = new Set<string>();
  for (const pattern of candidates) {
    for (const stop of pattern.stops) {
      if (stopMap.has(stop.stopId)) outputNodeIds.add(stop.stopId);
    }
  }
  const outputStops: PlanStop[] = [];
  for (const id of outputNodeIds) outputStops.push(stopMap.get(id)!);

  const seedStops = new Set([...originSeeds, ...destinationSeeds]);
  return {
    patterns: candidates,
    stops: outputStops,
    warnings,
    truncated,
    counts: {
      inputPatterns: input.patterns.length,
      inputStops: input.stops.length,
      seedStops: seedStops.size,
      firstLayerPatterns: side.size,
      transferStops: transferStops.size,
      secondLayerPatterns: secondLayerAdded,
      outputPatterns: candidates.length,
      outputNodes: outputStops.length,
    },
  };
}

interface WalkEdge {
  to: string;
  minutes: number;
  distanceM: number;
  method: string;
  minMinutes: number;
  maxMinutes: number;
}

interface Label {
  node: string;
  rides: number;
  arrival: number;
  cost: number;
  legs: PlanLeg[];
  firstPatternId: string | null;
  walkM: number;
  superseded?: boolean;
}

/** Planar index of the graph nodes for nearest-neighbour walking searches. */
interface NodeIndex {
  ids: string[];
  xs: Float64Array;
  ys: Float64Array;
  isRail: Uint8Array;
  railCount: number;
  cells: Map<number, number[]>;
  project(lat: number, lon: number): { x: number; y: number };
}

export interface PlanGraph {
  origin: { lat: number; lon: number; name?: string };
  maxWalkM: number;
  patterns: PlanPattern[];
  nodeMap: Map<string, PlanStop>;
  validStopsByPattern: Map<string, PlanPatternStop[]>;
  boardingIndex: Map<string, Array<{ pattern: PlanPattern; index: number }>>;
  /** Outgoing walking edges. Each stop has at most MAX_WALK_NEIGHBORS. */
  walkAdj: Map<string, WalkEdge[]>;
  walkTimeOverrides: Record<string, number>;
  nodeIndex: NodeIndex;
}

export interface PlanGraphInput {
  stops: PlanStop[];
  patterns: PlanPattern[];
  origin: { lat: number; lon: number; name?: string };
  maxWalkM?: number;
  walkTimeOverrides?: Record<string, number>;
}

function endpoint(stop: PlanStop): PlanLegEndpoint {
  return { stopId: stop.id, name: stop.name, lat: stop.lat, lon: stop.lon };
}

/** Effective walking limit in metres. Default 1000, never more than 1500. */
export function clampMaxWalkM(raw: number | undefined): number {
  const value = raw ?? 1000;
  return Number.isFinite(value) ? Math.max(0, Math.min(MAX_WALK_LIMIT_M, value)) : 1000;
}

function makeWalkEdge(
  from: PlanStop,
  to: PlanStop,
  walkOverrides: Record<string, number>
): WalkEdge {
  const straight = haversine(from.lat, from.lon, to.lat, to.lon);
  const override = walkOverrides[`${from.id}|${to.id}`] ?? walkOverrides[`${to.id}|${from.id}`];
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return {
      to: to.id,
      minutes: override,
      distanceM: Math.max(0, Math.round(straight * 1.35)),
      method: TRANSFER_METHOD,
      minMinutes: Math.max(0, Math.ceil(override)),
      maxMinutes: Math.max(0, Math.ceil(override)),
    };
  }
  const estimate = walkEstimate(straight);
  return {
    to: to.id,
    minutes: estimate.minutes,
    distanceM: estimate.distance_m,
    method: estimate.method,
    minMinutes: estimate.min_minutes,
    maxMinutes: estimate.max_minutes,
  };
}

const WALK_CELL_M = 250;
const cellKey = (cx: number, cy: number): number => (cx + 100000) * 1000000 + (cy + 100000);

function buildNodeIndex(nodes: PlanStop[], reference: { lat: number; lon: number }): NodeIndex {
  const cosLat = Math.cos((reference.lat * Math.PI) / 180) || 1;
  const project = (lat: number, lon: number) => ({
    x: (lon - reference.lon) * 111320 * cosLat,
    y: (lat - reference.lat) * 110540,
  });
  const ids: string[] = [];
  const xs = new Float64Array(nodes.length);
  const ys = new Float64Array(nodes.length);
  const isRail = new Uint8Array(nodes.length);
  const cells = new Map<number, number[]>();
  let railCount = 0;
  nodes.forEach((node, i) => {
    const { x, y } = project(node.lat, node.lon);
    ids.push(node.id);
    xs[i] = x;
    ys[i] = y;
    if (RAIL_KINDS.has(node.kind)) {
      isRail[i] = 1;
      railCount += 1;
    }
    const key = cellKey(Math.floor(x / WALK_CELL_M), Math.floor(y / WALK_CELL_M));
    const list = cells.get(key);
    if (list) list.push(i);
    else cells.set(key, [i]);
  });
  return { ids, xs, ys, isRail, railCount, cells, project };
}

type Nearest = Array<{ index: number; d2: number }>;

function offerNearest(list: Nearest, limit: number, index: number, d2: number): void {
  if (list.length === limit && d2 >= list[limit - 1].d2) return;
  let i = list.length;
  list.push({ index, d2 });
  while (i > 0 && list[i - 1].d2 > d2) {
    list[i] = list[i - 1];
    i -= 1;
  }
  list[i] = { index, d2 };
  if (list.length > limit) list.pop();
}

/**
 * Walking neighbours of a stop: at most MAX_WALK_NEIGHBORS node indices.
 *
 * The order of selection is the forced nodes, then the nearest
 * RAIL_NEIGHBOR_RESERVE rail nodes, then the nearest nodes of any kind. The
 * rail reserve keeps a station reachable from a stop that has 12 or more bus
 * stops nearer than the station. The search is exact inside `radiusM`: it
 * reads the grid ring by ring and has no scan limit.
 */
function nearestWalkNodes(
  index: NodeIndex,
  x: number,
  y: number,
  radiusM: number,
  skip: number,
  forced: number[] = []
): number[] {
  const all: Nearest = [];
  const rail: Nearest = [];
  const r2 = radiusM * radiusM;
  const cx = Math.floor(x / WALK_CELL_M);
  const cy = Math.floor(y / WALK_CELL_M);
  const maxRing = Math.ceil(radiusM / WALK_CELL_M);
  const railLimit = index.railCount > 0 ? RAIL_NEIGHBOR_RESERVE : 0;

  for (let ring = 0; ring <= maxRing; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      const step = Math.abs(dx) === ring || ring === 0 ? 1 : 2 * ring;
      for (let dy = -ring; dy <= ring; dy += step) {
        const cell = index.cells.get(cellKey(cx + dx, cy + dy));
        if (!cell) continue;
        for (const i of cell) {
          if (i === skip) continue;
          const ddx = index.xs[i] - x;
          const ddy = index.ys[i] - y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 > r2) continue;
          offerNearest(all, MAX_WALK_NEIGHBORS, i, d2);
          if (railLimit > 0 && index.isRail[i]) offerNearest(rail, railLimit, i, d2);
        }
      }
    }
    // Each node in a later ring is at least ring * WALK_CELL_M away.
    const seen2 = ring * WALK_CELL_M * (ring * WALK_CELL_M);
    const allDone = all.length === MAX_WALK_NEIGHBORS && all[all.length - 1].d2 <= seen2;
    const railDone = rail.length === railLimit && (railLimit === 0 || rail[rail.length - 1].d2 <= seen2);
    if (allDone && railDone) break;
  }

  const chosen: number[] = [];
  const add = (i: number) => {
    if (i !== skip && chosen.length < MAX_WALK_NEIGHBORS && !chosen.includes(i)) chosen.push(i);
  };
  forced.forEach(add);
  rail.forEach((entry) => add(entry.index));
  all.forEach((entry) => add(entry.index));
  return chosen;
}

/** Each node inside `radiusM` of a point. Used for the origin and the destination. */
function allWalkNodes(index: NodeIndex, x: number, y: number, radiusM: number, skip: number): number[] {
  const found: number[] = [];
  const r2 = radiusM * radiusM;
  const cx = Math.floor(x / WALK_CELL_M);
  const cy = Math.floor(y / WALK_CELL_M);
  const rings = Math.ceil(radiusM / WALK_CELL_M);
  for (let dx = -rings; dx <= rings; dx++) {
    for (let dy = -rings; dy <= rings; dy++) {
      for (const i of index.cells.get(cellKey(cx + dx, cy + dy)) || []) {
        if (i === skip) continue;
        const ddx = index.xs[i] - x;
        const ddy = index.ys[i] - y;
        if (ddx * ddx + ddy * ddy <= r2) found.push(i);
      }
    }
  }
  return found;
}

/** Straight-line search radius for a walking limit, with rounding margin. */
function walkSearchRadiusM(maxWalkM: number): number {
  return ((maxWalkM + 1) / 1.35) * 1.02;
}

/**
 * Build the walking and riding graph one time. A search adds its destination
 * without a change to the graph, so several searches (the three THSR feeder
 * stations, for example) use the same graph.
 */
export function buildPlanGraph(input: PlanGraphInput): PlanGraph {
  const maxWalkM = clampMaxWalkM(input.maxWalkM);
  const patterns = Array.isArray(input.patterns) ? input.patterns : [];
  const stops = Array.isArray(input.stops) ? input.stops : [];
  const walkTimeOverrides = input.walkTimeOverrides || {};

  const nodeMap = new Map<string, PlanStop>();
  for (const stop of stops) {
    if (!stop || !stop.id) continue;
    if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
    nodeMap.set(stop.id, stop);
  }
  nodeMap.set(ORIGIN_ID, {
    id: ORIGIN_ID,
    name: input.origin.name || 'origin',
    lat: input.origin.lat,
    lon: input.origin.lon,
    kind: 'origin',
  });

  const validStopsByPattern = new Map<string, PlanPatternStop[]>();
  const boardingIndex = new Map<string, Array<{ pattern: PlanPattern; index: number }>>();
  const uniquePatterns: PlanPattern[] = [];
  for (const pattern of patterns) {
    const valid = (Array.isArray(pattern.stops) ? pattern.stops : []).filter((s) =>
      nodeMap.has(s.stopId)
    );
    if (valid.length < 2) continue;
    // Never overwrite an existing validStopsByPattern entry: a duplicate ID
    // would desync boardingIndex indices from valid.length and throw at search.
    let effectivePattern = pattern;
    if (validStopsByPattern.has(pattern.id)) {
      let suffix = 2;
      let uniqueId = `${pattern.id}#${suffix}`;
      while (validStopsByPattern.has(uniqueId)) {
        suffix += 1;
        uniqueId = `${pattern.id}#${suffix}`;
      }
      effectivePattern = { ...pattern, id: uniqueId };
    }
    validStopsByPattern.set(effectivePattern.id, valid);
    uniquePatterns.push(effectivePattern);
    valid.forEach((stop, index) => {
      const list = boardingIndex.get(stop.stopId) || [];
      list.push({ pattern: effectivePattern, index });
      boardingIndex.set(stop.stopId, list);
    });
  }

  const nodes = Array.from(nodeMap.values());
  const nodeIndex = buildNodeIndex(nodes, input.origin);
  const indexOfId = new Map<string, number>();
  nodeIndex.ids.forEach((id, i) => indexOfId.set(id, i));

  // A transfer-table pair always gets a walking edge in both directions.
  const forcedByIndex = new Map<number, number[]>();
  for (const key of Object.keys(walkTimeOverrides)) {
    const [fromId, toId] = key.split('|');
    const a = indexOfId.get(fromId);
    const b = indexOfId.get(toId);
    if (a === undefined || b === undefined || a === b) continue;
    forcedByIndex.set(a, [...(forcedByIndex.get(a) || []), b]);
    forcedByIndex.set(b, [...(forcedByIndex.get(b) || []), a]);
  }

  const radiusM = walkSearchRadiusM(maxWalkM);
  const walkAdj = new Map<string, WalkEdge[]>();
  nodes.forEach((from, i) => {
    // A stop walks to its nearest 12 nodes. The origin walks to each node in
    // reach: with 12 only, a group of near stops hides the stop next to it.
    const chosen =
      from.id === ORIGIN_ID
        ? allWalkNodes(nodeIndex, nodeIndex.xs[i], nodeIndex.ys[i], radiusM, i)
        : nearestWalkNodes(
            nodeIndex,
            nodeIndex.xs[i],
            nodeIndex.ys[i],
            radiusM,
            i,
            forcedByIndex.get(i)
          );
    const edges: WalkEdge[] = [];
    for (const j of chosen) {
      const edge = makeWalkEdge(from, nodes[j], walkTimeOverrides);
      if (edge.distanceM <= maxWalkM) edges.push(edge);
    }
    if (edges.length > 0) walkAdj.set(from.id, edges);
  });

  return {
    origin: input.origin,
    maxWalkM,
    patterns: uniquePatterns,
    nodeMap,
    validStopsByPattern,
    boardingIndex,
    walkAdj,
    walkTimeOverrides,
    nodeIndex,
  };
}

/**
 * Walking edges into the destination of one search, by source node ID. Each
 * node in reach gets an edge, for the same reason as the origin.
 */
function destinationWalkEdges(graph: PlanGraph, destination: PlanStop): Map<string, WalkEdge> {
  const index = graph.nodeIndex;
  const { x, y } = index.project(destination.lat, destination.lon);
  const chosen = allWalkNodes(index, x, y, walkSearchRadiusM(graph.maxWalkM), -1);
  const edges = new Map<string, WalkEdge>();
  for (const i of chosen) {
    const from = graph.nodeMap.get(index.ids[i])!;
    const edge = makeWalkEdge(from, destination, graph.walkTimeOverrides);
    if (edge.distanceM <= graph.maxWalkM) edges.set(from.id, edge);
  }
  return edges;
}

/**
 * Time-dependent search over stops.
 *
 * Walking: each edge uses the adjusted distance (straight line x1.35). One
 * edge, one merged run of consecutive walking edges, and the total walking of
 * the itinerary must each be no more than the walking limit.
 *
 * Riding: a ride boards a pattern at one stop and alights at a later stop.
 * The wait comes from realtime ETA, then scheduled departures, then the
 * estimated headway. A scheduled wait of more than 90 minutes is not usable.
 * An estimated-headway boarding must be inside 05:00-24:30.
 */
export function planItineraries(input: PlanItinerariesInput): PlanItinerariesResult {
  const maxTransfersRaw = Math.floor(input.maxTransfers ?? 2);
  const maxTransfers = Number.isFinite(maxTransfersRaw)
    ? Math.max(0, Math.min(2, maxTransfersRaw))
    : 2;
  const maxRidesRaw = Math.floor(input.maxRides ?? maxTransfers + 1);
  const maxRides = Number.isFinite(maxRidesRaw) ? Math.max(0, Math.min(3, maxRidesRaw)) : 3;
  const prefer: PlanPreference = input.prefer === 'fewest_transfers' ? 'fewest_transfers' : 'fastest';
  const departMin = input.departMin;
  const realtimeWaits = input.realtimeWaits || {};
  const realtimeDepartures = input.realtimeDepartures || {};
  const hasRealtimeDepartures = Object.keys(realtimeDepartures).length > 0;
  const nowMin = input.nowMin;
  const realtimeApplicable =
    nowMin === undefined
      ? true
      : Number.isFinite(nowMin) && Math.abs(departMin - nowMin) <= 30;
  const blockedBoardings = input.blockedBoardings || {};
  const s2sMinutes = input.s2sMinutes || {};

  if (!Number.isFinite(departMin) || departMin > MAX_SERVICE_MIN) {
    return { itineraries: [], reason: 'no_service' };
  }
  if (!Number.isFinite(input.destination?.lat) || !Number.isFinite(input.destination?.lon)) {
    return { itineraries: [], reason: 'no_route' };
  }

  const graph =
    input.preparedGraph ??
    buildPlanGraph({
      stops: input.stops,
      patterns: input.patterns,
      origin: input.origin,
      maxWalkM: input.maxWalkM,
      walkTimeOverrides: input.walkTimeOverrides,
    });
  const maxWalkM = graph.maxWalkM;
  const patterns = graph.patterns;
  const validStopsByPattern = graph.validStopsByPattern;
  const boardingIndex = graph.boardingIndex;

  const destinationStop: PlanStop = {
    id: DESTINATION_ID,
    name: input.destination.name || 'destination',
    lat: input.destination.lat,
    lon: input.destination.lon,
    kind: 'destination',
  };
  const destinationEdges = destinationWalkEdges(graph, destinationStop);
  const nodeOf = (id: string): PlanStop =>
    id === DESTINATION_ID ? destinationStop : graph.nodeMap.get(id)!;
  const walkEdgesFrom = (id: string): WalkEdge[] => {
    const edges = graph.walkAdj.get(id) || [];
    const toDestination = destinationEdges.get(id);
    return toDestination ? [...edges, toDestination] : edges;
  };

  // Distance of the hop that ends at valid[j]. The filter stores the path
  // distance when it removed stops between the two.
  const hopDistanceM = (valid: PlanPatternStop[], j: number): number => {
    const stored = valid[j].pathFromPrevM;
    if (typeof stored === 'number' && Number.isFinite(stored)) return stored;
    const a = nodeOf(valid[j - 1].stopId);
    const b = nodeOf(valid[j].stopId);
    return haversine(a.lat, a.lon, b.lat, b.lon);
  };

  // A realtime arrival at an earlier stop of a pattern limits when a vehicle
  // can be at a later stop. A vehicle that passed the earlier stop before
  // "now" is at the later stop by `now + ride`. The next vehicle is there at
  // `arrival + ride` or later. No vehicle is at the later stop between the
  // two times. An estimated boarding inside that gap moves to its end.
  const realtimeNow = nowMin ?? departMin;
  const realtimeStops = new Map<string, number[]>();
  const afterUpstreamGaps = (
    pattern: PlanPattern,
    valid: PlanPatternStop[],
    index: number,
    boardAt: number
  ): number => {
    if (!hasRealtimeDepartures || pattern.mode === 'metro') return boardAt;
    let indices = realtimeStops.get(pattern.id);
    if (!indices) {
      indices = [];
      valid.forEach((stop, i) => {
        const at = realtimeDepartures[`${pattern.id}:${stop.stopId}`];
        if (typeof at === 'number' && Number.isFinite(at)) indices!.push(i);
      });
      realtimeStops.set(pattern.id, indices);
    }
    const speed = pattern.speedKmh > 0 ? pattern.speedKmh : 20;
    let result = boardAt;
    // Nearest earlier stop first. A second pass is not necessary: each gap
    // end is later than the result that moved to it.
    for (let k = indices.length - 1; k >= 0; k--) {
      const from = indices[k];
      if (from >= index) continue;
      let distanceM = 0;
      for (let j = from + 1; j <= index; j++) distanceM += hopDistanceM(valid, j);
      const rideMin =
        (distanceM / 1000 / speed) * 60 + (pattern.dwellSec / 60) * (index - from - 1);
      const gapStart = realtimeNow + rideMin;
      const gapEnd = realtimeDepartures[`${pattern.id}:${valid[from].stopId}`] + rideMin;
      if (result > gapStart + 1e-9 && result < gapEnd - 1e-9) result = gapEnd;
    }
    return result;
  };

  // The metro form of afterUpstreamGaps. A metro arrival is known for one
  // alighting stop, so the gap applies to a ride to that stop only. Without
  // it, one stop on a short-turn train and an estimated wait at the next
  // station look faster than the through train that the live board shows.
  const metroRealtimeStops = new Map<string, number[]>();
  const afterMetroUpstreamGaps = (
    pattern: PlanPattern,
    valid: PlanPatternStop[],
    index: number,
    alightIndex: number,
    boardAt: number,
    hasS2s: boolean
  ): number => {
    if (!hasRealtimeDepartures) return boardAt;
    const arrivalAt = (from: number, alight: number): number | undefined => {
      const at = realtimeDepartures[`${pattern.id}:${valid[from].stopId}:${valid[alight].stopId}`];
      return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
    };
    let indices = metroRealtimeStops.get(pattern.id);
    if (!indices) {
      indices = [];
      for (let i = 0; i + 1 < valid.length; i++) {
        for (let j = i + 1; j < valid.length; j++) {
          if (arrivalAt(i, j) === undefined) continue;
          indices.push(i);
          break;
        }
      }
      metroRealtimeStops.set(pattern.id, indices);
    }
    const speed = pattern.speedKmh > 0 ? pattern.speedKmh : 20;
    let result = boardAt;
    for (let k = indices.length - 1; k >= 0; k--) {
      const from = indices[k];
      if (from >= index) continue;
      const at = arrivalAt(from, alightIndex);
      if (at === undefined) continue;
      let rideMin = 0;
      let distanceM = 0;
      for (let j = from + 1; j <= index && Number.isFinite(rideMin); j++) {
        // A missing S2S edge gives NaN: no train runs from there to here.
        if (hasS2s) rideMin += s2sMinutes[`${pattern.id}:${valid[j - 1].stopId}:${valid[j].stopId}`];
        else distanceM += hopDistanceM(valid, j);
      }
      if (!hasS2s) {
        rideMin = (distanceM / 1000 / speed) * 60 + (pattern.dwellSec / 60) * (index - from - 1);
      }
      if (!Number.isFinite(rideMin)) continue;
      const gapStart = realtimeNow + rideMin;
      const gapEnd = at + rideMin;
      if (result > gapStart + 1e-9 && result < gapEnd - 1e-9) result = gapEnd;
    }
    return result;
  };

  const transferPenalty = (rides: number): number => {
    const transfers = Math.max(0, rides - 1);
    if (prefer === 'fewest_transfers') return transfers * 1_000_000;
    return transfers * 0.01;
  };

  // Work counter for the searches. The caller can share one counter between
  // several calls of one request. See MAX_SEARCH_STEPS.
  const budget = input.searchBudget ?? { steps: 0 };

  // `relaxed` ignores time: each vehicle is at its stop at once and no stop is
  // blocked. It only tells if a route exists.
  const runSearch = (
    excluded: Set<string>,
    relaxed: boolean
  ): { label: Label | null; overBudget: boolean } => {
    const activeLabels = new Map<string, Label[]>();
    const queue = new MinHeap<Label>((a, b) =>
      a.cost !== b.cost ? a.cost < b.cost : a.arrival < b.arrival
    );

    // Labels at the same node and ride count compete on arrival and walking.
    const offer = (label: Label) => {
      budget.steps += 1;
      const key = `${label.node}|${label.rides}`;
      const kept: Label[] = [];
      for (const other of activeLabels.get(key) || []) {
        if (other.superseded) continue;
        if (other.arrival <= label.arrival + 1e-9 && other.walkM <= label.walkM + 1e-9) return;
        if (label.arrival <= other.arrival + 1e-9 && label.walkM <= other.walkM + 1e-9) {
          other.superseded = true;
          continue;
        }
        kept.push(other);
      }
      kept.push(label);
      activeLabels.set(key, kept);
      queue.push(label);
    };

    offer({
      node: ORIGIN_ID,
      rides: 0,
      arrival: departMin,
      cost: departMin,
      legs: [],
      firstPatternId: null,
      walkM: 0,
    });

    while (queue.size > 0) {
      const current = queue.pop()!;
      if (current.superseded) continue;
      if (current.node === DESTINATION_ID) return { label: current, overBudget: false };
      if (budget.steps > MAX_SEARCH_STEPS) return { label: null, overBudget: true };

      for (const edge of walkEdgesFrom(current.node)) {
        const walkM = current.walkM + edge.distanceM;
        if (walkM > maxWalkM + 1e-9) continue;
        const arrival = current.arrival + edge.minutes;
        const toStop = nodeOf(edge.to);
        const last = current.legs[current.legs.length - 1];
        let legs: PlanLeg[];
        if (last?.type === 'walk') {
          // Consecutive walking edges are one walking leg.
          const merged: PlanLeg = {
            ...last,
            to: endpoint(toStop),
            arrive: formatHHMM(arrival),
            walk_m: (last.walk_m ?? 0) + edge.distanceM,
            walk_min_range: [
              (last.walk_min_range?.[0] ?? 0) + edge.minMinutes,
              (last.walk_min_range?.[1] ?? 0) + edge.maxMinutes,
            ],
            walk_method:
              last.walk_method === edge.method
                ? last.walk_method
                : `${last.walk_method}+${edge.method}`,
          };
          legs = [...current.legs.slice(0, -1), merged];
        } else {
          legs = [
            ...current.legs,
            {
              type: 'walk',
              from: endpoint(nodeOf(current.node)),
              to: endpoint(toStop),
              depart: formatHHMM(current.arrival),
              arrive: formatHHMM(arrival),
              walk_m: edge.distanceM,
              walk_min_range: [edge.minMinutes, edge.maxMinutes],
              walk_method: edge.method,
              time_source: 'estimated',
            },
          ];
        }
        offer({
          node: edge.to,
          rides: current.rides,
          arrival,
          cost: arrival + transferPenalty(current.rides),
          legs,
          firstPatternId: current.firstPatternId,
          walkM,
        });
      }

      if (current.rides >= maxRides) continue;
      for (const { pattern, index } of boardingIndex.get(current.node) || []) {
        if (excluded.has(pattern.id)) continue;
        const valid = validStopsByPattern.get(pattern.id)!;
        const stopId = valid[index].stopId;
        const firstRide = current.rides === 0;

        // A blocked stop stays blocked for each boarding. If it applied to the
        // first ride only, one ride away and back would go around it.
        if (!relaxed && blockedBoardings[`${pattern.id}:${stopId}`]) continue;

        const hasSchedule = !!(pattern.departures && pattern.departures.length > 0);
        let scheduledWait: number | undefined;
        if (hasSchedule) {
          let next: number | undefined;
          for (const d of pattern.departures!) {
            if (d.stopId !== stopId) continue;
            if (d.departMin < current.arrival - 1e-6) continue;
            if (next === undefined || d.departMin < next) next = d.departMin;
          }
          const wait = next === undefined ? undefined : Math.max(0, next - current.arrival);
          if (wait !== undefined && wait <= MAX_SCHEDULED_WAIT_MIN + 1e-9) scheduledWait = wait;
        }

        let headwayWait: number | undefined;
        if (!hasSchedule && pattern.estimatedHeadwayMin > 0) {
          const candidateWait = pattern.estimatedHeadwayMin / 2;
          if (
            isHeadwayServiceTime(current.arrival) &&
            isHeadwayServiceTime(current.arrival + candidateWait)
          ) {
            headwayWait = candidateWait;
          }
        }

        const legacyWait =
          !hasRealtimeDepartures && firstRide
            ? realtimeWaits[`${pattern.id}:${stopId}`] ?? realtimeWaits[pattern.id]
            : undefined;

        // Bus and TRA: one realtime arrival for the boarding stop.
        let stopArrival: number | undefined;
        if (!relaxed && realtimeApplicable && pattern.mode !== 'metro') {
          const own = realtimeDepartures[`${pattern.id}:${stopId}`];
          if (typeof own === 'number' && Number.isFinite(own)) stopArrival = own;
        }

        // An estimated-headway boarding must agree with the realtime arrival
        // at an earlier stop of the same pattern.
        let headwayFromUpstream = false;
        if (!relaxed && realtimeApplicable && headwayWait !== undefined) {
          const estimatedBoard = current.arrival + headwayWait;
          const consistentBoard = afterUpstreamGaps(pattern, valid, index, estimatedBoard);
          if (consistentBoard > estimatedBoard) {
            headwayWait = consistentBoard - current.arrival;
            headwayFromUpstream = true;
            // The moved boarding has the limits of each estimated boarding:
            // no wait over 90 minutes, and a boarding time inside 05:00-24:30.
            if (
              headwayWait > MAX_SCHEDULED_WAIT_MIN + 1e-9 ||
              !isHeadwayServiceTime(consistentBoard)
            ) {
              headwayWait = undefined;
            }
          }
        }

        const speed = pattern.speedKmh > 0 ? pattern.speedKmh : 20;
        const boardingStop = nodeOf(stopId);
        const hasS2s =
          pattern.mode === 'metro' &&
          valid.some((stop, i) => {
            if (i + 1 >= valid.length) return false;
            const value = s2sMinutes[`${pattern.id}:${stop.stopId}:${valid[i + 1].stopId}`];
            return typeof value === 'number' && Number.isFinite(value);
          });
        let distanceM = 0;
        let s2sSum = 0;

        for (let j = index + 1; j < valid.length; j++) {
          const alightStop = nodeOf(valid[j].stopId);
          distanceM += hopDistanceM(valid, j);

          let rideMinutes: number;
          let rideScheduled: boolean;
          const boardingDepart = valid[index].departMin ?? valid[index].arriveMin;
          const alightingArrive = valid[j].arriveMin ?? valid[j].departMin;
          if (
            pattern.mode === 'tra' &&
            typeof boardingDepart === 'number' &&
            Number.isFinite(boardingDepart) &&
            typeof alightingArrive === 'number' &&
            Number.isFinite(alightingArrive)
          ) {
            let scheduledRide = alightingArrive - boardingDepart;
            while (scheduledRide < 0) scheduledRide += 1440;
            rideMinutes = scheduledRide;
            rideScheduled = true;
          } else if (hasS2s) {
            // A metro pattern with S2S data has no ride across a missing edge.
            const edge = s2sMinutes[`${pattern.id}:${valid[j - 1].stopId}:${valid[j].stopId}`];
            if (typeof edge !== 'number' || !Number.isFinite(edge)) break;
            s2sSum += edge;
            rideMinutes = s2sSum;
            rideScheduled = true;
          } else {
            const intermediateStops = Math.max(0, j - index - 1);
            rideMinutes =
              (distanceM / 1000 / speed) * 60 + (pattern.dwellSec / 60) * intermediateStops;
            rideScheduled = false;
          }

          let wait: number | undefined;
          let waitSource: TimeSource | undefined;
          let grace = false;
          let fromUpstream = false;
          if (relaxed) {
            wait = 0;
            waitSource = 'estimated';
          } else {
            // The metro ETA depends on the alighting stop: a short-turn train
            // is not usable for a stop after its terminal.
            let known = stopArrival;
            if (realtimeApplicable && pattern.mode === 'metro') {
              const live = realtimeDepartures[`${pattern.id}:${stopId}:${valid[j].stopId}`];
              if (typeof live === 'number' && Number.isFinite(live)) known = live;
            }
            // A realtime arrival applies when the passenger is at the stop no
            // later than one minute after it.
            if (known !== undefined && current.arrival <= known + 1 + 1e-9) {
              const knownWait = Math.max(0, known - current.arrival);
              // The data says that the next vehicle is too far away to use.
              if (knownWait > MAX_SCHEDULED_WAIT_MIN + 1e-9) continue;
              wait = knownWait;
              waitSource = 'realtime';
              grace = known < current.arrival - 1e-9;
            }
            if (wait === undefined && legacyWait !== undefined) {
              if (Number.isFinite(legacyWait) && legacyWait >= 0) {
                wait = legacyWait;
                waitSource = 'realtime';
              }
            }
            if (wait === undefined && scheduledWait !== undefined) {
              wait = scheduledWait;
              waitSource = 'scheduled';
            }
            if (wait === undefined && headwayWait !== undefined) {
              wait = headwayWait;
              waitSource = 'estimated';
              fromUpstream = headwayFromUpstream;
              if (realtimeApplicable && pattern.mode === 'metro') {
                const estimatedBoard = current.arrival + headwayWait;
                const consistentBoard = afterMetroUpstreamGaps(
                  pattern, valid, index, j, estimatedBoard, hasS2s
                );
                if (consistentBoard > estimatedBoard) {
                  // The moved boarding has the limits of each estimated boarding.
                  if (
                    consistentBoard - current.arrival > MAX_SCHEDULED_WAIT_MIN + 1e-9 ||
                    !isHeadwayServiceTime(consistentBoard)
                  ) {
                    continue;
                  }
                  wait = consistentBoard - current.arrival;
                  fromUpstream = true;
                }
              }
            }
          }
          if (wait === undefined || waitSource === undefined) continue;

          const usesHeadway = !relaxed && waitSource === 'estimated' && !fromUpstream;
          const arrival = current.arrival + wait + rideMinutes;
          const newRides = current.rides + 1;
          const rideLeg: PlanLeg = {
            type: 'ride',
            mode: pattern.mode,
            routeName: pattern.routeName,
            direction: pattern.direction,
            from: endpoint(boardingStop),
            to: endpoint(alightStop),
            depart: formatHHMM(current.arrival + wait),
            arrive: formatHHMM(arrival),
            wait_min: Math.round(wait),
            ride_min: Math.round(rideMinutes),
            estimated_headway_min: usesHeadway ? pattern.estimatedHeadwayMin : undefined,
            time_source: waitSource,
            scheduled_ride: rideScheduled || undefined,
            grace: grace || undefined,
            wait_from_upstream_eta: fromUpstream || undefined,
            family: pattern.family ?? routeFamily(pattern.routeName),
          };

          offer({
            node: valid[j].stopId,
            rides: newRides,
            arrival,
            cost: arrival + transferPenalty(newRides),
            legs: [...current.legs, rideLeg],
            firstPatternId: firstRide ? pattern.id : current.firstPatternId,
            walkM: current.walkM,
          });
        }
      }
    }

    return { label: null, overBudget: false };
  };

  const itineraries: PlanItinerary[] = [];
  const excluded = new Set<string>();
  let reason: PlanFailureReason | undefined;
  let searchTruncated = false;

  for (let run = 0; run < 3; run++) {
    const result = runSearch(excluded, false);
    if (result.overBudget) searchTruncated = true;
    if (!result.label) {
      if (run === 0) {
        // no_service: a route exists, but no vehicle is usable at this time.
        // no_route: there is no route even when each vehicle is there at once.
        const relaxedResult = runSearch(excluded, true);
        if (relaxedResult.overBudget) searchTruncated = true;
        reason = relaxedResult.label ? 'no_service' : 'no_route';
      }
      break;
    }

    const label = result.label;
    itineraries.push({
      legs: label.legs,
      total_min: Math.max(0, Math.round(label.arrival - departMin)),
      transfers: Math.max(0, label.rides - 1),
      rank_reason: '',
    });

    // The next alternative must start with a different route family.
    const firstRide = label.legs.find((leg) => leg.type === 'ride');
    if (!firstRide) break;
    for (const pattern of patterns) {
      if ((pattern.family ?? routeFamily(pattern.routeName)) === firstRide.family) {
        excluded.add(pattern.id);
      }
    }
  }

  if (itineraries.length === 0) {
    return { itineraries: [], reason, search_truncated: searchTruncated || undefined };
  }

  if (prefer === 'fewest_transfers') {
    itineraries.sort((a, b) => a.transfers - b.transfers || a.total_min - b.total_min);
  } else {
    itineraries.sort((a, b) => a.total_min - b.total_min || a.transfers - b.transfers);
  }

  itineraries.forEach((itinerary, index) => {
    if (index === 0) {
      itinerary.rank_reason =
        prefer === 'fewest_transfers'
          ? `轉乘最少（${itinerary.transfers} 次），全程約 ${itinerary.total_min} 分`
          : `最快抵達，全程約 ${itinerary.total_min} 分`;
      return;
    }
    const firstRide = itinerary.legs.find((leg) => leg.type === 'ride');
    itinerary.rank_reason = `替代方案：改搭 ${
      firstRide?.routeName || '其他路線'
    }，全程約 ${itinerary.total_min} 分`;
  });

  return { itineraries, search_truncated: searchTruncated || undefined };
}
