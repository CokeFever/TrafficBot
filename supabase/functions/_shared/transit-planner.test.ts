import {
  aggregateBusStops,
  assessBookedThsr,
  assessBookedTrainStopOrder,
  buildMetroNetwork,
  buildPlanGraph,
  clampMaxWalkM,
  combineFeederWithThsr,
  DEFAULT_MAX_NODES,
  DEFAULT_MAX_PATTERNS,
  computeArrivalWindow,
  ESTIMATED_HEADWAY_WARNING,
  filterPatternsTwoHop,
  formatHHMM,
  haversine,
  isHeadwayServiceTime,
  mapBusEtaToPatterns,
  mapMetroEtaToPatterns,
  MAX_SEARCH_STEPS,
  MAX_WALK_LIMIT_M,
  MAX_WALK_NEIGHBORS,
  METRO_COVERAGE_WARNING,
  metroLineName,
  pickBookedFeeder,
  pickThsrTrain,
  planItineraries,
  RAIL_NEIGHBOR_RESERVE,
  resolveBusRouteStops,
  routeFamily,
  scopedStopUid,
  selectEtaStopNames,
  selectTerminalAwareEta,
  traRouteFamily,
  walkEstimate,
  type ExactPlanLeg,
  type NodeKind,
  type PlanItinerary,
  type PlanPattern,
  type PlanStop,
} from './transit-planner.ts';
import {
  TRTC_LINE_TRANSFERS,
  TRTC_LINES,
  TRTC_PLAN_STOPS,
  TRTC_S2S_EDGES,
  trtcStation,
} from './transit-planner.test-fixtures.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function eq<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function stop(id: string, lat: number, lon: number, kind: NodeKind = 'bus'): PlanStop {
  return { id, name: id, lat, lon, kind };
}

function pattern(partial: Partial<PlanPattern> & Pick<PlanPattern, 'id' | 'stops'>): PlanPattern {
  return {
    mode: 'bus',
    routeName: partial.id,
    estimatedHeadwayMin: 10,
    speedKmh: 20,
    dwellSec: 0,
    ...partial,
  };
}

const seq = (...ids: string[]) => ids.map((stopId, index) => ({ stopId, seq: index + 1 }));
const ORIGIN = { lat: 25.0, lon: 121.5, name: 'origin' };
/** Latitude that is `meters` north of 25.0. */
const north = (meters: number) => 25.0 + meters / 111194.93;
const rides = (itinerary: PlanItinerary) => itinerary.legs.filter((leg) => leg.type === 'ride');
const walkTotal = (itinerary: PlanItinerary) =>
  itinerary.legs.reduce((sum, leg) => sum + (leg.type === 'walk' ? leg.walk_m ?? 0 : 0), 0);
const clock = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** Rules that every itinerary must obey. */
function assertSound(itinerary: PlanItinerary, maxWalkM: number, label: string): void {
  let previousArrive: number | undefined;
  let previousType: string | undefined;
  for (const leg of itinerary.legs) {
    assert(!(leg.type === 'walk' && previousType === 'walk'), `${label}: two walking legs in a row`);
    if (leg.type === 'walk') {
      assert((leg.walk_m ?? 0) <= maxWalkM, `${label}: walking leg ${leg.walk_m} m > ${maxWalkM}`);
    }
    const depart = clock(leg.depart);
    const arrive = clock(leg.arrive);
    assert(arrive >= depart, `${label}: leg arrives before it departs (${leg.depart}→${leg.arrive})`);
    if (previousArrive !== undefined) {
      assert(depart >= previousArrive, `${label}: leg departs before the previous leg arrives`);
    }
    assert((leg.wait_min ?? 0) >= 0, `${label}: negative wait`);
    previousArrive = arrive;
    previousType = leg.type;
  }
  assert(walkTotal(itinerary) <= maxWalkM, `${label}: total walking ${walkTotal(itinerary)} m > ${maxWalkM}`);
}

// ---------------------------------------------------------------------------
// Metro fixture helpers
// ---------------------------------------------------------------------------

const METRO = buildMetroNetwork({
  lines: TRTC_LINES,
  s2sEdges: TRTC_S2S_EDGES,
  patternPrefix: 'metro:TRTC:',
});
const METRO_WALK_OVERRIDES: Record<string, number> = {};
for (const t of TRTC_LINE_TRANSFERS) METRO_WALK_OVERRIDES[`metro:${t.from}|metro:${t.to}`] = t.minutes;

function planMetro(
  fromId: string,
  toId: string,
  departMin: number,
  extra: Partial<Parameters<typeof planItineraries>[0]> = {},
  network = METRO
) {
  const from = trtcStation(fromId);
  const to = trtcStation(toId);
  return planItineraries({
    stops: TRTC_PLAN_STOPS,
    patterns: network.patterns,
    s2sMinutes: network.s2sMinutes,
    walkTimeOverrides: METRO_WALK_OVERRIDES,
    origin: { lat: from.lat, lon: from.lon, name: from.name },
    destination: { lat: to.lat, lon: to.lon, name: to.name },
    departMin,
    maxTransfers: 2,
    maxWalkM: 1000,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Item 1: metro branch topology from S2S edges
// ---------------------------------------------------------------------------

Deno.test('metro topology: S2S edges connect the branches, station order does not', () => {
  const linked = (a: string, b: string) => METRO.adjacency.get(a)?.has(b) === true;
  assert(linked('O12', 'O50') && linked('O50', 'O12'), 'O12-O50 are adjacent');
  assert(!linked('O21', 'O50'), 'O21-O50 are not adjacent');
  assert(linked('R22', 'R22A'), 'R22-R22A are adjacent');
  assert(!linked('R22A', 'R23'), 'R22A-R23 are not adjacent');
  assert(linked('G03', 'G03A'), 'G03-G03A are adjacent');
  assert(!linked('G03A', 'G04'), 'G03A-G04 are not adjacent');
  eq(METRO.unservedStations.length, 0, 'every fixture station has a ride');
  eq(METRO.warnings.length, 0, 'no warning with complete S2S data');

  // No pattern rides straight between two branches of one junction.
  for (const p of METRO.patterns) {
    const ids = p.stops.map((s) => s.stopId);
    assert(
      !(ids.includes('metro:O54') && ids.includes('metro:O19')),
      `pattern ${p.id} joins the Luzhou and Xinzhuang branches`
    );
    assert(
      !(ids.includes('metro:R22A') && ids.includes('metro:R28')),
      `pattern ${p.id} joins Xinbeitou and Tamsui`
    );
  }
  assert(METRO.patterns.every((p) => p.routeName === metroLineName(p.id.split(':')[2])), 'line names');

  // One pattern for each through service and direction.
  const terminals = METRO.patterns
    .map((p) => `${p.stops[0].stopId}>${p.stops[p.stops.length - 1].stopId}`.replaceAll('metro:', ''))
    .sort()
    .join(' ');
  eq(
    terminals,
    [
      'G01>G19', 'G19>G01', 'G03>G03A', 'G03A>G03',
      'O01>O21', 'O21>O01', 'O01>O54', 'O54>O01',
      'R02>R28', 'R28>R02', 'R22>R22A', 'R22A>R22',
    ].sort().join(' '),
    'through services of the three lines'
  );
});

Deno.test('metro: 蘆洲→輔大 transfers at 大橋頭 with S2S ride times', () => {
  const result = planMetro('O54', 'O19', 480);
  eq(result.reason, undefined, 'no failure reason');
  const best = result.itineraries[0];
  assertSound(best, 1000, '蘆洲→輔大');
  const legs = rides(best);
  eq(legs.length, 2, 'two metro rides');
  eq(legs[0].from.name, '蘆洲', 'first ride starts at 蘆洲');
  eq(legs[0].to.name, '大橋頭', 'first ride ends at 大橋頭');
  eq(legs[1].from.name, '大橋頭', 'second ride starts at 大橋頭');
  eq(legs[1].to.name, '輔大', 'second ride ends at 輔大');
  eq(legs[0].ride_min, 11, 'O54→O12 is 4 x 2 + 3 minutes of S2S time');
  eq(legs[1].ride_min, 14, 'O12→O19 is 7 x 2 minutes of S2S time');
  eq(best.transfers, 1, 'one transfer');
  eq(walkTotal(best), 0, 'no walking');
});

Deno.test('metro: 行天宮→輔大 rides through 大橋頭 and never walks to another station', () => {
  for (const prefer of ['fastest', 'fewest_transfers'] as const) {
    const result = planMetro('O09', 'O19', 480, { prefer });
    const best = result.itineraries[0];
    assert(best, `${prefer}: itinerary exists`);
    assertSound(best, 1000, `行天宮→輔大 ${prefer}`);
    const legs = rides(best);
    eq(legs.length, 1, `${prefer}: one ride on the 迴龍 train`);
    eq(legs[0].from.name, '行天宮', `${prefer}: boards at 行天宮`);
    eq(legs[0].to.name, '輔大', `${prefer}: stays on the train at 大橋頭`);
    eq(best.transfers, 0, `${prefer}: no transfer`);
    eq(walkTotal(best), 0, `${prefer}: no walking detour`);
    eq(best.total_min, 2 + 6 + 14, `${prefer}: one wait + S2S time only`);
  }
});

Deno.test('metro through service: 台北車站→淡水 is one ride with max_transfers=0', () => {
  const result = planMetro('R10', 'R28', 480, { maxTransfers: 0 });
  eq(result.reason, undefined, 'no failure reason');
  const best = result.itineraries[0];
  assert(best, '台北車站→淡水 exists with max_transfers=0');
  assertSound(best, 1000, '台北車站→淡水');
  eq(best.transfers, 0, 'no transfer at 北投');
  const legs = rides(best);
  eq(legs.length, 1, 'one ride');
  eq(legs[0].to.name, '淡水', 'the ride ends at 淡水');
  eq(legs[0].ride_min, 36, 'R10→R28 is 18 x 2 minutes of S2S time');
  eq(best.total_min, 2 + 36, 'one headway wait, no second wait at 北投');
});

Deno.test('metro through service: 蘆洲→新店 has an itinerary with the default max_transfers', () => {
  const result = planMetro('O54', 'G01', 480, { maxTransfers: undefined });
  eq(result.reason, undefined, 'no failure reason');
  const best = result.itineraries[0];
  assert(best, '蘆洲→新店 exists with the default max_transfers');
  assertSound(best, 1000, '蘆洲→新店');
  eq(rides(best).map((leg) => leg.to.name).join('>'), '古亭>新店', 'one change, at 古亭');
  eq(best.transfers, 1, 'the Luzhou train and the Xindian train are through rides');
  eq(best.total_min, 2 + 25 + 2 + 2 + 16, 'two waits, one 2-minute change, S2S ride times');
});

Deno.test('metro through service: 蘆洲→輔大 is never a through ride', () => {
  const withTransfer = planMetro('O54', 'O19', 480).itineraries[0];
  assert(withTransfer, '蘆洲→輔大 exists');
  assert(withTransfer.transfers >= 1, `蘆洲→輔大 has a transfer, got ${withTransfer.transfers}`);

  const direct = planMetro('O54', 'O19', 480, { maxTransfers: 0 });
  eq(direct.itineraries.length, 0, 'no itinerary with max_transfers=0');
  eq(direct.reason, 'no_route', 'no train runs from the Luzhou branch to the Xinzhuang branch');
});

Deno.test('metro through service: a shuttle branch always changes at its junction', () => {
  for (const [fromId, toId, junction] of [
    ['R10', 'R22A', '北投'],
    ['R28', 'R22A', '北投'],
    ['G19', 'G03A', '七張'],
    ['G01', 'G03A', '七張'],
  ]) {
    const best = planMetro(fromId, toId, 480).itineraries[0];
    assert(best, `${fromId}→${toId} exists`);
    eq(best.transfers, 1, `${fromId}→${toId} has one transfer`);
    eq(rides(best)[0].to.name, junction, `${fromId}→${toId} changes at ${junction}`);
    // One ride can end at the junction and a walk can do the rest. No ride
    // goes from the other side of the junction into the shuttle station.
    for (const oneRide of planMetro(fromId, toId, 480, { maxTransfers: 0 }).itineraries) {
      assert(
        rides(oneRide).every((leg) => leg.to.name === junction),
        `${fromId}→${toId} has no through ride`
      );
    }
  }
});

Deno.test('metro: 新北投 and 小碧潭 have a route through their junction', () => {
  const xinbeitou = planMetro('R10', 'R22A', 480).itineraries[0];
  assert(xinbeitou, '台北車站→新北投 exists');
  eq(rides(xinbeitou).map((leg) => leg.to.name).join('>'), '北投>新北投', 'changes at 北投');

  const xiaobitan = planMetro('G03A', 'G01', 480).itineraries[0];
  assert(xiaobitan, '小碧潭→新店 exists');
  eq(rides(xiaobitan).map((leg) => leg.to.name).join('>'), '七張>新店', 'changes at 七張');
});

Deno.test('metro: S2S failure gives a warning and no invented ride', () => {
  const none = buildMetroNetwork({ lines: TRTC_LINES, s2sEdges: [] });
  eq(none.patterns.length, 0, 'no pattern without S2S data');
  assert(none.warnings.some((w) => w.includes('S2S')), 'warning names the S2S data');
  assert(none.unservedStations.includes('O54'), '蘆洲 is unserved');
  const failed = planMetro('O54', 'O19', 480, {}, none);
  eq(failed.itineraries.length, 0, 'no itinerary');
  eq(failed.reason, 'no_route', 'reason is no_route');

  // The Luzhou branch edges are missing: the branch has no ride, the rest works.
  const isBranch = (id: string) => /^O5\d$/.test(id);
  const partial = buildMetroNetwork({
    lines: TRTC_LINES,
    s2sEdges: TRTC_S2S_EDGES.filter((e) => !isBranch(e.from) && !isBranch(e.to)),
  });
  eq(
    partial.unservedStations.filter(isBranch).sort().join(','),
    'O50,O51,O52,O53,O54',
    'branch stations are reported'
  );
  assert(partial.warnings.some((w) => w.includes('O54')), 'warning lists the stations');
  const branch = planMetro('O54', 'O19', 480, {}, partial);
  eq(branch.itineraries.length, 0, 'no ride from a station without S2S edges');
  eq(branch.reason, 'no_route', 'branch station is no_route');
  assert(planMetro('O09', 'O19', 480, {}, partial).itineraries.length >= 1, 'main line still works');
});

Deno.test('metro: a pattern never rides across a missing S2S edge', () => {
  const result = planItineraries({
    stops: [
      stop('O21', 25.0, 121.5, 'metro'),
      stop('O50', 25.01, 121.5, 'metro'),
      stop('O51', 25.02, 121.5, 'metro'),
    ],
    patterns: [pattern({ id: 'metro:O:0', mode: 'metro', stops: seq('O21', 'O50', 'O51') })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.02, lon: 121.5 },
    departMin: 480,
    maxTransfers: 0,
    maxWalkM: 0,
    s2sMinutes: { 'metro:O:0:O50:O51': 3 },
  });
  eq(result.itineraries.length, 0, 'no ride across the missing O21-O50 edge');
});

// ---------------------------------------------------------------------------
// Item 2: scheduled wait limit and headway service window
// ---------------------------------------------------------------------------

Deno.test('service window: 02:30 and 00:29 台北車站→淡水 are no_service', () => {
  // A scheduled bus from 台北車站 to 淡水. The first departure is 05:10.
  const taipei = trtcStation('R10');
  const tamsui = trtcStation('R28');
  const nightStops = [
    ...TRTC_PLAN_STOPS,
    stop('bus:taipei', taipei.lat, taipei.lon),
    stop('bus:tamsui', tamsui.lat, tamsui.lon),
  ];
  const firstBus = pattern({
    id: 'bus:first',
    estimatedHeadwayMin: 0,
    departures: [{ stopId: 'bus:taipei', departMin: 310 }],
    stops: seq('bus:taipei', 'bus:tamsui'),
  });
  const plan = (departMin: number) =>
    planMetro('R10', 'R28', departMin, {
      stops: nightStops,
      patterns: [...METRO.patterns, firstBus],
    });

  for (const departMin of [150, 29, 31, 219]) {
    const result = plan(departMin);
    eq(result.itineraries.length, 0, `no itinerary at ${formatHHMM(departMin)}`);
    eq(result.reason, 'no_service', `no_service at ${formatHHMM(departMin)}`);
  }

  // 03:40 is 90 minutes before the 05:10 bus: the scheduled bus is usable.
  const early = plan(220).itineraries[0];
  assert(early, '90-minute scheduled wait is usable');
  eq(rides(early)[0].time_source, 'scheduled', 'scheduled bus');
  eq(rides(early)[0].wait_min, 90, 'wait is 90 minutes');

  const day = plan(480).itineraries[0];
  assert(day, '08:00 has a metro itinerary');
  eq(rides(day).map((leg) => leg.to.name).join('>'), '淡水', 'one metro ride through 北投');
});

Deno.test('service window: a scheduled wait of more than 90 minutes is not usable', () => {
  const base = {
    stops: [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)],
    patterns: [pattern({
      id: 'bus:sched',
      estimatedHeadwayMin: 0,
      departures: [{ stopId: 'A', departMin: 600 }],
      stops: seq('A', 'B'),
    })],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5 },
    maxTransfers: 0,
    maxWalkM: 1000,
  };
  eq(planItineraries({ ...base, departMin: 510 }).itineraries.length, 1, '90-minute wait is usable');
  const tooLong = planItineraries({ ...base, departMin: 509 });
  eq(tooLong.itineraries.length, 0, '91-minute wait is not usable');
  eq(tooLong.reason, 'no_service', 'reason is no_service');
  const afterLast = planItineraries({ ...base, departMin: 601 });
  eq(afterLast.reason, 'no_service', 'after the last departure is no_service');
  eq(planItineraries({ ...base, departMin: 24 * 60 + 31 }).reason, 'no_service', 'after 24:30');
});

Deno.test('service window: estimated-headway boarding is strictly 05:00-24:30', () => {
  assert(!isHeadwayServiceTime(0), '00:00 is closed');
  assert(!isHeadwayServiceTime(29), '00:29 is closed');
  assert(!isHeadwayServiceTime(299), '04:59 is closed');
  assert(isHeadwayServiceTime(300), '05:00 is open');
  assert(isHeadwayServiceTime(1470), '24:30 is open');
  assert(!isHeadwayServiceTime(1471), '24:31 is closed');

  const base = {
    stops: [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)],
    patterns: [pattern({ id: 'bus:night', estimatedHeadwayMin: 10, stops: seq('A', 'B') })],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5 },
    maxTransfers: 0,
    maxWalkM: 1000,
  };
  for (const departMin of [0, 15, 29, 30, 120, 299]) {
    const result = planItineraries({ ...base, departMin });
    eq(result.itineraries.length, 0, `no itinerary at ${departMin}`);
    eq(result.reason, 'no_service', `no_service at ${departMin}`);
  }
  eq(planItineraries({ ...base, departMin: 300 }).itineraries.length, 1, '05:00 is serviceable');
  // Headway 10 gives a 5-minute wait. Boarding at 24:30 is the last one.
  eq(planItineraries({ ...base, departMin: 1465 }).itineraries.length, 1, 'boards at 24:30');
  const late = planItineraries({ ...base, departMin: 1466 });
  eq(late.itineraries.length, 0, 'boarding at 24:31 is closed');
  eq(late.reason, 'no_service', 'reason is no_service');
});

// ---------------------------------------------------------------------------
// Item 3: walking limit
// ---------------------------------------------------------------------------

Deno.test('walk limit: one leg uses the x1.35 distance', () => {
  const plan = (stopNorthM: number) =>
    planItineraries({
      stops: [stop('A', north(stopNorthM), 121.5), stop('B', north(6000), 121.5)],
      patterns: [pattern({ id: 'bus', stops: seq('A', 'B') })],
      origin: ORIGIN,
      destination: { lat: north(6000), lon: 121.5 },
      departMin: 480,
      maxWalkM: 1000,
    });
  // 760 m straight is 1026 m of walking: over the limit.
  const tooFar = plan(760);
  eq(tooFar.itineraries.length, 0, '1026 m walk is rejected');
  eq(tooFar.reason, 'no_route', 'reason is no_route');
  // 730 m straight is about 985 m of walking.
  const ok = plan(730).itineraries[0];
  assert(ok, '985 m walk is accepted');
  assertSound(ok, 1000, 'single leg');
  eq(
    ok.legs[0].walk_m,
    walkEstimate(haversine(25.0, 121.5, north(730), 121.5)).distance_m,
    'the leg reports the adjusted distance'
  );
  assert(ok.legs[0].walk_m! > 730 * 1.3, 'the reported distance is not the straight line');
});

Deno.test('walk limit: the total of all walking legs is limited', () => {
  // 600 m to the first stop and 600 m from the last stop.
  const plan = (maxWalkM: number) =>
    planItineraries({
      stops: [stop('A', north(444.4), 121.5), stop('B', north(6000), 121.5)],
      patterns: [pattern({ id: 'bus', stops: seq('A', 'B') })],
      origin: ORIGIN,
      destination: { lat: north(6444.4), lon: 121.5 },
      departMin: 480,
      maxWalkM,
    });
  eq(plan(1000).itineraries.length, 0, '600 + 600 m is over a 1000 m limit');
  const ok = plan(1300).itineraries[0];
  assert(ok, '600 + 600 m is inside a 1300 m limit');
  eq(walkTotal(ok), 1200, 'total walking');
  assertSound(ok, 1300, 'total walking');
});

Deno.test('walk limit: a chain of 816 m walks does not go around the limit', () => {
  // Nine nodes in a line, each 816 m of walking from the previous one.
  const hop = 816 / 1.35;
  const chain = Array.from({ length: 9 }, (_, i) => stop(`W${i + 1}`, north(hop * (i + 1)), 121.5));
  const far = [stop('X', 25.3, 121.5), stop('Y', 25.31, 121.5)];
  const plan = (targetHop: number, maxWalkM: number) =>
    planItineraries({
      stops: [...chain, ...far],
      patterns: [pattern({ id: 'bus:far', stops: seq('X', 'Y') })],
      origin: ORIGIN,
      destination: { lat: north(hop * targetHop), lon: 121.5 },
      departMin: 480,
      maxWalkM,
    });
  for (const maxWalkM of [1000, 1500, 9999]) {
    eq(plan(9, maxWalkM).itineraries.length, 0, `nine hops are rejected at ${maxWalkM}`);
    eq(plan(2, maxWalkM).itineraries.length, 0, `two hops (1632 m) are rejected at ${maxWalkM}`);
    eq(plan(1, maxWalkM).itineraries.length, 1, `one hop (816 m) is accepted at ${maxWalkM}`);
  }
});

Deno.test('walk limit: consecutive walking edges are one leg and count together', () => {
  // origin -> A is 540 m. A -> B is 405 m through a fast transfer-table link.
  const stops = [
    stop('A', north(400), 121.5, 'metro'),
    stop('B', north(700), 121.5, 'metro'),
    stop('C', north(6000), 121.5, 'metro'),
  ];
  const plan = (maxWalkM: number) =>
    planItineraries({
      stops,
      patterns: [pattern({ id: 'metro:x', mode: 'metro', stops: seq('B', 'C') })],
      origin: ORIGIN,
      destination: { lat: north(6000), lon: 121.5 },
      departMin: 480,
      maxWalkM,
      walkTimeOverrides: { 'A|B': 0.1 },
    });
  const merged = plan(1000).itineraries[0];
  assert(merged, 'itinerary exists at 1000 m');
  assertSound(merged, 1000, 'merged walk');
  eq(merged.legs[0].type, 'walk', 'first leg is a walk');
  eq(merged.legs[0].to.stopId, 'B', 'the walk goes through A to B as one leg');
  eq(merged.legs[0].walk_m, 945, '540 + 405 m');
  assert(merged.legs[0].walk_method!.includes('tdx_line_transfer_table'), 'both methods are named');
  // Each edge is under 900 m, but the merged walk is 945 m.
  eq(plan(900).itineraries.length, 0, 'the merged walk is over a 900 m limit');
});

Deno.test('walk limit: max_walk is clamped to 1500 m', () => {
  eq(MAX_WALK_LIMIT_M, 1500, 'limit constant');
  eq(clampMaxWalkM(5000), 1500, 'clamp high');
  eq(clampMaxWalkM(undefined), 1000, 'default');
  eq(clampMaxWalkM(-5), 0, 'clamp low');
  const plan = (stopNorthM: number) =>
    planItineraries({
      stops: [stop('A', north(stopNorthM), 121.5), stop('B', north(6000), 121.5)],
      patterns: [pattern({ id: 'bus', stops: seq('A', 'B') })],
      origin: ORIGIN,
      destination: { lat: north(6000), lon: 121.5 },
      departMin: 480,
      maxWalkM: 5000,
    });
  eq(plan(1200).itineraries.length, 0, '1620 m walk is rejected even with max_walk 5000');
  eq(plan(1100).itineraries.length, 1, '1485 m walk is accepted');
});

// ---------------------------------------------------------------------------
// Item 4: honest headway
// ---------------------------------------------------------------------------

Deno.test('headway: an estimated wait is labelled estimated with estimated_headway_min', () => {
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.005, 121.5), stop('C', 25.01, 121.5)];
  const result = planItineraries({
    stops,
    patterns: [pattern({ id: 'bus:201', routeName: '201', stops: seq('A', 'B', 'C') })],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5, name: 'dest' },
    departMin: 480,
  });
  eq(result.reason, undefined, 'no failure reason');
  const ride = rides(result.itineraries[0])[0];
  eq(ride.routeName, '201', 'route name');
  eq(ride.wait_min, 5, 'wait is half of the estimated headway');
  eq(ride.time_source, 'estimated', 'time source');
  eq(ride.estimated_headway_min, 10, 'estimated headway is reported');
  eq(ride.scheduled_ride, undefined, 'bus ride time is not scheduled');

  // Metro: S2S ride time, estimated wait. The leg stays estimated.
  const metroRide = rides(planMetro('O09', 'O12', 480).itineraries[0])[0];
  eq(metroRide.time_source, 'estimated', 'metro leg with a headway wait is estimated');
  eq(metroRide.scheduled_ride, true, 'S2S ride time is noted');
  eq(metroRide.estimated_headway_min, 4, 'metro estimated headway');

  assert(ESTIMATED_HEADWAY_WARNING.includes('estimated_headway_min'), 'warning names the field');
  assert(ESTIMATED_HEADWAY_WARNING.includes('非官方班距'), 'warning says it is not official');
});

Deno.test('headway: scheduled and realtime waits do not report an estimated headway', () => {
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)];
  const base = {
    stops,
    patterns: [pattern({
      id: 'bus:rt',
      estimatedHeadwayMin: 0,
      departures: [{ stopId: 'A', departMin: 500 }],
      stops: seq('A', 'B'),
    })],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5, name: 'dest' },
    departMin: 480,
    maxTransfers: 0,
  };
  const scheduled = rides(planItineraries(base).itineraries[0])[0];
  eq(scheduled.wait_min, 20, 'scheduled wait');
  eq(scheduled.time_source, 'scheduled', 'scheduled source');
  eq(scheduled.estimated_headway_min, undefined, 'no estimated headway on a scheduled wait');

  const realtime = rides(
    planItineraries({ ...base, realtimeWaits: { 'bus:rt:A': 3 } }).itineraries[0]
  )[0];
  eq(realtime.wait_min, 3, 'realtime wait overrides the timetable');
  eq(realtime.time_source, 'realtime', 'realtime source');
  eq(realtime.estimated_headway_min, undefined, 'no estimated headway on a realtime wait');
});

// ---------------------------------------------------------------------------
// Item 5: realtime ETA
// ---------------------------------------------------------------------------

Deno.test('metro ETA: a 北投 train is not a 淡水 train', () => {
  const adjacency = METRO.adjacency;
  const toTamsui = ['R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'R19', 'R20',
    'R21', 'R22', 'R23', 'R24', 'R25', 'R26', 'R27', 'R28'];
  const beitouTrain = [{ destinationId: 'R22', minutes: 2 }];
  eq(selectTerminalAwareEta(beitouTrain, toTamsui, toTamsui.indexOf('R28'), adjacency), undefined,
    '北投 train does not serve 淡水');
  eq(selectTerminalAwareEta(beitouTrain, toTamsui, toTamsui.indexOf('R23'), adjacency), undefined,
    '北投 train does not serve 復興崗');
  eq(selectTerminalAwareEta(beitouTrain, toTamsui, toTamsui.indexOf('R22'), adjacency), 2,
    '北投 train serves 北投 (terminal = alighting stop)');
  eq(selectTerminalAwareEta(beitouTrain, toTamsui, toTamsui.indexOf('R15'), adjacency), 2,
    '北投 train serves 劍潭');
  const both = [...beitouTrain, { destinationId: 'R28', minutes: 7 }];
  eq(selectTerminalAwareEta(both, toTamsui, toTamsui.indexOf('R28'), adjacency), 7,
    '淡水 uses the 淡水 train');
  eq(selectTerminalAwareEta([{ minutes: 1 }], toTamsui, 5, adjacency), undefined,
    'a train without a terminal is never used');
  eq(selectTerminalAwareEta([{ destinationId: 'R02', minutes: 1 }], toTamsui, 5, adjacency),
    undefined, 'a train to 象山 goes the other way');

  // Junction: at 大橋頭 toward 迴龍, a 蘆洲 train is on the other branch.
  const toHuilong = ['O12', 'O13', 'O14', 'O15', 'O16', 'O17', 'O18', 'O19', 'O20', 'O21'];
  eq(selectTerminalAwareEta([{ destinationId: 'O54', minutes: 1 }], toHuilong, 7, adjacency),
    undefined, '蘆洲 train does not serve 輔大');
  eq(selectTerminalAwareEta([{ destinationId: 'O21', minutes: 3 }], toHuilong, 7, adjacency), 3,
    '迴龍 train serves 輔大');
  // Trunk: both branch trains pass the trunk stations after the boarding stop.
  const trunk = ['O09', 'O10', 'O11', 'O12'];
  eq(selectTerminalAwareEta([{ destinationId: 'O54', minutes: 4 }], trunk, 3, adjacency), 4,
    'a 蘆洲 train serves 行天宮→大橋頭');
  eq(selectTerminalAwareEta([{ destinationId: 'O01', minutes: 1 }], trunk, 3, adjacency),
    undefined, 'a 南勢角 train goes the other way');
});

Deno.test('metro ETA: the planner waits for the train that reaches the alighting stop', () => {
  // A through pattern 台北車站→淡水, to prove the per-alighting-stop lookup.
  const ids = ['R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'R19', 'R20', 'R21',
    'R22', 'R23', 'R24', 'R25', 'R26', 'R27', 'R28'];
  const through = pattern({
    id: 'metro:through',
    mode: 'metro',
    routeName: 'R',
    estimatedHeadwayMin: 4,
    speedKmh: 35,
    stops: seq(...ids.map((id) => `metro:${id}`)),
  });
  const realtimeDepartures = mapMetroEtaToPatterns({
    patterns: [through],
    adjacency: METRO.adjacency,
    liveByStation: new Map([['R10', [
      { destinationId: 'R22', minutes: 1 },
      { destinationId: 'R28', minutes: 8 },
    ]]]),
    nowMin: 480,
  });
  eq(realtimeDepartures['metro:through:metro:R10:metro:R22'], 481, '北投 uses the 1-minute train');
  eq(realtimeDepartures['metro:through:metro:R10:metro:R28'], 488, '淡水 uses the 8-minute train');

  // maxTransfers 0: one ride, so a change at 北投 does not hide the lookup.
  const plan = (toId: string) =>
    planMetro('R10', toId, 480, {
      patterns: [through],
      s2sMinutes: {},
      realtimeDepartures,
      nowMin: 480,
      maxTransfers: 0,
    });
  const tamsui = rides(plan('R28').itineraries[0])[0];
  eq(tamsui.wait_min, 8, '淡水 waits for the 淡水 train');
  eq(tamsui.time_source, 'realtime', 'realtime source');
  eq(rides(plan('R22').itineraries[0])[0].wait_min, 1, '北投 takes the first train');
});

Deno.test('metro ETA: a change to the next train does not go around the live board', () => {
  // 台北車站 at 08:00: a 北投 train in 1 minute, a 淡水 train in 8 minutes.
  const realtimeDepartures = mapMetroEtaToPatterns({
    patterns: METRO.patterns,
    adjacency: METRO.adjacency,
    liveByStation: new Map([['R10', [
      { destinationId: 'R22', minutes: 1 },
      { destinationId: 'R28', minutes: 8 },
    ]]]),
    nowMin: 480,
  });
  for (const prefer of ['fastest', 'fewest_transfers'] as const) {
    const result = planMetro('R10', 'R28', 480, { realtimeDepartures, nowMin: 480, prefer });
    const best = result.itineraries[0];
    assertSound(best, 1000, `台北車站→淡水 ${prefer}`);
    eq(rides(best).length, 1, `${prefer}: one through ride`);
    eq(rides(best)[0].wait_min, 8, `${prefer}: waits for the 淡水 train`);
    eq(best.total_min, 8 + 36, `${prefer}: no itinerary gets there before the 淡水 train`);
  }

  // The same trip with one forced change: the second train is the 淡水 train
  // that the live board shows, 24 minutes of ride time later at 北投.
  const viaBeitou = planItineraries({
    stops: TRTC_PLAN_STOPS,
    patterns: METRO.patterns,
    s2sMinutes: METRO.s2sMinutes,
    origin: trtcStation('R22'),
    destination: trtcStation('R28'),
    departMin: 505,
    nowMin: 480,
    maxWalkM: 1000,
    realtimeDepartures,
  }).itineraries[0];
  const leg = rides(viaBeitou)[0];
  eq(leg.depart, formatHHMM(488 + 24), 'the 淡水 train is at 北投 at 08:32');
  eq(leg.time_source, 'estimated', 'the wait is an estimate');
  eq(leg.wait_from_upstream_eta, true, 'the wait comes from the live board of 台北車站');
  eq(leg.estimated_headway_min, undefined, 'no headway estimate is reported');
});

Deno.test('bus ETA: stop names cover the origin city, adjacent cities, and InterCity', () => {
  const origin = { lat: 25.0, lon: 121.5 };
  const names = selectEtaStopNames(
    [
      { stopUid: 'T1', name: '公館', lat: north(50), lon: 121.5, scope: 'Taipei' },
      { stopUid: 'T2', name: '公館', lat: north(80), lon: 121.5, scope: 'Taipei' },
      { stopUid: 'T3', name: '台大', lat: north(300), lon: 121.5, scope: 'Taipei' },
      { stopUid: 'N1', name: '福和橋', lat: north(600), lon: 121.5, scope: 'NewTaipei' },
      { stopUid: 'I1', name: '公館', lat: north(120), lon: 121.5, scope: 'InterCity' },
      { stopUid: 'K1', name: '基隆車站', lat: 25.13, lon: 121.74, scope: 'Keelung' },
    ],
    origin,
    1000
  );
  eq(Array.from(names.keys()).sort().join(','), 'InterCity,NewTaipei,Taipei', 'scopes in reach');
  eq(names.get('Taipei')!.join(','), '公館,台大', 'distinct names, nearest first');
  eq(names.get('InterCity')!.join(','), '公館', 'InterCity stop name');
});

Deno.test('bus ETA: InterCity 9026 realtime applies to the right feed, stop, and direction', () => {
  // The same StopUID text exists in the Taipei feed and the InterCity feed.
  const stops = [
    { stopUid: 'S100', stopId: '100', stationId: 'T1', name: '公館', lat: 25.0, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'S200', stopId: '200', stationId: 'T2', name: '市區終點', lat: 25.05, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'S100', stopId: '100', stationId: 'I1', name: '公館', lat: 25.0, lon: 121.5, scope: 'InterCity' },
    { stopUid: 'S900', stopId: '900', stationId: 'I9', name: '基隆', lat: 25.13, lon: 121.74, scope: 'InterCity' },
  ];
  const { nodes, stopUidToNode } = aggregateBusStops(stops);
  const tpe = stopUidToNode.get('Taipei:S100')!;
  const tpeEnd = stopUidToNode.get('Taipei:S200')!;
  const ic = stopUidToNode.get('InterCity:S100')!;
  const icEnd = stopUidToNode.get('InterCity:S900')!;
  assert(tpe !== ic, 'the two feeds do not share a node');

  const refs = [
    { patternId: 'ic:9026:0', scope: 'InterCity', routeName: '9026', direction: 'outbound', nodeIds: [ic, icEnd] },
    { patternId: 'ic:9026:1', scope: 'InterCity', routeName: '9026', direction: 'inbound', nodeIds: [icEnd, ic] },
    { patternId: 'tpe:1:0', scope: 'Taipei', routeName: '1', direction: 'outbound', nodeIds: [tpe, tpeEnd] },
  ];
  const mapped = mapBusEtaToPatterns({
    records: [
      { scope: 'InterCity', routeName: '9026', direction: 'outbound', stopUid: 'S100', estimateMin: 4 },
      { scope: 'InterCity', routeName: '9026', direction: 'outbound', stopUid: 'S100', estimateMin: 19 },
      { scope: 'InterCity', routeName: '9026', stopUid: 'S100', estimateMin: 1 },
      { scope: 'Taipei', routeName: '1', direction: 'outbound', stopUid: 'S100', estimateMin: 9 },
    ],
    patterns: refs,
    stopUidToNode,
    nowMin: 480,
  });
  eq(mapped.realtimeDepartures[`ic:9026:0:${ic}`], 484, 'outbound 9026 gets the earliest ETA');
  eq(mapped.realtimeDepartures[`ic:9026:1:${ic}`], undefined, 'inbound 9026 gets no ETA');
  eq(mapped.realtimeDepartures[`tpe:1:0:${tpe}`], 489, 'city route gets its own ETA');
  eq(Object.keys(mapped.realtimeDepartures).length, 2, 'a record without a direction is not used');

  const patterns = [
    pattern({ id: 'ic:9026:0', mode: 'intercity_bus', routeName: '9026', direction: 'outbound',
      estimatedHeadwayMin: 30, speedKmh: 45, stops: seq(ic, icEnd) }),
    pattern({ id: 'ic:9026:1', mode: 'intercity_bus', routeName: '9026', direction: 'inbound',
      estimatedHeadwayMin: 30, speedKmh: 45, stops: seq(icEnd, ic) }),
  ];
  const ride = rides(planItineraries({
    stops: nodes,
    patterns,
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.13, lon: 121.74 },
    departMin: 480,
    nowMin: 480,
    realtimeDepartures: mapped.realtimeDepartures,
  }).itineraries[0])[0];
  eq(ride.routeName, '9026', 'rides 9026');
  eq(ride.mode, 'intercity_bus', 'intercity mode');
  eq(ride.time_source, 'realtime', 'first boarding of 9026 is realtime');
  eq(ride.wait_min, 4, 'wait is the realtime ETA');
});

Deno.test('bus ETA: last bus passed blocks the first boarding and gives no_service', () => {
  const stops = [
    { stopUid: 'A', stopId: '1', stationId: 'SA', name: '起點', lat: 25.0, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'B', stopId: '2', stationId: 'SB', name: '終點', lat: 25.03, lon: 121.5, scope: 'Taipei' },
  ];
  const { nodes, stopUidToNode } = aggregateBusStops(stops);
  const a = stopUidToNode.get('Taipei:A')!;
  const b = stopUidToNode.get('Taipei:B')!;
  const mapped = mapBusEtaToPatterns({
    records: [{ scope: 'Taipei', routeName: '5', direction: 'outbound', stopUid: 'A', blockedStatus: 'last_bus_passed' }],
    patterns: [{ patternId: 'bus:5', scope: 'Taipei', routeName: '5', direction: 'outbound', nodeIds: [a, b] }],
    stopUidToNode,
    nowMin: 1380,
  });
  eq(mapped.blockedPatterns.length, 1, 'pattern is reported');
  eq(mapped.blockedPatterns[0].status, 'last_bus_passed', 'status');
  assert(mapped.blockedBoardings[`bus:5:${a}`], 'first boarding is blocked');
  const result = planItineraries({
    stops: nodes,
    patterns: [pattern({ id: 'bus:5', routeName: '5', direction: 'outbound', stops: seq(a, b) })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.03, lon: 121.5 },
    departMin: 1380,
    nowMin: 1380,
    blockedBoardings: mapped.blockedBoardings,
  });
  eq(result.itineraries.length, 0, 'no itinerary');
  eq(result.reason, 'no_service', 'reason is no_service');
});

Deno.test('realtime ETA: absolute arrivals, 1-minute grace, and the 30-minute window', () => {
  const base = {
    stops: [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)],
    patterns: [pattern({ id: 'bus:eta', stops: seq('A', 'B') })],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5 },
    departMin: 480,
    maxTransfers: 0,
  };
  const ride = (realtimeArrival: number, nowMin = 480) =>
    rides(planItineraries({
      ...base,
      realtimeDepartures: { 'bus:eta:A': realtimeArrival },
      nowMin,
    }).itineraries[0])[0];

  const caught = ride(485);
  eq(caught.wait_min, 5, 'wait until the realtime arrival');
  eq(caught.time_source, 'realtime', 'realtime source');
  eq(caught.grace, undefined, 'no grace note for a bus that has not come');

  const grace = ride(479.5);
  eq(grace.time_source, 'realtime', 'a bus that left 30 seconds ago is inside the grace');
  eq(grace.grace, true, 'the grace is noted on the leg');
  eq(grace.wait_min, 0, 'no wait');

  const missed = ride(478.5);
  eq(missed.time_source, 'estimated', 'a bus that left 90 seconds ago is not realtime');
  eq(missed.grace, undefined, 'no grace note');
  eq(missed.wait_min, 5, 'falls back to the estimated headway');
  eq(missed.estimated_headway_min, 10, 'estimated headway is reported');

  eq(ride(485, 600).time_source, 'estimated', 'realtime is gated to 30 minutes');
});

Deno.test('realtime ETA: an arrival applies to a boarding by time, not by ride number', () => {
  const plan = (secondBusArrival: number) =>
    planItineraries({
      stops: [stop('A', 25.0, 121.5), stop('B', 25.005, 121.5), stop('C', 25.01, 121.5)],
      patterns: [
        pattern({ id: 'bus:first', routeName: 'first', stops: seq('A', 'B') }),
        pattern({ id: 'bus:second', routeName: 'second', stops: seq('B', 'C') }),
      ],
      origin: { lat: 25.0, lon: 121.5 },
      destination: { lat: 25.01, lon: 121.5 },
      departMin: 480,
      maxTransfers: 1,
      maxWalkM: 0,
      realtimeDepartures: { 'bus:first:A': 480, 'bus:second:B': secondBusArrival },
      nowMin: 480,
    });
  // The passenger gets to B at about 08:02.
  const waits = rides(plan(490).itineraries[0]);
  eq(waits[0].time_source, 'realtime', 'first boarding uses realtime');
  eq(waits[1].time_source, 'realtime', 'the passenger is at B before the 08:10 bus');
  eq(waits[1].depart, '08:10', 'the second ride leaves with that bus');
  const gone = rides(plan(475).itineraries[0]);
  eq(gone[1].time_source, 'estimated', 'a bus that left B at 07:55 is not used');
  eq(gone[1].wait_min, 5, 'the second boarding then uses the estimated headway');
});

Deno.test('realtime ETA: one ride away and back does not go around a blocked or late bus', () => {
  // X goes A→Z. "out" and "back" make the loop A→B→A possible.
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.004, 121.5), stop('Z', 25.05, 121.5)];
  const patterns = [
    pattern({ id: 'X', routeName: 'X', stops: seq('A', 'Z') }),
    pattern({ id: 'out', routeName: 'out', stops: seq('A', 'B') }),
    pattern({ id: 'back', routeName: 'back', stops: seq('B', 'A') }),
  ];
  const base = {
    stops,
    patterns,
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.05, lon: 121.5 },
    departMin: 1380,
    nowMin: 1380,
    maxTransfers: 2,
    maxWalkM: 0,
  };

  const blocked = planItineraries({ ...base, blockedBoardings: { 'X:A': true } });
  eq(blocked.itineraries.length, 0, 'the last bus has passed: no ride on X after a loop');
  eq(blocked.reason, 'no_service', 'reason is no_service');

  const late = planItineraries({ ...base, realtimeDepartures: { 'X:A': 1420 } });
  const best = late.itineraries[0];
  eq(rides(best).map((leg) => leg.routeName).join('>'), 'X', 'the best itinerary boards X directly');
  eq(rides(best)[0].time_source, 'realtime', 'with the realtime wait');
  eq(rides(best)[0].wait_min, 40, 'of 40 minutes');
  for (const itinerary of late.itineraries) {
    const x = rides(itinerary).find((leg) => leg.routeName === 'X');
    if (x) eq(x.depart, '23:40', 'each itinerary that rides X leaves with the 23:40 bus');
  }
});

// ---------------------------------------------------------------------------
// Item 6: THSR connection
// ---------------------------------------------------------------------------

const THSR_FROM = { stopId: 'thsr:1000', name: '台北', lat: 25.0478, lon: 121.517 };
const THSR_TO = { stopId: 'thsr:1040', name: '台中', lat: 24.112, lon: 120.616 };

function feederItinerary(
  totalMin: number,
  rideCount: number,
  range: [number, number | null] = [totalMin, totalMin]
): PlanItinerary {
  const legs: PlanItinerary['legs'] = [];
  for (let i = 0; i < rideCount; i++) {
    legs.push({
      type: 'ride',
      mode: 'bus',
      routeName: `bus${i}`,
      from: THSR_FROM,
      to: THSR_FROM,
      depart: formatHHMM(480),
      arrive: formatHHMM(480 + totalMin),
      wait_min: 0,
      ride_min: totalMin,
      time_source: 'estimated',
    });
  }
  if (rideCount === 0) {
    legs.push({
      type: 'walk',
      from: THSR_FROM,
      to: THSR_FROM,
      depart: formatHHMM(480),
      arrive: formatHHMM(480 + totalMin),
      walk_m: 300,
      time_source: 'estimated',
    });
  }
  return {
    legs,
    total_min: totalMin,
    total_min_range: range,
    arrival_time_range: [formatHHMM(480 + range[0]), range[1] === null ? null : formatHHMM(480 + range[1])],
    uncertainty_basis: '區間依據：測試用。',
    transfers: Math.max(0, rideCount - 1),
    rank_reason: '',
  };
}

Deno.test('THSR: a feeder must arrive at least 10 minutes before the train', () => {
  const combine = (feederMin: number, depMin: number, arrMin = depMin + 60, maxTransfers = 2) =>
    combineFeederWithThsr({
      feeder: feederItinerary(feederMin, 1),
      departMin: 480,
      maxTransfers,
      from: THSR_FROM,
      to: THSR_TO,
      train: { trainNo: '0621', depMin, arrMin },
    });
  // The feeder arrives at 08:55.
  eq(combine(55, 540), null, 'train at 09:00 leaves 5 minutes after the feeder arrives');
  eq(combine(55, 530), null, 'train at 08:50 leaves before the feeder arrives');
  eq(combine(55, 544), null, '9 minutes is not enough');
  eq(combine(55, 545, 540), null, 'a train that arrives before it departs is rejected');
  const ok = combine(55, 545);
  assert(ok, 'train at 09:05 gives the 10-minute minimum');
  const thsr = ok.legs[ok.legs.length - 1];
  eq(thsr.wait_min, 10, 'wait is 10 minutes');
  eq(thsr.depart, '09:05', 'THSR departure');
  eq(ok.total_min, 125, 'total is THSR arrival minus trip departure');
  eq(ok.transfers, 1, 'the THSR ride is one transfer after a feeder ride');
  assertSound(ok, 1000, 'THSR combo');
});

Deno.test('THSR: max_transfers counts the THSR ride', () => {
  const combine = (rideCount: number, maxTransfers: number) =>
    combineFeederWithThsr({
      feeder: feederItinerary(20, rideCount),
      departMin: 480,
      maxTransfers,
      from: THSR_FROM,
      to: THSR_TO,
      train: { trainNo: '0621', depMin: 540, arrMin: 600 },
    });
  eq(combine(1, 0), null, 'max_transfers=0 rejects a feeder ride + THSR');
  const walkOnly = combine(0, 0);
  assert(walkOnly, 'max_transfers=0 accepts a walk to the station + THSR');
  eq(walkOnly.transfers, 0, 'walk + THSR is zero transfers');
  eq(combine(2, 1), null, 'two feeder rides + THSR is two transfers');
  eq(combine(2, 2)!.transfers, 2, 'two feeder rides + THSR fits max_transfers=2');
  eq(combine(3, 2), null, 'three feeder rides + THSR is three transfers');
});

Deno.test('THSR: train choice needs a wait of 10 to 90 minutes, else no train', () => {
  const trains = [{ _depMin: 530 }, { _depMin: 544 }, { _depMin: 560 }, { _depMin: 600 }];
  eq(pickThsrTrain(535, trains)?._depMin, 560, 'earliest train at least 10 minutes later');
  eq(pickThsrTrain(590, trains)?._depMin, 600, 'exactly 10 minutes');
  eq(pickThsrTrain(591, trains), undefined, 'no train after the last one');
  eq(pickThsrTrain(400, [{ _depMin: 491 }]), undefined, 'a 91-minute wait is not usable');
  eq(pickThsrTrain(400, [{ _depMin: 490 }])?._depMin, 490, 'a 90-minute wait is usable');
  eq(
    combineFeederWithThsr({
      feeder: feederItinerary(0, 0),
      departMin: 400,
      maxTransfers: 2,
      from: THSR_FROM,
      to: THSR_TO,
      train: { trainNo: '1', depMin: 491, arrMin: 550 },
      maxWaitMin: 90,
    }),
    null,
    'the combination has the same 90-minute limit'
  );
});

Deno.test('maxRides: a feeder search keeps one ride for the THSR train', () => {
  // The fastest route uses two rides. A slower direct bus uses one.
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5), stop('D', 25.03, 121.5)];
  const patterns = [
    pattern({ id: 'direct', speedKmh: 10, estimatedHeadwayMin: 0,
      departures: [{ stopId: 'A', departMin: 480 }], stops: seq('A', 'D') }),
    pattern({ id: 'fast:1', speedKmh: 30, estimatedHeadwayMin: 0,
      departures: [{ stopId: 'A', departMin: 480 }], stops: seq('A', 'B') }),
    pattern({ id: 'fast:2', speedKmh: 30, stops: seq('B', 'D') }),
  ];
  const base = {
    stops,
    patterns,
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.03, lon: 121.5 },
    departMin: 480,
    maxTransfers: 2,
    maxWalkM: 0,
  };
  eq(planItineraries({ ...base, prefer: 'fastest' }).itineraries[0].transfers, 1,
    'without a ride limit the two-ride route is first');
  const oneRide = planItineraries({ ...base, maxRides: 1 });
  eq(rides(oneRide.itineraries[0]).length, 1, 'maxRides=1 finds the one-ride route');
  eq(rides(oneRide.itineraries[0])[0].routeName, 'direct', 'the direct bus');
  assert(oneRide.itineraries.every((it) => rides(it).length <= 1), 'no result has two rides');
  const walkOnly = planItineraries({ ...base, maxRides: 0 });
  eq(walkOnly.itineraries.length, 0, 'maxRides=0 has no ride result');
  eq(
    planItineraries({ ...base, prefer: 'fewest_transfers' }).itineraries[0].transfers,
    0,
    'fewest_transfers picks the direct route first'
  );
});

Deno.test('maxTransfers limits the number of ride legs', () => {
  const stops = [stop('S1', 25.0, 121.5), stop('S2', 25.02, 121.5), stop('S3', 25.04, 121.5),
    stop('S4', 25.06, 121.5)];
  const base = {
    stops,
    patterns: [
      pattern({ id: 'p1', stops: seq('S1', 'S2') }),
      pattern({ id: 'p2', stops: seq('S2', 'S3') }),
      pattern({ id: 'p3', stops: seq('S3', 'S4') }),
    ],
    origin: ORIGIN,
    destination: { lat: 25.06, lon: 121.5, name: 'dest' },
    departMin: 480,
  };
  const tooFew = planItineraries({ ...base, maxTransfers: 1 });
  eq(tooFew.itineraries.length, 0, 'no itinerary with one transfer');
  eq(tooFew.reason, 'no_route', 'reason is no_route');
  const enough = planItineraries({ ...base, maxTransfers: 2 });
  eq(enough.itineraries[0].transfers, 2, 'two transfers');
  eq(rides(enough.itineraries[0]).length, 3, 'three rides');
});

Deno.test('booked THSR: buffer classes and stop order', () => {
  eq(assessBookedThsr(500, 525).risk_level, 'ok', '25-minute buffer');
  eq(assessBookedThsr(500, 515).risk_level, 'tight', '15-minute buffer');
  eq(assessBookedThsr(500, 505).risk_level, 'at_risk', '5-minute buffer');
  const missed = assessBookedThsr(600, 590);
  eq(missed.buffer_min, -10, 'negative buffer');
  eq(missed.risk_level, 'at_risk', 'negative buffer is at_risk');
  assert(missed.suggested_action.includes('改搭其他班次'), 'suggests another train');

  eq(assessBookedTrainStopOrder(['1', '2', '3'], '1', '3'), 'ok', 'forward order');
  eq(assessBookedTrainStopOrder(['1', '2', '3'], '3', '1'), 'reverse', 'reverse order');
  eq(assessBookedTrainStopOrder(['1', '2'], '2', '9'), 'missing', 'missing station');
});

Deno.test('booked THSR: the risk class comes from the conservative end of the buffer range', () => {
  const point = assessBookedThsr(500, 525);
  eq(point.buffer_min_range.join(','), '25,25', 'without an interval the two ends are the point buffer');

  // Point buffer 25 (ok). The feeder can arrive between 495 and 518.
  const late = assessBookedThsr(500, 525, { earliest: 495, latest: 518 });
  eq(late.buffer_min, 25, 'the point buffer stays');
  eq(late.buffer_min_range.join(','), '7,30', '[conservative, optimistic]');
  eq(late.risk_level, 'at_risk', 'a conservative buffer of 7 minutes is at_risk');
  assert(late.suggested_action.includes('不確定'), 'the action says that the arrival is not certain');
  assert(late.suggested_action.includes('25') && late.suggested_action.includes('7'),
    'the action gives the point buffer and the conservative buffer');

  const tight = assessBookedThsr(500, 525, { earliest: 495, latest: 512 });
  eq(tight.risk_level, 'tight', 'a conservative buffer of 13 minutes is tight');
  assert(tight.suggested_action.includes('不確定'), 'tight from the range also says why');

  const unbounded = assessBookedThsr(500, 525, { earliest: 495, latest: null });
  eq(unbounded.buffer_min_range[0], null, 'no conservative buffer without an upper bound');
  eq(unbounded.buffer_min_range[1], 30, 'the optimistic buffer stays');
  eq(unbounded.risk_level, 'at_risk', 'no upper bound is at_risk');
  assert(unbounded.suggested_action.includes('無上界'), 'the action says that there is no bound');

  const same = assessBookedThsr(500, 525, { earliest: 498, latest: 503 });
  eq(same.risk_level, 'ok', 'a conservative buffer of 22 minutes stays ok');
  eq(same.suggested_action, point.suggested_action, 'no extra text when the class does not change');

  const lateFeeder = assessBookedThsr(500, 525, { earliest: 495, latest: 530 });
  eq(lateFeeder.buffer_min_range[0], -5, 'the conservative buffer can be negative');
  eq(lateFeeder.risk_level, 'at_risk', 'a negative conservative buffer is at_risk');
});

// ---------------------------------------------------------------------------
// Item 7: two-hop filter
// ---------------------------------------------------------------------------

Deno.test('two-hop filter: bus→metro→bus survives when each transfer is between different nodes', () => {
  // Each bus stop is about 200 m from its metro station and has its own ID.
  const east200 = 121.5 + 200 / 100800;
  const stops = [
    stop('a1', north(100), 121.5),
    stop('a2', north(3000), 121.5),
    stop('M1', north(3000), east200, 'metro'),
    stop('M2', north(8000), east200, 'metro'),
    stop('b1', north(8000), 121.5),
    stop('b2', north(11000), 121.5),
    stop('n1', north(3000), 121.7),
    stop('n2', north(8000), 121.7),
  ];
  const patterns = [
    pattern({ id: 'busA', routeName: 'A', stops: seq('a1', 'a2') }),
    pattern({ id: 'metro', mode: 'metro', routeName: 'M', estimatedHeadwayMin: 4, speedKmh: 35,
      stops: seq('M1', 'M2') }),
    pattern({ id: 'busB', routeName: 'B', stops: seq('b1', 'b2') }),
    pattern({ id: 'noise', routeName: 'N', stops: seq('n1', 'n2') }),
  ];
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(11100), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: [{ lat: north(3000), lon: east200 }, { lat: north(8000), lon: east200 }],
    seedRadiusM: 742,
    destinationRadiusM: 742,
    transferRadiusM: 400,
  });
  const ids = filtered.patterns.map((p) => p.id).sort().join(',');
  eq(ids, 'busA,busB,metro', 'the metro pattern is kept and the far pattern is dropped');

  const result = planItineraries({
    stops: filtered.stops,
    patterns: filtered.patterns,
    origin,
    destination,
    departMin: 480,
    maxTransfers: 2,
    maxWalkM: 1000,
  });
  const best = result.itineraries[0];
  assert(best, 'bus→metro→bus itinerary exists');
  eq(rides(best).map((leg) => leg.mode).join('>'), 'bus>metro>bus', 'ride modes');
  assertSound(best, 1000, 'bus→metro→bus');
});

Deno.test('two-hop filter: the pattern cap keeps the metro and both sides of a transfer', () => {
  // bus→metro→bus, plus 260 buses that only run near the origin.
  const east200 = 121.5 + 200 / 100800;
  const stops = [
    stop('a1', north(100), 121.5),
    stop('a2', north(3000), 121.5),
    stop('M1', north(3000), east200, 'metro'),
    stop('M2', north(8000), east200, 'metro'),
    stop('b1', north(8000), 121.5),
    stop('b2', north(11000), 121.5),
  ];
  const patterns = [
    pattern({ id: 'busA', routeName: 'A', stops: seq('a1', 'a2') }),
    pattern({ id: 'metro', mode: 'metro', routeName: 'M', estimatedHeadwayMin: 4, speedKmh: 35,
      stops: seq('M1', 'M2') }),
    pattern({ id: 'busB', routeName: 'B', stops: seq('b1', 'b2') }),
  ];
  for (let i = 0; i < 260; i++) {
    // Each noise bus starts nearer the origin than busA and goes west.
    stops.push(stop(`n${i}a`, north(20 + (i % 7)), 121.5), stop(`n${i}b`, north(200 + i), 121.48));
    patterns.push(pattern({ id: `noise${i}`, routeName: `N${i}`, stops: seq(`n${i}a`, `n${i}b`) }));
  }
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(11100), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: [{ lat: north(3000), lon: east200 }, { lat: north(8000), lon: east200 }],
    seedRadiusM: 742,
    destinationRadiusM: 742,
    transferRadiusM: 400,
  });
  eq(filtered.patterns.length, 250, 'the result is cut to 250 patterns');
  assert(filtered.truncated && filtered.warnings.length > 0, 'the cut is reported');
  const kept = new Set(filtered.patterns.map((p) => p.id));
  assert(kept.has('metro'), 'the metro pattern survives the cut');
  assert(kept.has('busA'), 'the origin-side bus that reaches the metro survives the cut');
  assert(kept.has('busB'), 'the destination-side bus survives the cut');

  const best = planItineraries({
    stops: filtered.stops,
    patterns: filtered.patterns,
    origin,
    destination,
    departMin: 480,
  }).itineraries[0];
  assert(best, 'bus→metro→bus is found after the cut');
  eq(rides(best).map((leg) => leg.mode).join('>'), 'bus>metro>bus', 'ride modes');
});

Deno.test('two-hop filter: the node cap does not break a line in the middle', () => {
  // A metro line of 10 stations, 1 km apart. The middle stations are far from
  // the origin and the destination. Many bus stops are near both ends.
  const stops: PlanStop[] = [];
  const s2sMinutes: Record<string, number> = {};
  const metroIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    metroIds.push(`M${i}`);
    stops.push(stop(`M${i}`, north(i * 1000), 121.5, 'metro'));
    if (i > 0) s2sMinutes[`metro:line:M${i - 1}:M${i}`] = 2;
  }
  const busIds: string[] = [];
  for (let i = 0; i < 12; i++) busIds.push(`D${i}`);
  busIds.forEach((id, i) => stops.push(stop(id, north(i * 800), 121.501)));
  const patterns = [
    pattern({ id: 'metro:line', mode: 'metro', routeName: 'M', estimatedHeadwayMin: 4, stops: seq(...metroIds) }),
    pattern({ id: 'bus:direct', routeName: 'direct', stops: seq(...busIds) }),
  ];
  for (let i = 0; i < 40; i++) {
    const end = i % 2 === 0 ? 0 : 9000;
    stops.push(stop(`e${i}a`, north(end + 50 + i), 121.5004), stop(`e${i}b`, north(end + 150 + i), 121.5008));
    patterns.push(pattern({ id: `local${i}`, routeName: `L${i}`, stops: seq(`e${i}a`, `e${i}b`) }));
  }
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(9000), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: metroIds.map((_, i) => ({ lat: north(i * 1000), lon: 121.5 })),
    seedRadiusM: 742,
    destinationRadiusM: 742,
    maxNodes: 96,
  });
  assert(filtered.stops.length <= 96, `node cap: ${filtered.stops.length}`);
  assert(filtered.warnings.some((w) => w.includes('96')), 'the node cut is reported');
  const metro = filtered.patterns.find((p) => p.id === 'metro:line')!;
  eq(metro.stops.length, 10, 'each metro station is kept');
  const direct = filtered.patterns.filter((p) => p.routeName === 'direct');
  eq(direct.length, 1, 'the bus line is still one pattern');
  eq(direct[0].id, 'bus:direct', 'with its own ID');

  const plan = (mode: 'metro' | 'bus') =>
    planItineraries({
      stops: filtered.stops,
      patterns: filtered.patterns.filter((p) => p.mode === mode),
      origin,
      destination,
      departMin: 480,
      maxTransfers: 0,
      s2sMinutes,
    }).itineraries[0];
  eq(rides(plan('metro'))[0].ride_min, 18, 'one metro ride end to end on S2S time');
  eq(rides(plan('bus'))[0].routeName, 'direct', 'one bus ride end to end');
});

Deno.test('two-hop filter: patterns that run the wrong way are not counted as direct', () => {
  // bus→metro→bus, plus 260 buses that stop near the destination first and
  // near the origin after it. They cannot carry the passenger in one ride.
  const east200 = 121.5 + 200 / 100800;
  const stops = [
    stop('a1', north(100), 121.5),
    stop('a2', north(3000), 121.5),
    stop('M1', north(3000), east200, 'metro'),
    stop('M2', north(8000), east200, 'metro'),
    stop('b1', north(8000), 121.5),
    stop('b2', north(11000), 121.5),
  ];
  const patterns = [
    pattern({ id: 'busA', routeName: 'A', stops: seq('a1', 'a2') }),
    pattern({ id: 'metro', mode: 'metro', routeName: 'M', estimatedHeadwayMin: 4, speedKmh: 35, stops: seq('M1', 'M2') }),
    pattern({ id: 'busB', routeName: 'B', stops: seq('b1', 'b2') }),
  ];
  for (let i = 0; i < 260; i++) {
    stops.push(stop(`r${i}d`, north(11100 + (i % 9)), 121.499), stop(`r${i}o`, north(30 + (i % 9)), 121.499));
    patterns.push(pattern({ id: `reverse${i}`, routeName: `V${i}`, stops: seq(`r${i}d`, `r${i}o`) }));
  }
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(11100), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: [{ lat: north(3000), lon: east200 }, { lat: north(8000), lon: east200 }],
    seedRadiusM: 742,
    destinationRadiusM: 742,
  });
  eq(filtered.patterns.length, 250, 'the result is cut to 250 patterns');
  const kept = new Set(filtered.patterns.map((p) => p.id));
  assert(kept.has('metro') && kept.has('busA') && kept.has('busB'), 'the transfer chain survives the cut');
  const best = planItineraries({ stops: filtered.stops, patterns: filtered.patterns, origin, destination, departMin: 480 })
    .itineraries[0];
  assert(best, 'bus→metro→bus is found');
  eq(rides(best).map((leg) => leg.mode).join('>'), 'bus>metro>bus', 'ride modes');
});

Deno.test('two-hop filter: direct routes are kept when many routes run the wrong way', () => {
  // 300 buses go destination→origin, with stops nearer than the 3 direct buses.
  const stops: PlanStop[] = [];
  const patterns: PlanPattern[] = [];
  for (let i = 0; i < 3; i++) {
    stops.push(stop(`d${i}o`, north(300 + i * 5), 121.5), stop(`d${i}d`, north(8700 - i * 5), 121.5));
    patterns.push(pattern({ id: `direct${i}`, routeName: `D${i}`, stops: seq(`d${i}o`, `d${i}d`) }));
  }
  for (let i = 0; i < 300; i++) {
    stops.push(stop(`r${i}d`, north(9000 - 20 - (i % 9)), 121.5003), stop(`r${i}o`, north(20 + (i % 9)), 121.5003));
    patterns.push(pattern({ id: `reverse${i}`, routeName: `V${i}`, stops: seq(`r${i}d`, `r${i}o`) }));
  }
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(9000), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    seedRadiusM: 742,
    destinationRadiusM: 742,
  });
  eq(filtered.patterns.length, 250, 'the result is cut to 250 patterns');
  const kept = filtered.patterns.map((p) => p.id).filter((id) => id.startsWith('direct')).sort();
  eq(kept.join(','), 'direct0,direct1,direct2', 'each direct route survives the cut');
  const best = planItineraries({ stops: filtered.stops, patterns: filtered.patterns, origin, destination, departMin: 480 })
    .itineraries[0];
  assert(best, 'a direct ride is found');
  eq(best.transfers, 0, 'with no transfer');
});

Deno.test('two-hop filter: a middle bus that joins both sides survives the cut', () => {
  // bus→bus→bus. The middle bus and 300 other buses all pass the transfer stop.
  const stops = [
    stop('a1', north(100), 121.5),
    stop('a2', north(3000), 121.5),
    stop('m1', north(3100), 121.5),
    stop('m2', north(8000), 121.5),
    stop('b1', north(8100), 121.5),
    stop('b2', north(11000), 121.5),
  ];
  const patterns = [
    pattern({ id: 'busA', routeName: 'A', stops: seq('a1', 'a2') }),
    pattern({ id: 'middle', routeName: 'M', stops: seq('m1', 'm2') }),
    pattern({ id: 'busB', routeName: 'B', stops: seq('b1', 'b2') }),
  ];
  for (let k = 0; k < 6; k++) stops.push(stop(`hub${k}`, north(3040 + k * 8), 121.5005));
  for (let i = 0; i < 300; i++) {
    stops.push(stop(`x${i}b`, north(3050 + i * 20), 121.42));
    patterns.push(pattern({ id: `side${i}`, routeName: `X${i}`, stops: seq(`hub${i % 6}`, `x${i}b`) }));
  }
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(11100), lon: 121.5 };
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: [{ lat: north(3000), lon: 121.5 }],
    seedRadiusM: 742,
    destinationRadiusM: 742,
  });
  eq(filtered.patterns.length, 250, 'the result is cut to 250 patterns');
  assert(filtered.patterns.some((p) => p.id === 'middle'), 'the middle bus survives the cut');
  const best = planItineraries({ stops: filtered.stops, patterns: filtered.patterns, origin, destination, departMin: 480 })
    .itineraries[0];
  assert(best, 'bus→bus→bus is found');
  eq(rides(best).map((leg) => leg.routeName).join('>'), 'A>M>B', 'the three rides');
});

Deno.test('two-hop filter: a removed stop keeps its path length in the ride time', () => {
  // An L-shaped route: 3 km east, then 3 km north. The corner stop is removed.
  const stops = [stop('s0', 25.0, 121.5), stop('corner', 25.0, 121.5 + 3000 / 100800), stop('s2', north(3000), 121.5 + 3000 / 100800)];
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: north(3000), lon: 121.5 + 3000 / 100800 };
  const filtered = filterPatternsTwoHop({
    patterns: [pattern({ id: 'L', speedKmh: 20, stops: seq('s0', 'corner', 's2') })],
    stops,
    origin,
    destination,
    seedRadiusM: 742,
    destinationRadiusM: 742,
    maxNodes: 2,
  });
  eq(filtered.patterns[0].stops.map((s) => s.stopId).join(','), 's0,s2', 'the corner stop is removed');
  const path = filtered.patterns[0].stops[1].pathFromPrevM!;
  assert(path > 5900 && path < 6100, `the path length is kept: ${path}`);
  const ride = rides(planItineraries({ stops: filtered.stops, patterns: filtered.patterns, origin, destination, departMin: 480 })
    .itineraries[0])[0];
  eq(ride.ride_min, 18, '6 km at 20 km/h, not the 4.2 km straight line');
});

Deno.test('two-hop filter: a pattern that only passes a rail station is not collected', () => {
  const stops = [stop('A', 25.001, 121.5), stop('X', 25.02, 121.5), stop('Y', 25.025, 121.5),
    stop('Z', 25.04, 121.5)];
  const result = filterPatternsTwoHop({
    patterns: [
      pattern({ id: 'p1', stops: seq('A', 'X') }),
      pattern({ id: 'p2', stops: seq('X', 'Y') }),
      pattern({ id: 'p3', stops: seq('Z', 'Y') }),
    ],
    stops,
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.1, lon: 121.5 },
    railStations: [{ lat: 25.02, lon: 121.5 }],
    seedRadiusM: 1500,
    transferRadiusM: 400,
    destinationRadiusM: 1500,
  });
  const ids = new Set(result.patterns.map((p) => p.id));
  assert(ids.has('p1'), 'layer 1 pattern kept');
  assert(ids.has('p2'), 'layer 2 pattern through the rail transfer stop kept');
  assert(!ids.has('p3'), 'unrelated pattern is not collected');
});

// ---------------------------------------------------------------------------
// Item 8: scale limits and the shared graph
// ---------------------------------------------------------------------------

Deno.test('scale: 60,000 stops and 2,000 patterns stay inside 250 patterns, 4000 nodes, 12 neighbours', () => {
  eq(DEFAULT_MAX_PATTERNS, 250, 'pattern cap');
  eq(DEFAULT_MAX_NODES, 4000, 'node cap');
  eq(MAX_WALK_NEIGHBORS, 12, 'walking-neighbour cap');

  const stops: PlanStop[] = [];
  for (let i = 0; i < 60000; i++) {
    stops.push(stop(`S${i}`, 25.0 + Math.floor(i / 250) * 0.0005, 121.5 + (i % 250) * 0.0005));
  }
  // 2.2 km: too far to walk, so the plan needs a ride.
  stops[1] = stop('S1', 25.02, 121.5);
  const origin = { lat: 25.0, lon: 121.5 };
  const destination = { lat: 25.02, lon: 121.5 };

  const patterns: PlanPattern[] = [pattern({ id: 'direct', stops: seq('S0', 'S1') })];
  for (let p = 1; p < 2000; p++) {
    const refs = [p % 2 === 0 ? 'S0' : 'S1'];
    for (let j = 1; j < 30; j++) refs.push(`S${(p * 997 + j * 1777) % 60000}`);
    patterns.push(pattern({ id: `p${p}`, routeName: `R${p}`, stops: seq(...refs) }));
  }

  const started = performance.now();
  const filtered = filterPatternsTwoHop({
    patterns,
    stops,
    origin,
    destination,
    railStations: [origin, destination],
  });
  assert(filtered.patterns.length <= 250, `pattern cap: ${filtered.patterns.length}`);
  assert(filtered.stops.length <= 4000, `node cap: ${filtered.stops.length}`);
  assert(filtered.truncated, 'truncation is reported');
  assert(filtered.warnings.some((w) => w.includes('250')), 'pattern truncation warning');
  assert(filtered.warnings.some((w) => w.includes('4000')), 'node truncation warning');

  const graph = buildPlanGraph({ stops: filtered.stops, patterns: filtered.patterns, origin });
  assert(graph.nodeMap.size <= 4001, `graph nodes: ${graph.nodeMap.size}`);
  let mostNeighbours = 0;
  for (const [id, edges] of graph.walkAdj) {
    if (id !== '__origin__') mostNeighbours = Math.max(mostNeighbours, edges.length);
  }
  assert(mostNeighbours <= 12, `walking neighbours per stop: ${mostNeighbours}`);

  const planned = planItineraries({
    stops: [],
    patterns: [],
    origin,
    destination,
    departMin: 480,
    preparedGraph: graph,
  });
  assert(planned.itineraries.length >= 1, 'planning still returns an itinerary');
  assert(rides(planned.itineraries[0]).length >= 1, 'the itinerary has a ride');
  eq(planned.search_truncated, undefined, 'the search stays inside its budget');
  console.log(
    `  scale: ${filtered.patterns.length} patterns, ${graph.nodeMap.size} nodes, ` +
      `max ${mostNeighbours} neighbours, ${Math.round(performance.now() - started)} ms`
  );
});

Deno.test('shared graph: three searches use one graph and do not change it', () => {
  const taipei = trtcStation('R10');
  const origin = { lat: taipei.lat, lon: taipei.lon, name: taipei.name };
  const graph = buildPlanGraph({
    stops: TRTC_PLAN_STOPS,
    patterns: METRO.patterns,
    origin,
    maxWalkM: 1000,
    walkTimeOverrides: METRO_WALK_OVERRIDES,
  });
  const nodeCount = graph.nodeMap.size;
  const edgeCount = Array.from(graph.walkAdj.values()).reduce((sum, edges) => sum + edges.length, 0);

  for (const toId of ['R28', 'R22A', 'R02', 'O54', 'G01']) {
    const to = trtcStation(toId);
    const common = {
      origin,
      destination: { lat: to.lat, lon: to.lon, name: to.name },
      departMin: 480,
      s2sMinutes: METRO.s2sMinutes,
    };
    // The search gets no stops and no patterns: the result comes from the graph.
    const shared = planItineraries({ ...common, stops: [], patterns: [], preparedGraph: graph });
    const fresh = planItineraries({
      ...common,
      stops: TRTC_PLAN_STOPS,
      patterns: METRO.patterns,
      maxWalkM: 1000,
      walkTimeOverrides: METRO_WALK_OVERRIDES,
    });
    assert(shared.itineraries.length >= 1, `${toId}: shared graph finds an itinerary`);
    eq(JSON.stringify(shared), JSON.stringify(fresh), `${toId}: same result as a fresh graph`);
  }
  eq(graph.nodeMap.size, nodeCount, 'node count is unchanged');
  assert(!graph.nodeMap.has('__destination__'), 'no destination node is left in the graph');
  eq(
    Array.from(graph.walkAdj.values()).reduce((sum, edges) => sum + edges.length, 0),
    edgeCount,
    'walking edges are unchanged'
  );
});

Deno.test('walking neighbours: a stop gets its exact nearest 12, with rail stations kept', () => {
  // 400 bus stops inside about 350 m of stop P, each with its own route, and
  // a station 500 m away.
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const stops: PlanStop[] = [stop('P', 25.0, 121.5), stop('FAR', 25.3, 121.5)];
  const patterns: PlanPattern[] = [];
  for (let i = 0; i < 400; i++) {
    stops.push(stop(`B${i}`, 25.0 + (random() - 0.5) * 0.006, 121.5 + (random() - 0.5) * 0.006));
    patterns.push(pattern({ id: `route${i}`, stops: seq(`B${i}`, 'FAR') }));
  }
  stops.push(stop('STATION', north(500), 121.5, 'metro'));
  const graph = buildPlanGraph({ stops, patterns, origin: { lat: 25.2, lon: 121.5 }, maxWalkM: 1000 });
  const chosen = graph.walkAdj.get('P')!.map((edge) => edge.to);
  eq(chosen.length, 12, 'twelve neighbours');
  assert(chosen.includes('STATION'), 'the station is kept although 12 bus stops are nearer');

  const nearestBus = stops
    .filter((s) => s.id.startsWith('B'))
    .map((s) => ({ id: s.id, d: haversine(25.0, 121.5, s.lat, s.lon) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 11)
    .map((s) => s.id);
  eq(
    chosen.filter((id) => id !== 'STATION').sort().join(','),
    nearestBus.sort().join(','),
    'the other 11 are the nearest bus stops'
  );
  for (const [id, edges] of graph.walkAdj) {
    assert(id === '__origin__' || edges.length <= 12, `${id} has at most 12 walking neighbours`);
  }
});

Deno.test('walking neighbours: a nearer stop of the same route does not hide the boarding stop', () => {
  // R1 ends at T. R2 runs U→D→E: its terminal E is 80 m from T and its
  // boarding stop U is 200 m from T. The transfer is T→U.
  const east = (m: number) => 121.5 + m / 100800;
  const stops = [
    stop('O', 25.0, 121.5),
    stop('T', north(3000), 121.5),
    stop('E', north(3000), east(80)),
    stop('U', north(3000), east(-200)),
    stop('D', north(6000), east(-200)),
  ];
  const result = planItineraries({
    stops,
    patterns: [
      pattern({ id: 'R1', routeName: 'R1', stops: seq('O', 'T') }),
      pattern({ id: 'R2', routeName: 'R2', stops: seq('U', 'D', 'E') }),
    ],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: north(6000), lon: east(-200) },
    departMin: 480,
    maxWalkM: 500,
  });
  const best = result.itineraries[0];
  assert(best, 'the transfer T→U is found');
  eq(rides(best).map((leg) => `${leg.routeName}:${leg.from.stopId}>${leg.to.stopId}`).join(' '),
    'R1:O>T R2:U>D', 'R1 to T, walk to U, R2 to D');
});

Deno.test('walking neighbours: the origin and the destination reach each stop in walking range', () => {
  // 300 stops are nearer the origin than stop A. The same holds at the destination for stop Z.
  const stops: PlanStop[] = [stop('A', north(300), 121.5), stop('Z', north(8000), 121.5)];
  for (let i = 0; i < 300; i++) {
    stops.push(stop(`o${i}`, north(10 + (i % 30)), 121.5 + (i % 10) * 0.00003));
    stops.push(stop(`d${i}`, north(8300 - 10 - (i % 30)), 121.5 + (i % 10) * 0.00003));
  }
  const result = planItineraries({
    stops,
    patterns: [pattern({ id: 'bus', stops: seq('A', 'Z') })],
    origin: ORIGIN,
    destination: { lat: north(8300), lon: 121.5 },
    departMin: 480,
    maxWalkM: 1000,
  });
  const best = result.itineraries[0];
  assert(best, 'the stop 300 m away is found');
  eq(best.legs.map((leg) => leg.type).join('>'), 'walk>ride>walk', 'one walk at each end');
  eq(best.legs[0].to.stopId, 'A', 'walks from the origin to A');
  eq(best.legs[0].walk_m, 405, 'in one direct walk of 300 m x 1.35');
  eq(best.legs[2].walk_m, 405, 'and the same from Z to the destination');
  assertSound(best, 1000, 'dense endpoints');
});

// ---------------------------------------------------------------------------
// Item 9: IDs, names, families
// ---------------------------------------------------------------------------

Deno.test('bus nodes: StationID nodes carry the city, StopUID lookups carry the scope', () => {
  const { nodes, stopUidToNode } = aggregateBusStops([
    { stopUid: 'U1', stopId: '1', stationId: '1000', name: '市府', lat: 25.0, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'U2', stopId: '2', stationId: '1000', name: '市府', lat: 25.0001, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'U1', stopId: '1', stationId: '1000', name: '板橋', lat: 25.01, lon: 121.46, scope: 'NewTaipei' },
    { stopUid: 'U1', stopId: '1', stationId: '77', name: '客運站', lat: 25.02, lon: 121.52, scope: 'InterCity' },
  ]);
  eq(nodes.length, 3, 'the same StationID in two cities is two nodes');
  eq(stopUidToNode.get('Taipei:U1'), 'bus:Taipei:station:1000', 'Taipei node ID');
  eq(stopUidToNode.get('Taipei:U2'), 'bus:Taipei:station:1000', 'same station aggregates');
  eq(stopUidToNode.get('NewTaipei:U1'), 'bus:NewTaipei:station:1000', 'New Taipei node ID');
  eq(stopUidToNode.get('InterCity:U1'), 'bus:InterCity:station:77', 'InterCity node ID');
  eq(scopedStopUid('InterCity', 'U1'), 'InterCity:U1', 'scoped StopUID');
  eq(scopedStopUid('InterCity', 'InterCity:U1'), 'InterCity:U1', 'no double prefix');

  eq(resolveBusRouteStops([{ stopUid: 'U1' }], stopUidToNode, undefined, 'InterCity')[0],
    'bus:InterCity:station:77', 'InterCity route resolves to the InterCity stop');
  eq(resolveBusRouteStops([{ stopUid: 'U1' }], stopUidToNode, undefined, 'Taipei')[0],
    'bus:Taipei:station:1000', 'Taipei route resolves to the Taipei stop');
  // StopID fallback: the StopID index of a scope gives a StopUID of that scope.
  eq(resolveBusRouteStops([{ stopId: '1' }], stopUidToNode, new Map([['1', 'U1']]), 'NewTaipei')[0],
    'bus:NewTaipei:station:1000', 'StopID fallback stays inside its scope');
  eq(resolveBusRouteStops([{ stopUid: 'U1' }, { stopUid: 'U2' }], stopUidToNode, undefined, 'Taipei').length,
    1, 'consecutive duplicate nodes are removed');
});

Deno.test('bus nodes: stops without StationID share a 100 m name grid', () => {
  const byGrid = aggregateBusStops([
    { stopUid: 'A', stopId: '1', name: '同名站', lat: 25.0, lon: 121.5 },
    { stopUid: 'B', stopId: '2', name: '同名站', lat: 25.00005, lon: 121.50005 },
    { stopUid: 'C', stopId: '3', name: '同名站', lat: 25.01, lon: 121.51 },
  ]);
  eq(byGrid.nodes.length, 2, 'near stops share a node, the far stop is separate');
  eq(byGrid.stopUidToNode.get('A'), byGrid.stopUidToNode.get('B'), 'same grid cell');
  assert(byGrid.stopUidToNode.get('A') !== byGrid.stopUidToNode.get('C'), 'different grid cell');
});

Deno.test('metro line names and the coverage warning', () => {
  eq(metroLineName('R'), 'R淡水信義線', 'R');
  eq(metroLineName('O'), 'O中和新蘆線', 'O');
  eq(metroLineName('G'), 'G松山新店線', 'G');
  eq(metroLineName('BL'), 'BL板南線', 'BL');
  eq(metroLineName('BR'), 'BR文湖線', 'BR');
  eq(metroLineName('Y'), 'Y環狀線', 'Y');
  eq(metroLineName('X', '未知線'), '未知線', 'fallback');
  for (const word of ['環狀線', '機捷', '輕軌']) {
    assert(METRO_COVERAGE_WARNING.includes(word), `coverage warning names ${word}`);
  }
  const withCircular = buildMetroNetwork({
    lines: [...TRTC_LINES, { lineId: 'Y', stationIds: ['Y07', 'Y08'] }],
    s2sEdges: [...TRTC_S2S_EDGES, { from: 'Y07', to: 'Y08', minutes: 2 }],
    excludedLineIds: ['Y'],
  });
  assert(!withCircular.patterns.some((p) => p.id.includes(':Y:')), 'the Circular line has no pattern');
});

Deno.test('TRA family: route line or type + direction, never one family per train', () => {
  const mountain = { tripLine: '1', trainType: '區間', direction: '0' };
  eq(traRouteFamily(mountain), 'tra:line:山線', 'mountain line');
  eq(traRouteFamily({ ...mountain, trainType: '自強' }), traRouteFamily(mountain), 'same line, same family');
  eq(traRouteFamily({ tripLine: '2' }), 'tra:line:海線', 'coast line');
  assert(traRouteFamily({ tripLine: '1' }) !== traRouteFamily({ tripLine: '2' }), 'lines differ');
  // TripLine 0: the train uses neither line.
  eq(traRouteFamily({ tripLine: '0', trainType: '區間', direction: '1' }), 'tra:type:區間:1', 'type + direction');
  assert(
    traRouteFamily({ tripLine: '0', trainType: '區間', direction: '1' }) !==
      traRouteFamily({ tripLine: '0', trainType: '區間', direction: '0' }),
    'directions differ'
  );

  // Three trains of one family and one bus. The alternative is the bus.
  const stops = [stop('T1', 25.0, 121.5, 'tra'), stop('T2', 25.05, 121.5, 'tra'),
    stop('B1', 25.0, 121.5), stop('B2', 25.05, 121.5)];
  const train = (no: string, dep: number) => pattern({
    id: `tra:${no}`,
    mode: 'tra',
    routeName: `台鐵 ${no}`,
    estimatedHeadwayMin: 0,
    family: traRouteFamily(mountain),
    stops: [
      { stopId: 'T1', seq: 1, arriveMin: dep, departMin: dep },
      { stopId: 'T2', seq: 2, arriveMin: dep + 8, departMin: dep + 9 },
    ],
    departures: [{ stopId: 'T1', departMin: dep }],
  });
  const result = planItineraries({
    stops,
    patterns: [train('101', 485), train('103', 495), train('105', 505),
      pattern({ id: 'bus:9', routeName: '9', stops: seq('B1', 'B2') })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.05, lon: 121.5 },
    departMin: 480,
  });
  eq(rides(result.itineraries[0])[0].routeName, '台鐵 101', 'the first train is the best option');
  eq(rides(result.itineraries[0])[0].ride_min, 8, 'scheduled ride time');
  eq(rides(result.itineraries[0])[0].time_source, 'scheduled', 'scheduled source');
  eq(
    result.itineraries.filter((it) => rides(it)[0].mode === 'tra').length,
    1,
    'later trains of the same family are not alternatives'
  );
  eq(rides(result.itineraries[1])[0].routeName, '9', 'the alternative is the bus');
});

Deno.test('route family groups 966 variants for alternative diversity', () => {
  eq(routeFamily('966'), routeFamily('966A'), '966A is the same family');
  eq(routeFamily('966'), routeFamily('966副'), '966副 is the same family');
  eq(routeFamily('966'), routeFamily('966 副'), 'spacing does not matter');
  assert(routeFamily('966') !== routeFamily('967'), 'a different number is a different family');

  const stops = [stop('A', 25.0, 121.5), stop('C', 25.02, 121.5), stop('D', 25.03, 121.5)];
  const result = planItineraries({
    stops,
    patterns: [
      pattern({ id: 'bus:966', routeName: '966', stops: seq('A', 'D') }),
      pattern({ id: 'bus:966A', routeName: '966A', stops: seq('A', 'C') }),
      pattern({ id: 'bus:202', routeName: '202', speedKmh: 15, stops: seq('A', 'D') }),
    ],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.03, lon: 121.5 },
    departMin: 480,
    maxTransfers: 0,
    maxWalkM: 0,
  });
  eq(rides(result.itineraries[0])[0].routeName, '966', '966 is the primary option');
  eq(rides(result.itineraries[1])[0].routeName, '202', '966A is excluded with the 966 family');
});

// ---------------------------------------------------------------------------
// Failure reason, realtime consistency, and the search budget
// ---------------------------------------------------------------------------

Deno.test('failure reason: no_route when no route exists, even if some vehicle is not in service', () => {
  // The destination has no stop. A scheduled bus near the origin has left.
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)];
  const gone = pattern({
    id: 'bus:gone',
    estimatedHeadwayMin: 0,
    departures: [{ stopId: 'A', departMin: 400 }],
    stops: seq('A', 'B'),
  });
  const base = { stops, patterns: [gone], origin: ORIGIN, departMin: 480 };
  const unreachable = planItineraries({ ...base, destination: { lat: 25.2, lon: 121.5 } });
  eq(unreachable.itineraries.length, 0, 'no itinerary');
  eq(unreachable.reason, 'no_route', 'the destination has no route at any time');
  const outOfService = planItineraries({ ...base, destination: { lat: 25.01, lon: 121.5 } });
  eq(outOfService.reason, 'no_service', 'the route exists but its last bus has left');

  // S2S failure: 公館→蘆洲 has no metro. A departed train near 公館 does not make it no_service.
  const noMetro = buildMetroNetwork({ lines: TRTC_LINES, s2sEdges: [] });
  const gongguan = trtcStation('G07');
  const result = planMetro('G07', 'O54', 480, {
    stops: [...TRTC_PLAN_STOPS, stop('T1', gongguan.lat, gongguan.lon, 'tra'), stop('T2', 25.05, 121.6, 'tra')],
    patterns: [
      ...noMetro.patterns,
      pattern({ id: 'tra:gone', mode: 'tra', estimatedHeadwayMin: 0,
        departures: [{ stopId: 'T1', departMin: 470 }],
        stops: [{ stopId: 'T1', seq: 1, departMin: 470 }, { stopId: 'T2', seq: 2, arriveMin: 490 }] }),
    ],
    s2sMinutes: {},
  });
  eq(result.itineraries.length, 0, 'no itinerary to 蘆洲 without S2S data');
  eq(result.reason, 'no_route', 'the branch station is no_route');
});

Deno.test('realtime ETA: a long wait at one stop is not avoided by boarding at a later stop', () => {
  // XX runs A→B2→B→Z at 18 km/h. Its next bus reaches A at 08:40. That bus is
  // at B2 (300 m) at about 08:41 and at B (2.2 km) at about 08:48.
  const stops = [
    stop('A', 25.0, 121.5),
    stop('B2', north(300), 121.5),
    stop('B', north(2200), 121.5),
    stop('Z', north(9000), 121.5),
  ];
  const XX = pattern({ id: 'XX', routeName: 'XX', speedKmh: 18, stops: seq('A', 'B2', 'B', 'Z') });
  const earliestXX: Record<string, number> = { A: 520, B2: 521, B: 527 };
  const plan = (others: PlanPattern[], realtimeDepartures: Record<string, number>) =>
    planItineraries({
      stops,
      patterns: [XX, ...others],
      origin: { lat: 25.0, lon: 121.5 },
      destination: { lat: north(9000), lon: 121.5 },
      departMin: 480,
      nowMin: 480,
      maxWalkM: 1000,
      realtimeDepartures: { 'XX:A': 520, ...realtimeDepartures },
    });
  const assertNoEarlyXX = (result: ReturnType<typeof plan>, label: string) => {
    assert(result.itineraries.length >= 1, `${label}: an itinerary exists`);
    for (const itinerary of result.itineraries) {
      for (const leg of rides(itinerary).filter((l) => l.routeName === 'XX')) {
        assert(
          clock(leg.depart) >= earliestXX[leg.from.stopId],
          `${label}: XX leaves ${leg.from.stopId} at ${leg.depart}, before its first bus`
        );
        if (leg.from.stopId !== 'A') {
          eq(leg.time_source, 'estimated', `${label}: a time from an earlier stop is an estimate`);
          eq(leg.wait_from_upstream_eta, true, `${label}: the leg says where the time comes from`);
          eq(leg.estimated_headway_min, undefined, `${label}: it is not a headway estimate`);
        }
      }
    }
    assert(result.itineraries[0].total_min >= 40, `${label}: no itinerary beats the first XX bus`);
  };

  // Walk to B2, or ride YY to B. YY leaves A at once or in one minute.
  const YY = pattern({ id: 'YY', routeName: 'YY', speedKmh: 18, stops: seq('A', 'B') });
  assertNoEarlyXX(plan([YY], { 'YY:A': 481 }), 'YY in 1 minute');
  assertNoEarlyXX(plan([YY], { 'YY:A': 480 }), 'YY now');
  // K is a faster line with no stop between A and B. The passenger is at B at
  // about 08:03 and would board XX at about 08:08. An XX bus that passed A
  // before 08:00 is at B by 08:07, so 08:08 is inside the gap.
  const K = pattern({ id: 'K', routeName: 'K', speedKmh: 40, stops: seq('A', 'B') });
  assertNoEarlyXX(plan([K], { 'K:A': 480 }), 'fast line K');
  // XX also has an ETA at B2 that the passenger cannot make (08:01, 300 m away).
  assertNoEarlyXX(plan([], { 'XX:B2': 481 }), 'missed ETA at B2');
  assertNoEarlyXX(plan([], {}), 'walk to B2');
});

Deno.test('realtime ETA: a vehicle between the two stops can still be used', () => {
  // XX reaches A at 08:40. Stop F is 30 minutes of bus ride after A. A fast
  // line gets the passenger to F in about 10 minutes. An XX bus that passed A
  // before now is at F by 08:30, so a boarding before 08:30 is possible.
  const stops = [stop('A', 25.0, 121.5), stop('F', north(9000), 121.5), stop('Z', north(12000), 121.5),
    stop('M1', 25.0, 121.5, 'metro'), stop('M2', north(9000), 121.5, 'metro')];
  const result = planItineraries({
    stops,
    patterns: [
      pattern({ id: 'XX', routeName: 'XX', speedKmh: 18, stops: seq('A', 'F', 'Z') }),
      pattern({ id: 'fast', mode: 'metro', routeName: 'fast', estimatedHeadwayMin: 2, speedKmh: 60, stops: seq('M1', 'M2') }),
    ],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: north(12000), lon: 121.5 },
    departMin: 480,
    nowMin: 480,
    realtimeDepartures: { 'XX:A': 520 },
  });
  const legs = rides(result.itineraries[0]);
  eq(legs.map((l) => l.routeName).join('>'), 'fast>XX', 'fast line, then XX at F');
  assert(clock(legs[1].depart) <= 510, `XX leaves F at ${legs[1].depart}, before 08:30`);
  eq(legs[1].time_source, 'estimated', 'the wait at F is an estimate');
  eq(legs[1].estimated_headway_min, 10, 'from the estimated headway');
  eq(legs[1].wait_from_upstream_eta, undefined, 'not moved by the ETA at A');
});

Deno.test('realtime ETA: a boarding moved by an earlier-stop ETA stays inside 05:00-24:30', () => {
  // 23:50. XX reaches A at 00:50. B2 is a later stop in walking reach.
  const base = {
    stops: [stop('A', 25.0, 121.5), stop('B2', north(300), 121.5), stop('Z', 25.05, 121.5)],
    patterns: [pattern({ id: 'XX', routeName: 'XX', stops: seq('A', 'B2', 'Z') })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.05, lon: 121.5 },
    departMin: 1430,
    nowMin: 1430,
  };
  // At A the realtime bus at 00:50 is real data, so it is usable.
  const withEtaAtA = planItineraries({ ...base, realtimeDepartures: { 'XX:A': 1490 } });
  assert(withEtaAtA.itineraries.length >= 1, 'the realtime bus at A gives an itinerary');
  for (const itinerary of withEtaAtA.itineraries) {
    for (const leg of rides(itinerary)) {
      eq(leg.from.stopId, 'A', 'the only boarding is the realtime one at A');
      eq(leg.time_source, 'realtime', 'with the realtime source');
    }
  }
  // The passenger is at B2 and cannot walk to A. The estimate at B2 moves to
  // about 00:51, after 24:30. It is not usable.
  const onlyB2 = planItineraries({
    ...base,
    origin: { lat: north(300), lon: 121.5 },
    maxWalkM: 0,
    realtimeDepartures: { 'XX:A': 1490 },
  });
  eq(onlyB2.itineraries.length, 0, 'no estimated boarding after 24:30');
  eq(onlyB2.reason, 'no_service', 'reason is no_service');
});

Deno.test('realtime ETA: a realtime wait of more than 90 minutes is not usable', () => {
  // B2 is a later stop of XX in walking reach. It has no ETA of its own, so
  // its wait comes from the ETA at A and has the same limit.
  const base = {
    stops: [stop('A', 25.0, 121.5), stop('B2', north(300), 121.5), stop('Z', 25.05, 121.5)],
    patterns: [pattern({ id: 'XX', routeName: 'XX', stops: seq('A', 'B2', 'Z') })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: 25.05, lon: 121.5 },
  };
  // 02:30: the feed says that the first bus is 180 minutes away.
  const night = planItineraries({ ...base, departMin: 150, nowMin: 150, realtimeDepartures: { 'XX:A': 330 } });
  eq(night.itineraries.length, 0, 'no itinerary with a 180-minute wait');
  eq(night.reason, 'no_service', 'reason is no_service');
  // Daytime: the feed says 120 minutes. The headway estimate does not replace it.
  const day = planItineraries({ ...base, departMin: 480, nowMin: 480, realtimeDepartures: { 'XX:A': 600 } });
  eq(day.itineraries.length, 0, 'the 120-minute wait is not replaced by a headway estimate');
  eq(day.reason, 'no_service', 'reason is no_service');
  const ok = planItineraries({ ...base, departMin: 480, nowMin: 480, realtimeDepartures: { 'XX:A': 570 } });
  eq(rides(ok.itineraries[0])[0].wait_min, 90, 'a 90-minute realtime wait is usable');
});

Deno.test('bus ETA: a stop that the route skips blocks that stop only', () => {
  const { stopUidToNode } = aggregateBusStops([
    { stopUid: 'A', stationId: 'SA', name: '甲', lat: 25.0, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'B', stationId: 'SB', name: '乙', lat: 25.01, lon: 121.5, scope: 'Taipei' },
  ]);
  const a = stopUidToNode.get('Taipei:A')!;
  const b = stopUidToNode.get('Taipei:B')!;
  const mapped = mapBusEtaToPatterns({
    records: [{ scope: 'Taipei', routeName: '5', direction: 'outbound', stopUid: 'A', blockedStatus: 'stop_skipped' }],
    patterns: [{ patternId: 'bus:5', scope: 'Taipei', routeName: '5', direction: 'outbound', nodeIds: [a, b] }],
    stopUidToNode,
    nowMin: 480,
  });
  eq(mapped.blockedBoardings[`bus:5:${a}`], true, 'the skipped stop is blocked');
  eq(mapped.blockedBoardings[`bus:5:${b}`], undefined, 'the next stop is not blocked');
  eq(mapped.blockedPatterns.length, 0, 'the route is not reported as ended');
});

Deno.test('search budget: a very dense graph stops at the budget and says so', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const stops: PlanStop[] = [];
  for (let i = 0; i < 3000; i++) {
    stops.push(stop(`S${i}`, north(random() * 8000), 121.5 + (random() * 8000) / 100800));
  }
  const patterns: PlanPattern[] = [];
  for (let p = 0; p < 250; p++) {
    const ids: string[] = [];
    for (let j = 0; j < 120; j++) ids.push(`S${Math.floor(random() * 3000)}`);
    patterns.push(pattern({ id: `p${p}`, routeName: `R${p}`, stops: seq(...ids) }));
  }
  const budget = { steps: 0 };
  const started = performance.now();
  const result = planItineraries({
    stops,
    patterns,
    origin: ORIGIN,
    destination: { lat: north(60000), lon: 121.5 },
    departMin: 480,
    searchBudget: budget,
  });
  const elapsed = performance.now() - started;
  eq(result.search_truncated, true, 'the result reports the stop');
  assert(budget.steps > MAX_SEARCH_STEPS, 'the shared counter holds the work that was done');
  assert(budget.steps < MAX_SEARCH_STEPS * 1.5, `the search stops soon after the limit: ${budget.steps}`);
  console.log(`  search budget: ${budget.steps} steps in ${Math.round(elapsed)} ms`);

  // A second call with the same counter does no more searching.
  const again = planItineraries({
    stops,
    patterns,
    origin: ORIGIN,
    destination: { lat: north(7000), lon: 121.5 },
    departMin: 480,
    searchBudget: budget,
  });
  eq(again.search_truncated, true, 'a used-up shared budget stops the next call at once');
});

// ---------------------------------------------------------------------------
// General planner behaviour
// ---------------------------------------------------------------------------

Deno.test('bus then metro: one transfer with a walking leg between different nodes', () => {
  const stops = [stop('A', 25.0, 121.5), stop('B', 25.004, 121.5),
    stop('M1', 25.008, 121.5, 'metro'), stop('M2', 25.02, 121.5, 'metro')];
  const result = planItineraries({
    stops,
    patterns: [
      pattern({ id: 'bus:1', routeName: '1', estimatedHeadwayMin: 0,
        departures: [{ stopId: 'A', departMin: 480 }], stops: seq('A', 'B') }),
      pattern({ id: 'metro:R:0', mode: 'metro', routeName: 'R', estimatedHeadwayMin: 6,
        speedKmh: 35, stops: seq('M1', 'M2') }),
    ],
    origin: ORIGIN,
    destination: { lat: 25.02, lon: 121.5, name: 'dest' },
    departMin: 480,
  });
  const itinerary = result.itineraries[0];
  assertSound(itinerary, 1000, 'bus then metro');
  eq(itinerary.transfers, 1, 'one transfer');
  eq(rides(itinerary).map((leg) => `${leg.mode}:${leg.time_source}`).join(','),
    'bus:scheduled,metro:estimated', 'ride modes and sources');
  assert(itinerary.legs.some((leg) => leg.type === 'walk' && (leg.walk_m ?? 0) > 0), 'walking transfer');
});

Deno.test('walking legs at both ends carry the method and a range', () => {
  const result = planItineraries({
    stops: [stop('A', 25.002, 121.5), stop('C', 25.01, 121.5)],
    patterns: [pattern({ id: 'bus:walk', stops: seq('A', 'C') })],
    origin: ORIGIN,
    destination: { lat: 25.012, lon: 121.5, name: 'dest' },
    departMin: 480,
    maxTransfers: 0,
  });
  const itinerary = result.itineraries[0];
  const first = itinerary.legs[0];
  const last = itinerary.legs[itinerary.legs.length - 1];
  eq(first.type, 'walk', 'first leg is a walk');
  eq(last.type, 'walk', 'last leg is a walk');
  assert(first.walk_method?.includes('straight_line_x1.35'), 'walk method is labelled');
  assert(first.walk_min_range![0] <= first.walk_min_range![1], 'walk range is ordered');
  assertSound(itinerary, 1000, 'walk both ends');
});

Deno.test('no patterns and an unreachable destination are no_route', () => {
  const empty = planItineraries({
    stops: [],
    patterns: [],
    origin: ORIGIN,
    destination: { lat: 25.01, lon: 121.5 },
    departMin: 480,
  });
  eq(empty.reason, 'no_route', 'empty pattern set is no_route');

  const unreachable = planItineraries({
    stops: [stop('A', 25.0, 121.5), stop('B', 25.005, 121.5)],
    patterns: [pattern({ id: 'p', stops: seq('A', 'B') })],
    origin: ORIGIN,
    destination: { lat: 25.1, lon: 121.5, name: 'far away' },
    departMin: 480,
  });
  eq(unreachable.itineraries.length, 0, 'no itinerary');
  eq(unreachable.reason, 'no_route', 'unreachable destination is no_route');
});

Deno.test('haversine, walkEstimate, and formatHHMM helpers', () => {
  const meters = haversine(25.0, 121.5, 25.001, 121.5);
  assert(meters > 100 && meters < 120, `haversine metres: ${meters}`);
  const walk = walkEstimate(1000);
  eq(walk.distance_m, 1350, '1.35 detour factor');
  eq(walk.method, 'straight_line_x1.35_80m_per_min', 'walk method');
  assert(walk.min_minutes <= walk.minutes && walk.minutes <= walk.max_minutes, 'range brackets estimate');
  eq(formatHHMM(480), '08:00', 'format morning');
  eq(formatHHMM(1500), '01:00', 'format after midnight');
});

// ---------------------------------------------------------------------------
// Regression tests for AGY review fixes
// ---------------------------------------------------------------------------

Deno.test('metro: split StationOfLine entries with same LineID merge cleanly without patternId collision', () => {
  const orange = TRTC_LINES.find((l) => l.lineId === 'O')!;
  const red = TRTC_LINES.find((l) => l.lineId === 'R')!;
  const green = TRTC_LINES.find((l) => l.lineId === 'G')!;
  // Split each line into main + branch entries sharing the same LineID, as TDX TRTC returns.
  const splitLines = [
    { lineId: 'O', lineName: '中和新蘆線', stationIds: orange.stationIds.filter((id) => !id.startsWith('O5')) },
    { lineId: 'O', lineName: '中和新蘆線', stationIds: ['O12', ...orange.stationIds.filter((id) => id.startsWith('O5'))] },
    { lineId: 'R', lineName: '淡水信義線', stationIds: red.stationIds.filter((id) => id !== 'R22A') },
    { lineId: 'R', lineName: '淡水信義線', stationIds: ['R22', 'R22A'] },
    { lineId: 'G', lineName: '松山新店線', stationIds: green.stationIds.filter((id) => id !== 'G03A') },
    { lineId: 'G', lineName: '松山新店線', stationIds: ['G03', 'G03A'] },
  ];
  const network = buildMetroNetwork({
    lines: splitLines,
    s2sEdges: TRTC_S2S_EDGES,
    patternPrefix: 'metro:TRTC:',
  });
  const ids = network.patterns.map((p) => p.id);
  eq(new Set(ids).size, ids.length, 'all metro patternIds are unique');

  const through = planMetro('O54', 'O05', 480, { maxTransfers: 0 }, network);
  eq(rides(through.itineraries[0]).length, 1, '蘆洲→古亭 is a through ride after LineID merge');

  const branchTransfer = planMetro('O54', 'O19', 480, {}, network);
  eq(rides(branchTransfer.itineraries[0]).length, 2, '蘆洲→輔大 transfers at 大橋頭');
  eq(rides(branchTransfer.itineraries[0])[0].to.name, '大橋頭', 'transfer station is 大橋頭');
});

Deno.test('buildPlanGraph: duplicate pattern IDs never overwrite validStopsByPattern or throw TypeError', () => {
  const stops = [
    stop('S0', 25.0, 121.5),
    stop('S1', 25.005, 121.5),
    stop('S2', 25.01, 121.5),
    stop('S3', 25.015, 121.5),
    stop('S4', 25.02, 121.5),
    stop('SX', 25.0, 121.51),
  ];
  const longPattern = pattern({ id: 'dup:0', routeName: 'Long', stops: seq('S0', 'S1', 'S2', 'S3', 'S4') });
  const shortPattern = pattern({ id: 'dup:0', routeName: 'Short', stops: seq('S0', 'SX') });

  const graph = buildPlanGraph({
    stops,
    patterns: [longPattern, shortPattern],
    origin: { lat: 25.01, lon: 121.5, name: 'at S2' },
  });
  eq(graph.validStopsByPattern.size, 2, 'both patterns kept without overwriting validStopsByPattern');
  eq(new Set(graph.patterns.map((p) => p.id)).size, 2, 'disambiguated pattern IDs are unique');

  // Previously, shortPattern overwrote validStopsByPattern['dup:0'] with length 2,
  // causing valid[index].stopId (index=2) to throw TypeError during search.
  const toS4 = planItineraries({
    stops,
    patterns: [longPattern, shortPattern],
    origin: { lat: 25.01, lon: 121.5, name: 'S2' },
    destination: { lat: 25.02, lon: 121.5, name: 'S4' },
    departMin: 480,
    maxTransfers: 0,
  });
  assert(toS4.itineraries.length >= 1, 'boarding at index 2 of first pattern succeeds');
  eq(rides(toS4.itineraries[0])[0].routeName, 'Long', 'uses long pattern');

  const toSX = planItineraries({
    stops,
    patterns: [longPattern, shortPattern],
    origin: { lat: 25.0, lon: 121.5, name: 'S0' },
    destination: { lat: 25.0, lon: 121.51, name: 'SX' },
    departMin: 480,
    maxTransfers: 0,
  });
  assert(toSX.itineraries.length >= 1, 'second duplicate-id pattern is also searchable');
  eq(rides(toSX.itineraries[0])[0].routeName, 'Short', 'uses short pattern');
});

Deno.test('bus ETA: SubRouteUID/SubRouteName isolates stopped branches and StopStatus=1 blocks boarding', () => {
  const stopUidToNode = new Map<string, string>([
    ['Taipei:S1', 'n1'],
    ['Taipei:S2', 'n2'],
  ]);
  const patterns = [
    {
      patternId: 'bus:Taipei:236-main',
      scope: 'Taipei',
      routeName: '236',
      subRouteUid: 'TPE23601',
      subRouteName: '236',
      direction: 'outbound',
      nodeIds: ['n1', 'n2'],
    },
    {
      patternId: 'bus:Taipei:236-branch',
      scope: 'Taipei',
      routeName: '236',
      subRouteUid: 'TPE23602',
      subRouteName: '236區',
      direction: 'outbound',
      nodeIds: ['n1', 'n2'],
    },
    {
      patternId: 'bus:Taipei:307-a',
      scope: 'Taipei',
      routeName: '307',
      subRouteUid: 'TPE30701',
      subRouteName: '307',
      direction: 'outbound',
      nodeIds: ['n1', 'n2'],
    },
    {
      patternId: 'bus:Taipei:307-b',
      scope: 'Taipei',
      routeName: '307',
      subRouteUid: 'TPE30702',
      subRouteName: '307',
      direction: 'outbound',
      nodeIds: ['n1', 'n2'],
    },
    {
      patternId: 'bus:Taipei:legacy',
      scope: 'Taipei',
      routeName: '606',
      direction: 'outbound',
      nodeIds: ['n1', 'n2'],
    },
  ];

  const mapped = mapBusEtaToPatterns({
    records: [
      // 236區 is not operating today; 236 main has an active 5-min ETA.
      {
        scope: 'Taipei',
        routeName: '236',
        subRouteUid: 'TPE23602',
        subRouteName: '236區',
        direction: 'outbound',
        stopUid: 'S1',
        blockedStatus: 'no_service_today',
      },
      {
        scope: 'Taipei',
        routeName: '236',
        subRouteUid: 'TPE23601',
        subRouteName: '236',
        direction: 'outbound',
        stopUid: 'S1',
        estimateMin: 5,
      },
      // 307 branch B has not departed yet (StopStatus=1); 307 branch A has no ETA record.
      {
        scope: 'Taipei',
        routeName: '307',
        subRouteUid: 'TPE30702',
        subRouteName: '307',
        direction: 'outbound',
        stopUid: 'S1',
        blockedStatus: 'not_departed',
      },
      // Legacy RouteName-only fallback when neither SubRouteUID nor SubRouteName is present.
      {
        scope: 'Taipei',
        routeName: '606',
        direction: 'outbound',
        stopUid: 'S1',
        estimateMin: 3,
      },
    ],
    patterns,
    stopUidToNode,
    nowMin: 480,
  });

  eq(mapped.realtimeDepartures['bus:Taipei:236-main:n1'], 485, '236 main gets its 5-min ETA');
  eq(mapped.blockedBoardings['bus:Taipei:236-main:n1'], undefined, '236 main is not blocked');
  eq(mapped.blockedBoardings['bus:Taipei:236-branch:n1'], true, '236區 is blocked');

  eq(mapped.blockedBoardings['bus:Taipei:307-b:n1'], true, '307-b not_departed is blocked');
  eq(mapped.blockedBoardings['bus:Taipei:307-a:n1'], undefined, '307-a sibling with same RouteName/SubRouteName is NOT blocked');

  eq(mapped.realtimeDepartures['bus:Taipei:legacy:n1'], 483, 'RouteName fallback still works');
  assert(
    mapped.blockedPatterns.some((b) => b.patternId === 'bus:Taipei:307-b' && b.status === 'not_departed'),
    'not_departed pattern is reported'
  );
  assert(
    mapped.blockedPatterns.some((b) => b.patternId === 'bus:Taipei:236-branch' && b.routeName === '236區'),
    'blocked pattern label uses SubRouteName'
  );
});

// ---------------------------------------------------------------------------
// PR #1 review: the two sides of a road, and arrival ranges
// ---------------------------------------------------------------------------

/** Longitude that is `meters` east of 121.5 at latitude 25.0. */
const east = (meters: number) => 121.5 + meters / (111194.93 * Math.cos((25.0 * Math.PI) / 180));

/**
 * One StationID with two stops on the west side of a road and two stops on
 * the east side, 40 m apart. Route 5 goes north from the west side and comes
 * back to the east side. The loop route stops at the two sides.
 */
function oppositeSides() {
  const records = [
    { stopUid: 'W1', stopId: 'W1', stationId: '500', name: '對向站', lat: 25.0, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'W2', stopId: 'W2', stationId: '500', name: '對向站', lat: 25.00003, lon: 121.5, scope: 'Taipei' },
    { stopUid: 'E1', stopId: 'E1', stationId: '500', name: '對向站', lat: 25.0, lon: east(40), scope: 'Taipei' },
    { stopUid: 'E2', stopId: 'E2', stationId: '500', name: '對向站', lat: 25.00003, lon: east(40), scope: 'Taipei' },
    { stopUid: 'N1', stopId: 'N1', stationId: '600', name: '北端', lat: north(2000), lon: 121.5, scope: 'Taipei' },
  ];
  const aggregated = aggregateBusStops(records);
  const west = aggregated.stopUidToNode.get('Taipei:W1')!;
  const eastSide = aggregated.stopUidToNode.get('Taipei:E1')!;
  const northEnd = aggregated.stopUidToNode.get('Taipei:N1')!;
  const refs = [
    { patternId: 'bus:5:0', scope: 'Taipei', routeName: '5', direction: 'outbound', nodeIds: [west, northEnd] },
    { patternId: 'bus:5:1', scope: 'Taipei', routeName: '5', direction: 'inbound', nodeIds: [northEnd, eastSide] },
    { patternId: 'bus:loop', scope: 'Taipei', routeName: '環線', direction: 'loop', nodeIds: [west, northEnd, eastSide] },
  ];
  return { records, aggregated, west, eastSide, northEnd, refs };
}

Deno.test('bus nodes: one StationID on the two sides of a road is two nodes', () => {
  const { records, aggregated, west, eastSide } = oppositeSides();
  const { nodes, stopUidToNode } = aggregated;
  eq(nodes.length, 3, 'the west side, the east side, and the north end');
  eq(west, 'bus:Taipei:station:500:c1', 'the west side is the first cluster');
  eq(eastSide, 'bus:Taipei:station:500:c2', 'the east side is the second cluster');
  eq(stopUidToNode.get('Taipei:W2'), west, 'the second west stop is on the west node');
  eq(stopUidToNode.get('Taipei:E2'), eastSide, 'the second east stop is on the east node');
  eq(stopUidToNode.get('Taipei:N1'), 'bus:Taipei:station:600', 'a key with one cluster keeps its ID');

  const nodeOf = (id: string) => nodes.find((node) => node.id === id)!;
  for (const record of records.slice(0, 4)) {
    const node = nodeOf(stopUidToNode.get(`Taipei:${record.stopUid}`)!);
    const offsetM = haversine(record.lat, record.lon, node.lat, node.lon);
    assert(offsetM < 5, `${record.stopUid} is ${offsetM} m from its node, not in the middle of the road`);
  }
  assert(Math.abs(nodeOf(west).lon - 121.5) < 1e-9, 'the west node is on the west kerb');
  assert(Math.abs(nodeOf(eastSide).lon - east(40)) < 1e-9, 'the east node is on the east kerb');
  const acrossM = haversine(nodeOf(west).lat, nodeOf(west).lon, nodeOf(eastSide).lat, nodeOf(eastSide).lon);
  assert(acrossM > 39 && acrossM < 41, `the nodes are ${acrossM} m apart`);

  const snapshot = (result: ReturnType<typeof aggregateBusStops>) =>
    JSON.stringify({
      nodes: [...result.nodes].sort((a, b) => a.id.localeCompare(b.id)),
      map: Array.from(result.stopUidToNode.entries()).sort((a, b) => a[0].localeCompare(b[0])),
    });
  const reversed = [...records].reverse();
  const mixed = [records[3], records[0], records[4], records[2], records[1]];
  eq(snapshot(aggregateBusStops(reversed)), snapshot(aggregated), 'a reversed input gives the same nodes');
  eq(snapshot(aggregateBusStops(mixed)), snapshot(aggregated), 'a mixed input gives the same nodes');
});

Deno.test('bus ETA: an ETA of one side of a road does not go to the other side', () => {
  const { aggregated, west, eastSide, refs } = oppositeSides();
  const map = (records: Parameters<typeof mapBusEtaToPatterns>[0]['records']) =>
    mapBusEtaToPatterns({ records, patterns: refs, stopUidToNode: aggregated.stopUidToNode, nowMin: 480 })
      .realtimeDepartures;

  const outbound = map([
    { scope: 'Taipei', routeName: '5', direction: 'outbound', stopUid: 'W1', estimateMin: 3 },
  ]);
  eq(Object.keys(outbound).join(','), `bus:5:0:${west}`, 'only the outbound pattern at the west node');
  eq(outbound[`bus:5:0:${west}`], 483, 'with its arrival');

  // The loop route stops at the two sides. An ETA of the east stop is not an
  // ETA of the west stop.
  const loop = map([
    { scope: 'Taipei', routeName: '環線', direction: 'loop', stopUid: 'E2', estimateMin: 4 },
  ]);
  eq(Object.keys(loop).join(','), `bus:loop:${eastSide}`, 'only the east node of the loop');
  eq(loop[`bus:loop:${west}`], undefined, 'the west boarding has no ETA from the east stop');
});

Deno.test('walking: the first walk goes to the side of the road where the bus stops', () => {
  const { aggregated, west, eastSide, northEnd, refs } = oppositeSides();
  const mapped = mapBusEtaToPatterns({
    records: [
      { scope: 'Taipei', routeName: '5', direction: 'outbound', stopUid: 'W1', estimateMin: 3 },
      { scope: 'Taipei', routeName: '5', direction: 'inbound', stopUid: 'E1', estimateMin: 1 },
    ],
    patterns: refs,
    stopUidToNode: aggregated.stopUidToNode,
    nowMin: 480,
  });
  // The origin is 30 m west of the west kerb, 70 m from the east kerb.
  const result = planItineraries({
    stops: aggregated.nodes,
    patterns: [
      pattern({ id: 'bus:5:0', routeName: '5', direction: 'outbound', stops: seq(west, northEnd) }),
      pattern({ id: 'bus:5:1', routeName: '5', direction: 'inbound', stops: seq(northEnd, eastSide) }),
    ],
    origin: { lat: 25.0, lon: east(-30) },
    destination: { lat: north(2000), lon: 121.5 },
    departMin: 480,
    nowMin: 480,
    maxTransfers: 0,
    realtimeDepartures: mapped.realtimeDepartures,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'an itinerary exists');
  const walk = itinerary.legs[0];
  const ride = rides(itinerary)[0];
  eq(walk.type, 'walk', 'the first leg is a walk');
  eq(walk.to.stopId, west, 'the walk ends at the west node');
  assert(Math.abs(walk.to.lon - 121.5) < 1e-9, 'the walk ends on the west kerb, not in the road');
  assert((walk.walk_m ?? 0) < 50, `the walk is ${walk.walk_m} m: 30 m x1.35, not the 50 m to the middle`);
  eq(ride.from.stopId, west, 'the boarding is at the west node');
  eq(ride.direction, 'outbound', 'on the outbound pattern');
  eq(ride.time_source, 'realtime', 'with the realtime ETA of the west stop');
  eq(ride.depart, '08:03', 'which is the 3-minute ETA, not the 1-minute ETA of the east stop');
});

/** Origin 400 m south of A (a 540 m walk, 6 to 8 minutes). The ride A→B is 9 minutes. */
function rangeTrip(patternPartial: Partial<PlanPattern>, extra: Partial<Parameters<typeof planItineraries>[0]> = {}) {
  const result = planItineraries({
    stops: [stop('A', 25.0, 121.5), stop('B', north(3000), 121.5)],
    patterns: [pattern({ id: 'bus:r', stops: seq('A', 'B'), ...patternPartial })],
    origin: { lat: north(-400), lon: 121.5 },
    destination: { lat: north(3000), lon: 121.5 },
    departMin: 480,
    maxTransfers: 0,
    ...extra,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'an itinerary exists');
  return itinerary;
}

Deno.test('arrival range: an estimated-headway wait is between 0 and the headway', () => {
  const itinerary = rangeTrip({ estimatedHeadwayMin: 10 });
  const walk = itinerary.legs[0];
  const ride = rides(itinerary)[0];
  eq(walk.walk_min_range!.join(','), '6,8', 'the walk is 6 to 8 minutes');
  eq(ride.estimated_headway_min, 10, 'the wait is a headway estimate');
  eq(ride.ride_min, 9, 'the ride is 9 minutes');
  eq(itinerary.total_min, 21, 'point estimate: 6.75 walk + 5 wait + 9 ride');
  eq(itinerary.total_min_range.join(','), '15,27', 'optimistic 6+0+9, conservative 8+10+9');
  const [optimistic, conservative] = itinerary.total_min_range;
  eq(
    conservative! - optimistic,
    ride.estimated_headway_min! + (walk.walk_min_range![1] - walk.walk_min_range![0]),
    'the width is the headway plus the width of the walk'
  );
  eq(itinerary.arrival_time_range.join(','), '08:15,08:27', 'the same range as clock times');
  assert(itinerary.uncertainty_basis.includes('estimated_headway_min'), 'the basis names the headway');
  assert(itinerary.uncertainty_basis.includes('70–90'), 'the basis names the walking speeds');
  assert(itinerary.uncertainty_basis.includes('不含行車時間變異'), 'the basis says what is not included');
});

Deno.test('arrival range: a fixed departure absorbs the range before it, or has no bound when missed', () => {
  // The walk gets to A between 08:06 and 08:08. The bus leaves at 08:15.
  const absorbed = rangeTrip({ departures: [{ stopId: 'A', departMin: 495 }] });
  eq(rides(absorbed)[0].time_source, 'scheduled', 'a scheduled departure');
  eq(absorbed.total_min, 24, 'point estimate: 08:15 + 9');
  eq(absorbed.total_min_range.join(','), '24,24', 'the wait absorbs the walking range');
  eq(absorbed.arrival_time_range.join(','), '08:24,08:24', 'one arrival time');
  assert(absorbed.uncertainty_basis.includes('吸收'), 'the basis says that the wait absorbs the range');

  // The bus leaves at 08:07. The point estimate gets it at 08:06:45. A slow walk does not.
  const missed = rangeTrip({ departures: [{ stopId: 'A', departMin: 487 }] });
  eq(rides(missed)[0].depart, '08:07', 'the point estimate boards the 08:07 bus');
  eq(missed.total_min, 16, 'point estimate: 08:07 + 9');
  eq(missed.total_min_range[0], 16, 'the optimistic end is the point arrival');
  eq(missed.total_min_range[1], null, 'the conservative end has no bound');
  eq(missed.arrival_time_range[0], '08:16', 'optimistic arrival');
  eq(missed.arrival_time_range[1], null, 'no conservative arrival');
  assert(missed.uncertainty_basis.includes('null'), 'the basis says why the end is null');

  // A realtime bus at 08:07:12 keeps the 1-minute grace of the planner. The
  // point estimate boards at 08:07:12 and arrives at 08:16:12. A slow walk
  // (540 m at 70 m/min) is at A at 08:07:43, boards in the grace, and arrives
  // at 08:16:43. The range has exact times, so its ends are 16 (rounded down)
  // and 17 (rounded up).
  const realtime = rangeTrip({}, { nowMin: 480, realtimeDepartures: { 'bus:r:A': 487.2 } });
  eq(rides(realtime)[0].time_source, 'realtime', 'a realtime departure');
  eq(rides(realtime)[0].grace, undefined, 'the point estimate is at A before the bus: no grace');
  eq(realtime.total_min, 16, 'point estimate: 08:07:12 + 9');
  eq(realtime.total_min_range.join(','), '16,17', 'an arrival at 08:07:43 is inside the grace');
});

Deno.test('arrival range: leg times after midnight, and a wait from an upstream ETA', () => {
  const end = { stopId: 'x', name: 'x', lat: 25.0, lon: 121.5 };
  const walk = (depart: string, arrive: string, range: [number, number]): PlanItinerary['legs'][number] => ({
    type: 'walk', from: end, to: end, depart, arrive, walk_min_range: range, time_source: 'estimated',
  });
  const ride = (
    depart: string,
    arrive: string,
    rideMin: number,
    more: Partial<PlanItinerary['legs'][number]>
  ): PlanItinerary['legs'][number] => ({
    type: 'ride', mode: 'bus', from: end, to: end, depart, arrive, ride_min: rideMin,
    time_source: 'estimated', ...more,
  });

  // Start 23:50. Walk 4 to 6 minutes, then a 12-minute headway and a 20-minute ride.
  const night = [
    walk('23:50', '23:55', [4, 6]),
    ride('00:01', '00:21', 20, { estimated_headway_min: 12 }),
  ];
  const beforeTrain = computeArrivalWindow(night, 1430);
  eq(beforeTrain.earliest, 1454, 'earliest 23:54 + 20, in minutes after the first midnight');
  eq(beforeTrain.latest, 1468, 'latest 23:56 + 12 + 20');

  // A scheduled train at 00:40 is after the latest arrival of 00:28.
  const caught = computeArrivalWindow(
    [...night, ride('00:40', '01:10', 30, { time_source: 'scheduled' })],
    1430
  );
  eq(caught.earliest, 1510, 'the train arrives at 01:10');
  eq(caught.latest, 1510, '00:40 is not read as a time before 23:50');

  // A scheduled train at 00:25 is before the latest arrival of 00:28.
  const lost = computeArrivalWindow(
    [...night, ride('00:25', '00:55', 30, { time_source: 'scheduled' }), walk('00:55', '00:58', [2, 4])],
    1430
  );
  eq(lost.earliest, 1497, 'optimistic: the 00:25 train + 30 + 2');
  eq(lost.latest, null, 'no bound, and the walk after the train keeps null');
  assert(lost.factors.includes('missed'), 'the cause is a missed fixed departure');

  // An upstream ETA puts the first bus at 08:20. No earlier departure is possible.
  const upstream = computeArrivalWindow(
    [walk('08:00', '08:06', [5, 7]), ride('08:20', '08:30', 10, { wait_from_upstream_eta: true })],
    480
  );
  eq(upstream.earliest, 510, 'earliest is the 08:20 bus + 10');
  eq(upstream.latest, 510, 'latest is the same bus: the walk ends before 08:20');
  assert(upstream.factors.includes('upstream'), 'the basis names the upstream ETA');
});

Deno.test('THSR: a conservative feeder arrival inside the 10-minute minimum has no upper bound', () => {
  // Trip start 08:00. The train leaves at 09:00 and arrives at 10:00.
  const combine = (range: [number, number | null]) =>
    combineFeederWithThsr({
      feeder: feederItinerary(40, 1, range),
      departMin: 480,
      maxTransfers: 2,
      from: THSR_FROM,
      to: THSR_TO,
      train: { trainNo: '0621', depMin: 540, arrMin: 600 },
    })!;

  // The point estimate arrives at 08:40. The conservative arrival is 08:52.
  const atRisk = combine([35, 52]);
  eq(atRisk.total_min, 120, 'the point estimate still gets the train');
  eq(atRisk.total_min_range.join(','), '120,', 'the conservative end is null: 8 minutes is under the minimum');
  eq(atRisk.total_min_range[1], null, 'null, not a number');
  eq(atRisk.arrival_time_range[0], '10:00', 'the optimistic arrival is the timetable arrival');
  eq(atRisk.arrival_time_range[1], null, 'no conservative arrival');
  assert(atRisk.uncertainty_basis.includes('null'), 'the basis says why');

  const safe = combine([35, 50]);
  eq(safe.total_min_range.join(','), '120,120', 'a conservative arrival at 08:50 keeps the 10 minutes');
  eq(safe.arrival_time_range.join(','), '10:00,10:00', 'the timetable arrival at the two ends');

  eq(combine([35, null]).total_min_range[1], null, 'a feeder without an upper bound stays without one');
});

// ---------------------------------------------------------------------------
// Codex red-team review: exact times, upstream ETA, last service, stop
// clusters, walking edges between clusters, and the booked-train feeder
// ---------------------------------------------------------------------------

const LEG_END = { stopId: 'x', name: 'x', lat: 25.0, lon: 121.5 };
const walkLeg = (depart: string, arrive: string, range: [number, number]): ExactPlanLeg => ({
  type: 'walk', from: LEG_END, to: LEG_END, depart, arrive, walk_min_range: range, time_source: 'estimated',
});
const rideLeg = (
  depart: string,
  arrive: string,
  rideMin: number,
  more: Partial<ExactPlanLeg>
): ExactPlanLeg => ({
  type: 'ride', mode: 'bus', from: LEG_END, to: LEG_END, depart, arrive, ride_min: rideMin,
  time_source: 'estimated', ...more,
});

Deno.test('arrival range: a rounded ride time does not hide a missed fixed departure', () => {
  // 08:00 at A. Bus A→B: estimated headway 12, ride 9.489 minutes (3163 m at
  // 20 km/h). The conservative case waits 12 minutes and is at B at 08:21:29.
  // The train leaves B at 08:21 and arrives at 08:31. A ride that is rounded
  // to 9 minutes puts the conservative case at B at 08:21:00, on the train.
  const result = planItineraries({
    stops: [stop('A', 25.0, 121.5), stop('B', north(3163), 121.5), stop('C', north(20000), 121.5, 'tra')],
    patterns: [
      pattern({ id: 'bus:r', estimatedHeadwayMin: 12, stops: seq('A', 'B') }),
      pattern({
        id: 'tra:1',
        mode: 'tra',
        estimatedHeadwayMin: 0,
        departures: [{ stopId: 'B', departMin: 501 }],
        stops: [{ stopId: 'B', seq: 1, departMin: 501 }, { stopId: 'C', seq: 2, arriveMin: 511 }],
      }),
    ],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: north(20000), lon: 121.5 },
    departMin: 480,
    maxTransfers: 1,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'an itinerary exists');
  const [bus, train] = rides(itinerary);
  eq(bus.estimated_headway_min, 12, 'the bus wait is a 12-minute headway estimate');
  eq(bus.ride_min, 9, 'the leg shows the 9.489-minute ride as 9 minutes');
  eq(train.depart, '08:21', 'the point estimate boards the 08:21 train');
  eq(itinerary.total_min, 31, 'point estimate: the train arrives at 08:31');
  eq(itinerary.total_min_range[0], 31, 'the optimistic end is the train arrival');
  eq(itinerary.total_min_range[1], null, 'the conservative case is at B at 08:21:29, after the 08:21 train');
  eq(itinerary.arrival_time_range[1], null, 'no conservative arrival');
  assert(itinerary.uncertainty_basis.includes('null'), 'the basis says why the end is null');
  for (const leg of itinerary.legs) {
    assert(!('depart_at_min' in leg) && !('arrive_at_min' in leg), 'the output has no exact-time field');
  }

  // A booked train 30 minutes after the point arrival is not "ok".
  const [optimistic, conservative] = itinerary.total_min_range;
  const check = assessBookedThsr(480 + itinerary.total_min, 541, {
    earliest: 480 + optimistic,
    latest: conservative === null ? null : 480 + conservative,
  });
  eq(check.buffer_min, 30, 'the point buffer is 30 minutes');
  eq(check.risk_level, 'at_risk', 'the feeder can miss its train, so the rating is at_risk');

  // The same two rides as legs with exact times.
  const exact = computeArrivalWindow(
    [
      rideLeg('08:06', '08:15', 9, { estimated_headway_min: 12, depart_at_min: 486, arrive_at_min: 495.489 }),
      rideLeg('08:21', '08:31', 10, { time_source: 'scheduled', depart_at_min: 501, arrive_at_min: 511 }),
    ],
    480
  );
  eq(exact.earliest, 511, 'optimistic: the 08:21 train');
  eq(exact.latest, null, 'conservative: 08:00 + 12 + 9.489 is after 08:21');
  assert(exact.factors.includes('missed'), 'the cause is a missed fixed departure');
});

Deno.test('arrival range: a conservative arrival after the vehicle of an upstream ETA has no bound', () => {
  // The upstream ETA puts the only known bus at the stop at 08:20. The walk
  // ends between 08:15 and 08:21.
  const late = computeArrivalWindow(
    [walkLeg('08:00', '08:18', [15, 21]), rideLeg('08:20', '08:30', 10, { wait_from_upstream_eta: true })],
    480
  );
  eq(late.earliest, 510, 'optimistic: the 08:20 bus + 10');
  eq(late.latest, null, 'conservative: at the stop at 08:21, after the 08:20 bus');
  assert(late.factors.includes('upstream') && late.factors.includes('missed'), 'the basis names the two causes');

  // A headway on the leg does not make an upper bound for the next bus.
  const withHeadway = computeArrivalWindow(
    [
      walkLeg('08:00', '08:18', [15, 21]),
      rideLeg('08:20', '08:30', 10, { wait_from_upstream_eta: true, estimated_headway_min: 10 }),
    ],
    480
  );
  eq(withHeadway.latest, null, 'the next bus after the gap is not known');

  // The bus is at the stop at 08:20:24. No end departs at 08:20:00, in the gap.
  const exact = computeArrivalWindow(
    [
      walkLeg('08:00', '08:06', [5, 7]),
      rideLeg('08:20', '08:30', 10, { wait_from_upstream_eta: true, depart_at_min: 500.4, arrive_at_min: 510.4 }),
    ],
    480
  );
  assert(Math.abs(exact.earliest - 510.4) < 1e-9, `optimistic is ${exact.earliest}: the 08:20:24 bus + 10`);
  assert(exact.latest !== null && Math.abs(exact.latest - 510.4) < 1e-9, 'conservative is the same bus');
});

Deno.test('arrival range: a slow walk and the upstream-ETA bus are compared with exact walking times', () => {
  // The route runs A→B→C. B is 1 km from A, a ride of 3 minutes. The origin is
  // 700 m from B: a 945 m walk. The walk is 10.5 minutes at 90 m/min, 11.8
  // minutes for the point estimate, and 13.5 minutes at 70 m/min. The output
  // shows the range as the full minutes 10 to 14.
  const trip = (etaAtA: number) => {
    const result = planItineraries({
      stops: [stop('A', 25.0, 121.5), stop('B', north(1000), 121.5), stop('C', north(4000), 121.5)],
      patterns: [pattern({ id: 'bus:r', estimatedHeadwayMin: 2, stops: seq('A', 'B', 'C') })],
      origin: { lat: north(1700), lon: 121.5 },
      destination: { lat: north(4000), lon: 121.5 },
      departMin: 480,
      nowMin: 480,
      maxTransfers: 0,
      realtimeDepartures: { 'bus:r:A': etaAtA },
    });
    const itinerary = result.itineraries[0];
    assert(itinerary, 'an itinerary exists');
    const walk = itinerary.legs[0];
    const ride = rides(itinerary)[0];
    eq(walk.walk_m, 945, 'the walk to B is 945 m');
    eq(walk.walk_min_range!.join(','), '10,14', 'the output range of the walk is 10 to 14 full minutes');
    assert(!('walk_exact_min_range' in walk), 'the output has no exact walking range');
    eq(ride.from.stopId, 'B', 'the boarding is at B');
    eq(ride.wait_from_upstream_eta, true, 'the boarding time comes from the ETA at A');
    assert(itinerary.uncertainty_basis.includes('上游'), 'the basis names the upstream ETA');
    return { itinerary, ride };
  };

  // The next bus is at A at 08:10:42 and at B at 08:13:42. The slow walk is at
  // B at 08:13:30 and gets the bus. A walk of 14 full minutes is at B at
  // 08:14:00, after the bus: it reports no bound for a bus that the walk at
  // 70 m/min gets.
  const caught = trip(490.7);
  eq(caught.ride.depart, '08:14', 'the bus is at B at 08:13:42');
  eq(caught.itinerary.total_min, 23, 'point estimate: 08:13:42 + 9');
  // The optimistic walk is at B at 08:10:30. It boards the 08:13:42 bus, not a
  // bus in the gap before it, and arrives at 08:22:42.
  eq(caught.itinerary.total_min_range[0], 22, 'the optimistic end is 08:13:42 + 9, rounded down');
  eq(caught.itinerary.total_min_range[1], 23, 'the conservative case gets the same bus: 08:22:42, rounded up');
  eq(caught.itinerary.arrival_time_range.join(','), '08:22,08:23', 'the range as clock times');
  assert(!caught.itinerary.uncertainty_basis.includes('null'), 'the basis does not report a missed bus');

  // The next bus is at A at 08:10:18 and at B at 08:13:18. The slow walk is at
  // B at 08:13:30, after the bus.
  const missed = trip(490.3);
  eq(missed.ride.depart, '08:13', 'the bus is at B at 08:13:18');
  eq(missed.itinerary.total_min, 22, 'point estimate: 08:13:18 + 9');
  eq(missed.itinerary.total_min_range[0], 22, 'the optimistic end is 08:13:18 + 9, rounded down');
  eq(missed.itinerary.total_min_range[1], null, 'the conservative case misses the bus and has no bound');
  eq(missed.itinerary.arrival_time_range[1], null, 'no conservative arrival');
  assert(missed.itinerary.uncertainty_basis.includes('null'), 'the basis says why the end is null');
});

Deno.test('arrival range: a conservative headway departure after 24:30 has no bound', () => {
  // At the stop at 00:23 with a 12-minute headway. The point estimate boards
  // at 00:29. The conservative departure is 00:35, after the 24:30 limit.
  const lastBus = computeArrivalWindow(
    [rideLeg('00:29', '00:39', 10, { estimated_headway_min: 12 })],
    1463
  );
  eq(lastBus.earliest, 1473, 'optimistic: 00:23 + 10');
  eq(lastBus.latest, null, 'conservative: 00:23 + 12 is after 24:30');
  assert(lastBus.factors.includes('last_service'), 'the cause is the end of service');

  // At the stop at 00:18: the conservative departure is 00:30, at the limit.
  const inService = computeArrivalWindow(
    [rideLeg('00:24', '00:34', 10, { estimated_headway_min: 12 })],
    1458
  );
  eq(inService.latest, 1480, 'a conservative departure at 24:30 keeps its bound');

  // The same trip from the planner: at A at 00:23, a 9-minute ride to B.
  const result = planItineraries({
    stops: [stop('A', 25.0, 121.5), stop('B', north(3000), 121.5)],
    patterns: [pattern({ id: 'bus:r', estimatedHeadwayMin: 12, stops: seq('A', 'B') })],
    origin: { lat: 25.0, lon: 121.5 },
    destination: { lat: north(3000), lon: 121.5 },
    departMin: 1463,
    maxTransfers: 0,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'the point estimate still has a bus at 00:29');
  eq(rides(itinerary)[0].depart, '00:29', 'the point estimate boards at 00:29');
  eq(itinerary.total_min, 15, 'point estimate: 6 wait + 9 ride');
  eq(itinerary.total_min_range[0], 9, 'optimistic: no wait');
  eq(itinerary.total_min_range[1], null, 'conservative: no bus is sure after 24:30');
  eq(itinerary.arrival_time_range[1], null, 'no conservative arrival');
  assert(itinerary.uncertainty_basis.includes('24:30'), 'the basis names the service limit');
});

Deno.test('bus nodes: a chain of stops does not move the cluster centre across the road', () => {
  // One StationID with stops at 0, 14, 21, 26, and 30 m. Each stop is no more
  // than 15 m from the mean of the stops before it, so a centre rule makes one
  // node of the full 30 m.
  const offsets = [0, 14, 21, 26, 30];
  const records = offsets.map((m) => ({
    stopUid: `P${m}`, stopId: `P${m}`, stationId: '700', name: '鏈式站', lat: 25.0, lon: east(m), scope: 'Taipei',
  }));
  const { nodes, stopUidToNode } = aggregateBusStops(records);
  const nodeIdOf = (m: number) => stopUidToNode.get(`Taipei:P${m}`)!;
  eq(nodes.length, 2, 'the chain is two nodes');
  eq(nodeIdOf(0), 'bus:Taipei:station:700:c1', 'the stop at 0 m is in the first cluster');
  eq(nodeIdOf(14), 'bus:Taipei:station:700:c1', 'the stop at 14 m is with the stop at 0 m');
  eq(nodeIdOf(21), 'bus:Taipei:station:700:c2', 'the stop at 21 m is 21 m from the stop at 0 m: a new cluster');
  eq(nodeIdOf(26), 'bus:Taipei:station:700:c2', 'the stop at 26 m is with the stop at 21 m');
  eq(nodeIdOf(30), 'bus:Taipei:station:700:c2', 'the stop at 30 m is with the stop at 21 m');
  assert(nodeIdOf(0) !== nodeIdOf(30), 'the two ends, 30 m apart, are not one node');

  for (const a of records) {
    const node = nodes.find((n) => n.id === stopUidToNode.get(`Taipei:${a.stopUid}`))!;
    const offsetM = haversine(a.lat, a.lon, node.lat, node.lon);
    assert(offsetM < 15, `${a.stopUid} is ${offsetM} m from its node`);
    for (const b of records) {
      if (stopUidToNode.get(`Taipei:${a.stopUid}`) !== stopUidToNode.get(`Taipei:${b.stopUid}`)) continue;
      const pairM = haversine(a.lat, a.lon, b.lat, b.lon);
      assert(pairM <= 15, `${a.stopUid} and ${b.stopUid} are ${pairM} m apart in one node`);
    }
  }

  const reversed = aggregateBusStops([...records].reverse());
  eq(
    offsets.map((m) => reversed.stopUidToNode.get(`Taipei:P${m}`)).join(','),
    offsets.map(nodeIdOf).join(','),
    'a reversed input gives the same clusters'
  );
});

Deno.test('walking: the clusters of one station key keep their walking edge among 12 nearer nodes', () => {
  // c1 and c2 are the two clusters of one station key, 30 m apart. 14 stops of
  // other stations are 1 to 14 m west of c1, so the 12 nearest nodes of c1 do
  // not include c2. The nearest nodes of each of the 14 stops do not include
  // c2. Route A ends at c1 and route B starts at c2.
  const c1 = 'bus:Taipei:station:800:c1';
  const c2 = 'bus:Taipei:station:800:c2';
  const others = Array.from({ length: 14 }, (_, i) =>
    stop(`bus:Taipei:station:9${String(i).padStart(2, '0')}`, 25.0, east(-(i + 1)))
  );
  const stops = [
    stop('X', north(-3000), 121.5),
    stop(c1, 25.0, 121.5),
    stop(c2, 25.0, east(30)),
    stop('Y', north(3000), east(30)),
    ...others,
  ];
  const patterns = [
    pattern({ id: 'bus:A', routeName: 'A', stops: seq('X', c1) }),
    pattern({ id: 'bus:B', routeName: 'B', stops: seq(c2, 'Y') }),
  ];
  const origin = { lat: north(-3000), lon: 121.5 };

  const graph = buildPlanGraph({ stops, patterns, origin });
  const edgesFrom = (id: string) => (graph.walkAdj.get(id) || []).map((edge) => edge.to);
  eq(edgesFrom(c1).length, MAX_WALK_NEIGHBORS, 'c1 has the full 12 walking edges');
  assert(edgesFrom(c1).includes(c2), 'c1 walks to c2');
  assert(edgesFrom(c2).includes(c1), 'c2 walks to c1');
  for (const other of others) {
    assert(!edgesFrom(other.id).includes(c2), `${other.id} is not a way around to c2`);
  }

  const result = planItineraries({
    stops,
    patterns,
    origin,
    destination: { lat: north(3000), lon: east(30) },
    departMin: 480,
    maxTransfers: 1,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'the transfer between the two clusters gives an itinerary');
  eq(rides(itinerary).map((leg) => leg.routeName).join('>'), 'A>B', 'route A, then route B');
  const transfer = itinerary.legs.find((leg) => leg.type === 'walk' && leg.from.stopId === c1);
  assert(transfer, 'a walk starts at c1');
  eq(transfer.to.stopId, c2, 'and ends at c2');
  assert((transfer.walk_m ?? 0) < 50, `the walk is ${transfer.walk_m} m: 30 m x1.35`);
});

Deno.test('booked THSR: the check uses the feeder with the largest conservative buffer', () => {
  // Trip start 08:00. [optimistic, conservative] minutes to the station. The
  // train leaves at 08:45, and each feeder here keeps the 10-minute minimum.
  const pick = (list: PlanItinerary[]) => pickBookedFeeder(list, 480, 525);
  const fast = feederItinerary(20, 1, [18, 40]);
  const steady = feederItinerary(30, 1, [28, 32]);
  const unbounded = feederItinerary(15, 1, [14, null]);
  const feeders = [unbounded, fast, steady];
  eq(pick(feeders), steady, 'the earliest conservative arrival, not the fastest point estimate');
  eq(feeders.map((f) => f.total_min).join(','), '15,20,30', 'the input order does not change');
  eq(pick([unbounded, fast]), fast, 'a feeder without an upper bound comes last');
  eq(pick([feederItinerary(31, 1, [28, 32]), steady]), steady,
    'equal conservative arrivals: the earlier point arrival');
  eq(pick([feederItinerary(25, 1, [20, null]), unbounded]), unbounded,
    'no feeder with a bound: the earlier point arrival');
  eq(pick([]), undefined, 'no feeder');

  const assess = (feeder: PlanItinerary) => {
    const [optimistic, conservative] = feeder.total_min_range;
    return assessBookedThsr(480 + feeder.total_min, 525, {
      earliest: 480 + optimistic,
      latest: conservative === null ? null : 480 + conservative,
    });
  };
  eq(assess(fast).risk_level, 'at_risk', 'the fastest feeder has a conservative buffer of 5 minutes');
  eq(assess(steady).risk_level, 'tight', 'the chosen feeder has a conservative buffer of 13 minutes');
});

Deno.test('booked THSR: a late point estimate is not called missed when the optimistic case connects', () => {
  // The train leaves at 08:15. The point arrival is 08:20. The feeder can
  // arrive between 08:10 and 08:40.
  const pointLate = assessBookedThsr(500, 495, { earliest: 490, latest: 520 });
  eq(pointLate.buffer_min, -5, 'the point estimate is 5 minutes late');
  eq(pointLate.buffer_min_range.join(','), '-25,5', '[conservative, optimistic]');
  eq(pointLate.risk_level, 'at_risk', 'a late point estimate is at_risk');
  assert(!pointLate.suggested_action.includes('已錯過'), 'the action does not say that the train is missed');
  assert(pointLate.suggested_action.includes('樂觀'), 'the action names the optimistic case');
  assert(pointLate.suggested_action.includes('改搭'), 'the action still suggests another plan');

  // The optimistic arrival is also after the departure.
  const missed = assessBookedThsr(500, 495, { earliest: 497, latest: 520 });
  eq(missed.buffer_min_range[1], -2, 'the optimistic buffer is negative');
  assert(missed.suggested_action.includes('已錯過'), 'each case is late: the train is missed');
});

// ---------------------------------------------------------------------------
// AGY review, second round: the feeder of the booked-train check, the forced
// walking neighbours, exact walking times, and the grace
// ---------------------------------------------------------------------------

/** The booked-train check of one feeder. Trip start 08:00. */
function bookedCheck(feeder: PlanItinerary, thsrDepartureMin: number) {
  const [optimistic, conservative] = feeder.total_min_range;
  return assessBookedThsr(480 + feeder.total_min, thsrDepartureMin, {
    earliest: 480 + optimistic,
    latest: conservative === null ? null : 480 + conservative,
  });
}

Deno.test('booked THSR: the check uses a feeder that connects when one connects (counter-example A)', () => {
  // Trip start 08:00. The train leaves at 08:50.
  // Plan 1: point arrival 08:25, no conservative bound. It connects.
  // Plan 2: arrival 08:54 to 08:56. It is after the train in each case.
  const plan1 = feederItinerary(25, 1, [24, null]);
  const plan2 = feederItinerary(55, 1, [54, 56]);
  const combine = (feeder: PlanItinerary) =>
    combineFeederWithThsr({
      feeder,
      departMin: 480,
      maxTransfers: 2,
      from: THSR_FROM,
      to: THSR_TO,
      train: { trainNo: '0621', depMin: 530, arrMin: 590 },
    });
  assert(combine(plan1) !== null, 'plan 1 + THSR is an itinerary');
  eq(combine(plan2), null, 'plan 2 + THSR is not an itinerary');

  // The rule "earliest conservative arrival" alone takes plan 2: 08:56 is
  // before "no bound". The check then says that the train is missed, next to
  // an itinerary that gets the train with plan 1.
  eq(pickBookedFeeder([plan1, plan2], 480, 530), plan1, 'the check uses the feeder that connects');
  eq(pickBookedFeeder([plan2, plan1], 480, 530), plan1, 'the input order does not change the choice');
  const check = bookedCheck(plan1, 530);
  eq(check.buffer_min, 25, 'the point buffer of plan 1');
  eq(check.buffer_min_range[0], null, 'the conservative buffer has no bound: null at index 0');
  eq(check.buffer_min_range[1], 26, 'the optimistic buffer is at index 1');
  eq(check.risk_level, 'at_risk', 'no conservative bound is at_risk');
  assert(!check.suggested_action.includes('已錯過'), 'the check does not say that the train is missed');
  assert(bookedCheck(plan2, 530).suggested_action.includes('已錯過'), 'a check on plan 2 says that the train is missed');

  // Among the feeders that connect, the largest conservative buffer.
  const plan3 = feederItinerary(30, 1, [28, 35]);
  eq(pickBookedFeeder([plan1, plan2, plan3], 480, 530), plan3,
    'a feeder that connects and keeps the train in the conservative case comes first');
  // Plan 4 connects (point arrival 08:38), but its conservative arrival is
  // 09:00, after the train. It does not come before the faster plan 1.
  const plan4 = feederItinerary(38, 1, [36, 60]);
  eq(pickBookedFeeder([plan4, plan1], 480, 530), plan1,
    'a conservative arrival after the departure is not better than no bound');
});

Deno.test('booked THSR: with no feeder that connects, a late feeder is not before a faster one (counter-example B)', () => {
  // Trip start 08:00. The train leaves at 08:30. No feeder keeps the 10 minutes.
  // Plan 1: point arrival 08:25, no conservative bound.
  // Plan 2: arrival 08:54 to 08:56, after the train in each case.
  const plan1 = feederItinerary(25, 1, [24, null]);
  const plan2 = feederItinerary(55, 1, [54, 56]);
  eq(pickBookedFeeder([plan1, plan2], 480, 510), plan1, 'the faster feeder without a bound');
  eq(pickBookedFeeder([plan2, plan1], 480, 510), plan1, 'the input order does not change the choice');
  const check = bookedCheck(plan1, 510);
  eq(check.buffer_min, 5, 'the point buffer is 5 minutes: short, not missed');
  eq(check.risk_level, 'at_risk', 'under 10 minutes is at_risk');
  assert(!check.suggested_action.includes('已錯過'), 'the check does not say that the train is missed');
  assert(bookedCheck(plan2, 510).suggested_action.includes('已錯過'), 'a check on plan 2 says that the train is missed');

  // Two feeders that are late in the conservative case: the earlier point arrival.
  const late = feederItinerary(40, 1, [38, 45]);
  eq(pickBookedFeeder([plan2, late], 480, 510), late, 'the earlier point arrival of two late feeders');
  // A feeder whose conservative arrival (08:29) is before the departure comes first.
  const sure = feederItinerary(27, 1, [26, 29]);
  eq(pickBookedFeeder([plan1, plan2, sure], 480, 510), sure,
    'a conservative arrival before the departure comes before a faster feeder without a bound');
});

Deno.test('walking neighbours: a station key with 14 clusters keeps the rail neighbours', () => {
  // One station key has 14 clusters in a row, 20 m apart. The metro station M
  // is 300 m north of the first cluster. Each cluster has 13 clusters of its
  // key: without a limit they fill the 12 walking edges, and no cluster walks
  // to M. Route A ends at the first cluster, and the metro runs M→Z.
  const cluster = (n: number) => `bus:Taipei:station:810:c${n}`;
  const clusterIds = Array.from({ length: 14 }, (_, i) => cluster(i + 1));
  const stops = [
    stop('X', north(-3000), 121.5),
    ...clusterIds.map((id, i) => stop(id, 25.0, east(20 * i))),
    stop('M', north(300), 121.5, 'metro'),
    stop('Z', north(5300), 121.5, 'metro'),
  ];
  const patterns = [
    pattern({ id: 'bus:A', routeName: 'A', stops: seq('X', cluster(1)) }),
    pattern({ id: 'metro:M', mode: 'metro', routeName: 'M', stops: seq('M', 'Z') }),
  ];
  const origin = { lat: north(-3000), lon: 121.5 };

  const graph = buildPlanGraph({ stops, patterns, origin });
  const edgesFrom = (id: string) => (graph.walkAdj.get(id) || []).map((edge) => edge.to);
  const forcedLimit = MAX_WALK_NEIGHBORS - RAIL_NEIGHBOR_RESERVE;
  eq(forcedLimit, 8, 'the clusters of the key get 8 of the 12 slots');
  for (const id of clusterIds) {
    eq(edgesFrom(id).length, MAX_WALK_NEIGHBORS, `${id} has the full 12 walking edges`);
    assert(edgesFrom(id).includes('M'), `${id} walks to the metro station`);
  }
  // The first cluster keeps its nearest 8 clusters: c2 to c9.
  for (let n = 2; n <= 1 + forcedLimit; n++) {
    assert(edgesFrom(cluster(1)).includes(cluster(n)), `c1 walks to c${n}`);
  }

  const result = planItineraries({
    stops,
    patterns,
    origin,
    destination: { lat: north(5300), lon: 121.5 },
    departMin: 480,
    maxTransfers: 1,
  });
  const itinerary = result.itineraries[0];
  assert(itinerary, 'the transfer from the bus to the metro gives an itinerary');
  eq(rides(itinerary).map((leg) => leg.routeName).join('>'), 'A>M', 'route A, then the metro');
  const transfer = itinerary.legs.find((leg) => leg.type === 'walk' && leg.from.stopId === cluster(1));
  assert(transfer, 'a walk starts at the first cluster');
  eq(transfer.to.stopId, 'M', 'and ends at the metro station');
});

Deno.test('walking neighbours: a cluster of the same key outside the walking radius does not use a slot', () => {
  // The station key of c1 has 10 more clusters 3 km away. Their edges are over
  // the walking limit. As forced nodes they use 10 of the 12 slots of c1, and
  // c1 then has 2 walking edges. 12 stops of other stations are 10 to 120 m
  // from c1.
  const c1 = 'bus:Taipei:station:820:c1';
  const far = Array.from({ length: 10 }, (_, i) =>
    stop(`bus:Taipei:station:820:c${i + 2}`, north(3000), east(20 * i))
  );
  const near = Array.from({ length: 12 }, (_, i) =>
    stop(`bus:Taipei:station:83${String(i).padStart(2, '0')}`, 25.0, east(-10 * (i + 1)))
  );
  const graph = buildPlanGraph({
    stops: [stop(c1, 25.0, 121.5), ...far, ...near],
    patterns: [],
    origin: { lat: 25.0, lon: 121.5 },
  });
  const edges = (graph.walkAdj.get(c1) || []).map((edge) => edge.to);
  eq(edges.length, MAX_WALK_NEIGHBORS, 'c1 has the full 12 walking edges');
  // The origin node at the same point takes one slot; the other 11 go to
  // the nearest near stops, not to the far clusters.
  eq(edges.slice().sort().join(","), ["__origin__", ...near.slice(0, 11).map((s) => s.id)].sort().join(","), "the edges go to the origin and the 11 nearest stops");
  for (const s of far) assert(!edges.includes(s.id), `${s.id} is 3 km away and has no edge`);
  // The far clusters are near to one another and keep their edges.
  const farEdges = (graph.walkAdj.get(far[0].id) || []).map((edge) => edge.to);
  eq(farEdges.length, 9, 'a far cluster walks to the 9 other far clusters');
});

Deno.test('arrival range: a short walk uses its exact time, not a full minute', () => {
  // 20 m from the origin to A is a 27 m walk: 18 s at 90 m/min, 20 s for the
  // point estimate, and 23 s at 70 m/min. The output range is [1, 1] minutes.
  const estimate = walkEstimate(20);
  eq(estimate.distance_m, 27, '20 m x1.35');
  eq(`${estimate.min_minutes},${estimate.max_minutes}`, '1,1', 'the range of full minutes has no width');
  assert(Math.abs(estimate.min_minutes_exact - 27 / 90) < 1e-12, 'the exact minimum is 0.3 minutes');
  assert(Math.abs(estimate.max_minutes_exact - 27 / 70) < 1e-12, 'the exact maximum is 0.386 minutes');
  assert(
    estimate.min_minutes_exact < estimate.minutes && estimate.minutes < estimate.max_minutes_exact,
    'the exact range has the point estimate inside it'
  );

  const trip = (patternPartial: Partial<PlanPattern>) => {
    const result = planItineraries({
      stops: [stop('A', 25.0, 121.5), stop('B', north(3000), 121.5)],
      patterns: [pattern({ id: 'bus:r', stops: seq('A', 'B'), ...patternPartial })],
      origin: { lat: north(-20), lon: 121.5 },
      destination: { lat: north(3000), lon: 121.5 },
      departMin: 480,
      maxTransfers: 0,
    });
    const itinerary = result.itineraries[0];
    assert(itinerary, 'an itinerary exists');
    const walk = itinerary.legs[0];
    eq(walk.type, 'walk', 'the first leg is the walk to A');
    eq(walk.walk_m, 27, 'a 27 m walk');
    eq(walk.walk_min_range!.join(','), '1,1', 'the output keeps the range of full minutes');
    assert(!('walk_exact_min_range' in walk), 'the output has no exact walking range');
    return itinerary;
  };

  // The bus leaves A at 08:00:36 and arrives at 08:09:36. The walk at 70 m/min
  // is at A at 08:00:23. A walk of 1 full minute is at A at 08:01:00, after
  // the bus, and reports no bound.
  const scheduled = trip({ departures: [{ stopId: 'A', departMin: 480.6 }] });
  eq(rides(scheduled)[0].time_source, 'scheduled', 'a scheduled departure');
  eq(scheduled.total_min, 10, 'point estimate: 08:00:36 + 9');
  eq(scheduled.total_min_range.join(','), '9,10', 'the conservative case gets the bus');
  eq(scheduled.arrival_time_range.join(','), '08:09,08:10', 'the range as clock times');
  assert(!scheduled.uncertainty_basis.includes('null'), 'the basis does not report a missed bus');
  assert(scheduled.uncertainty_basis.includes('70–90'), 'the basis names the walking speeds');

  // A 10-minute estimated headway: 0.3 + 0 + 9 to 0.386 + 10 + 9 minutes. A
  // walk of 1 full minute gives 10 for the optimistic end, which is later
  // than the walk at 90 m/min.
  const headway = trip({ estimatedHeadwayMin: 10 });
  eq(headway.total_min, 14, 'point estimate: 0.34 walk + 5 wait + 9 ride');
  eq(headway.total_min_range.join(','), '9,20', 'optimistic 9.3 rounded down, conservative 19.4 rounded up');
  assert(headway.uncertainty_basis.includes('70–90'), 'the basis names the walking speeds');

  // The same legs with exact times. The exact range has priority.
  const exactWalk: ExactPlanLeg = {
    ...walkLeg('08:00', '08:00', [1, 1]),
    walk_m: 27,
    walk_exact_min_range: [27 / 90, 27 / 70],
    depart_at_min: 480,
    arrive_at_min: 480 + 27 / 80,
  };
  const bus = rideLeg('08:01', '08:10', 9, { time_source: 'scheduled', depart_at_min: 480.6, arrive_at_min: 489.6 });
  const exact = computeArrivalWindow([exactWalk, bus], 480);
  assert(exact.latest !== null && Math.abs(exact.latest - 489.6) < 1e-9, 'conservative: the 08:00:36 bus');
  assert(exact.factors.includes('walk'), 'the walk is a cause of the range');
  assert(!exact.factors.includes('missed'), 'no missed departure');
  // A leg without the exact range uses the full minutes.
  const { walk_exact_min_range: _exactRange, ...roundedWalk } = exactWalk;
  const rounded = computeArrivalWindow([roundedWalk, bus], 480);
  eq(rounded.latest, null, 'a walk of 1 full minute is after the 08:00:36 bus');
});

Deno.test('arrival range: a leg that used the grace has no conservative bound', () => {
  // At the stop at 08:00:00 with no range before it. The realtime ETA was
  // before 08:00, and the planner boards inside the 1-minute grace.
  const graceRide = rideLeg('08:00', '08:10', 10, {
    time_source: 'realtime', grace: true, depart_at_min: 480, arrive_at_min: 490,
  });
  const grace = computeArrivalWindow([graceRide], 480);
  eq(grace.earliest, 490, 'the optimistic end boards the vehicle');
  eq(grace.latest, null, 'the vehicle can be gone: no conservative bound');
  assert(grace.factors.includes('grace'), 'the cause is the grace');
  assert(!grace.factors.includes('missed'), 'it is not reported as a late arrival at the stop');

  const next = computeArrivalWindow([graceRide, walkLeg('08:10', '08:13', [2, 4])], 480);
  eq(next.latest, null, 'the legs after it keep null');

  // The same leg without the grace keeps its bound.
  const { grace: _grace, ...plainRide } = graceRide;
  eq(computeArrivalWindow([plainRide], 480).latest, 490, 'a realtime leg without the grace has a bound');

  // The planner: the origin is at stop A. The bus was at A at 07:59:30.
  const trip = (realtimeArrival: number) => {
    const result = planItineraries({
      stops: [stop('A', 25.0, 121.5), stop('B', 25.01, 121.5)],
      patterns: [pattern({ id: 'bus:eta', stops: seq('A', 'B') })],
      origin: ORIGIN,
      destination: { lat: 25.01, lon: 121.5 },
      departMin: 480,
      nowMin: 480,
      maxTransfers: 0,
      realtimeDepartures: { 'bus:eta:A': realtimeArrival },
    });
    const itinerary = result.itineraries[0];
    assert(itinerary, 'an itinerary exists');
    return itinerary;
  };
  const late = trip(479.5);
  eq(rides(late)[0].grace, true, 'the leg used the grace');
  eq(late.total_min, 3, 'point estimate: a 3.3-minute ride with no wait');
  eq(late.total_min_range[0], 3, 'the optimistic end is the point arrival');
  eq(late.total_min_range[1], null, 'the conservative end is null');
  eq(late.arrival_time_range[1], null, 'no conservative arrival');
  assert(late.uncertainty_basis.includes('grace'), 'the basis names the grace');
  assert(late.uncertainty_basis.includes('null'), 'the basis says why the end is null');

  const onTime = trip(485);
  eq(rides(onTime)[0].grace, undefined, 'a bus that has not come has no grace note');
  eq(onTime.total_min_range.join(','), '8,9', 'the 08:05 bus + 3.3 minutes, with a bound');
});
