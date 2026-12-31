// planTransit tests with a stubbed `fetch`. They exercise the client code that
// joins the TDX feeds to the pure planner.
//
// Run them from supabase/functions/mcp-server (the directory with deno.json):
//   deno test --allow-env --allow-read ../_shared/
// tdx-client.ts reads environment variables when it loads, and the tests load
// it with a dynamic import, which needs read permission. Without the two
// permissions the tests are reported as ignored. No test here uses the network.

import {
  ESTIMATED_HEADWAY_WARNING,
  METRO_COVERAGE_WARNING,
  THSR_MIN_TRANSFER_MIN,
} from './transit-planner.ts';
import {
  TRTC_LINE_TRANSFERS,
  TRTC_LINES,
  TRTC_S2S_EDGES,
  TRTC_STATIONS,
  trtcStation,
} from './transit-planner.test-fixtures.ts';

const canLoadClient =
  Deno.permissions.querySync({ name: 'env' }).state === 'granted' &&
  Deno.permissions.querySync({ name: 'read' }).state === 'granted';
const clientTest = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, ignore: !canLoadClient, fn });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function eq<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// ---------------------------------------------------------------------------
// Fixture world
// ---------------------------------------------------------------------------

const zh = (name: string) => ({ Zh_tw: name, En: name });
const position = (lat: number, lon: number) => ({ PositionLat: lat, PositionLon: lon });

const THSR_STATIONS = [
  { StationID: '0990', StationName: zh('南港'), StationPosition: position(25.0531, 121.6068) },
  { StationID: '1000', StationName: zh('台北'), StationPosition: position(25.0478, 121.5171) },
  { StationID: '1010', StationName: zh('板橋'), StationPosition: position(25.0143, 121.4638) },
  { StationID: '1020', StationName: zh('桃園'), StationPosition: position(25.0129, 121.2149) },
  { StationID: '1040', StationName: zh('台中'), StationPosition: position(24.1121, 120.6156) },
  { StationID: '1070', StationName: zh('左營'), StationPosition: position(22.6873, 120.3086) },
];

const hhmm = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** A southbound train. `taipeiDep` is the departure minute at 台北. */
const thsrTrain = (trainNo: string, taipeiDep: number) => ({
  DailyTrainInfo: { TrainNo: trainNo },
  StopTimes: [
    { StationID: '0990', ArrivalTime: hhmm(taipeiDep - 9), DepartureTime: hhmm(taipeiDep - 9) },
    { StationID: '1000', ArrivalTime: hhmm(taipeiDep - 2), DepartureTime: hhmm(taipeiDep) },
    { StationID: '1010', ArrivalTime: hhmm(taipeiDep + 7), DepartureTime: hhmm(taipeiDep + 8) },
    { StationID: '1040', ArrivalTime: hhmm(taipeiDep + 50), DepartureTime: hhmm(taipeiDep + 52) },
    { StationID: '1070', ArrivalTime: hhmm(taipeiDep + 100), DepartureTime: hhmm(taipeiDep + 100) },
  ],
});
// 台北 departures: 08:05, 08:24, 08:31, 09:20.
const THSR_TRAINS = [
  thsrTrain('0603', 485),
  thsrTrain('0605', 504),
  thsrTrain('0609', 511),
  thsrTrain('0615', 560),
];

const busStop = (uid: string, name: string, lat: number, lon: number, stationId: string) => ({
  StopUID: uid,
  StopID: uid,
  StopName: zh(name),
  StopPosition: position(lat, lon),
  StationID: stationId,
});

const GONGGUAN = { lat: 25.0148, lon: 121.5342 };
const KEELUNG = { lat: 25.1317, lon: 121.7401 };

const BUS_STOPS: Record<string, unknown[]> = {
  Taipei: [
    busStop('TPE-A', '公館', 25.0147, 121.5343, '2001'),
    busStop('TPE-B', '台北車站', 25.0465, 121.518, '2002'),
  ],
  NewTaipei: [
    busStop('NTP-A', '福和橋', 25.01, 121.53, '3001'),
    busStop('NTP-B', '永和', 25.002, 121.515, '3002'),
  ],
  Keelung: [busStop('KEE-A', '基隆車站', 25.1316, 121.74, '4001')],
  // The InterCity feed reuses the StopUID text of a Taipei stop.
  InterCity: [
    busStop('TPE-A', '公館', 25.0149, 121.5341, '9001'),
    busStop('IC-B', '基隆車站', 25.1318, 121.7402, '9002'),
    busStop('IC-C', '台北轉運站', 25.047, 121.5172, '9003'),
  ],
};

const route = (name: string, direction: number, stopUids: string[]) => ({
  RouteUID: name,
  RouteName: zh(name),
  Direction: direction,
  Stops: stopUids.map((uid, index) => ({ StopUID: uid, StopID: uid, StopSequence: index + 1 })),
});

const BUS_ROUTES: Record<string, unknown[]> = {
  Taipei: [route('236', 0, ['TPE-A', 'TPE-B'])],
  NewTaipei: [route('綠13', 0, ['NTP-A', 'NTP-B'])],
  Keelung: [],
  InterCity: [
    route('9026', 0, ['TPE-A', 'IC-B']),
    route('9026', 1, ['IC-B', 'TPE-A']),
    route('1800', 1, ['IC-B', 'IC-C']),
  ],
};

// Two Circular-line stations. The planner must not ride this line.
const CIRCULAR = [
  { id: 'Y11', name: '板新', lat: 25.0144, lon: 121.4722 },
  { id: 'Y12', name: '板橋', lat: 25.0152, lon: 121.4647 },
  { id: 'Y16', name: '頭前庄', lat: 25.0397, lon: 121.4617 },
];
const METRO_STATIONS = [...TRTC_STATIONS, ...CIRCULAR].map((s) => ({
  StationID: s.id,
  StationName: zh(s.name),
  StationPosition: position(s.lat, s.lon),
}));
const METRO_STATION_OF_LINE = [
  ...TRTC_LINES,
  { lineId: 'Y', lineName: '環狀線', stationIds: CIRCULAR.map((s) => s.id) },
].map((line) => ({
  LineID: line.lineId,
  LineName: zh(line.lineName),
  Stations: line.stationIds.map((id, index) => ({ Sequence: index + 1, StationID: id })),
}));
const CIRCULAR_S2S_EDGES = [
  { from: 'Y11', to: 'Y12', minutes: 2 },
  { from: 'Y12', to: 'Y16', minutes: 6 },
];
// TDX shape: seconds, grouped by route.
const METRO_S2S = [{
  LineID: 'ALL',
  RouteID: 'ALL-1',
  TravelTimes: [...TRTC_S2S_EDGES, ...CIRCULAR_S2S_EDGES].map((edge, index) => ({
    Sequence: index + 1,
    FromStationID: edge.from,
    ToStationID: edge.to,
    RunTime: edge.minutes * 60 - 25,
    StopTime: 25,
  })),
}];
const METRO_TRANSFERS = TRTC_LINE_TRANSFERS.map((t) => ({
  FromStationID: t.from,
  ToStationID: t.to,
  TransferTime: t.minutes,
}));

const TRA_STATIONS = {
  Stations: [
    { StationID: '1000', StationName: zh('臺北'), StationPosition: position(25.0478, 121.517) },
    { StationID: '0900', StationName: zh('基隆'), StationPosition: position(25.1319, 121.7399) },
  ],
};

/** A 區間 train 臺北→基隆 in TDX v3 DailyTrainTimetable format. */
const traTrainV3 = (trainNo: string, taipeiDep: number) => ({
  TrainInfo: { TrainNo: trainNo, Direction: 1, TrainTypeName: zh('區間'), TripLine: 0 },
  StopTimes: [
    { StopSequence: 1, StationID: '1000', ArrivalTime: hhmm(taipeiDep - 1), DepartureTime: hhmm(taipeiDep) },
    { StopSequence: 2, StationID: '0900', ArrivalTime: hhmm(taipeiDep + 45), DepartureTime: hhmm(taipeiDep + 45) },
  ],
});
// 臺北 departures: 08:20, 08:40, 09:00.
const TRA_TRAINS_V3 = {
  TrainTimetables: [traTrainV3('1150', 500), traTrainV3('1154', 520), traTrainV3('1158', 540)],
};

interface World {
  /** URL fragments that return HTTP 500 (or failStatus). */
  fail: string[];
  failStatus?: number;
  busEta: Record<string, unknown[]>;
  metroLive: unknown[];
  metroStationOfLine: unknown[];
  traTrains: unknown;
  busRoutes: Record<string, unknown[]>;
  /** THSR timetable. The default is THSR_TRAINS. */
  thsrTrains?: unknown[];
  requested: string[];
}

function respond(world: World, url: string): unknown | undefined {
  const scopeOf = (prefix: string): string | undefined => {
    if (url.includes(`${prefix}/InterCity`)) return 'InterCity';
    const match = url.match(new RegExp(`${prefix}/City/([A-Za-z]+)`));
    return match ? match[1] : undefined;
  };
  if (url.includes('/protocol/openid-connect/token')) return { access_token: 'test', expires_in: 3600 };
  if (url.includes('Rail/THSR/Station')) return THSR_STATIONS;
  if (url.includes('Rail/THSR/DailyTimetable')) return world.thsrTrains ?? THSR_TRAINS;
  if (url.includes('Rail/THSR/AvailableSeatStatus')) return [];
  if (url.includes('Bus/StopOfRoute')) return world.busRoutes[scopeOf('Bus/StopOfRoute')!];
  if (url.includes('Bus/Stop/')) return BUS_STOPS[scopeOf('Bus/Stop')!];
  if (url.includes('Bus/EstimatedTimeOfArrival')) {
    return world.busEta[scopeOf('Bus/EstimatedTimeOfArrival')!] || [];
  }
  if (url.includes('Rail/Metro/StationOfLine')) return world.metroStationOfLine;
  if (url.includes('Rail/Metro/S2STravelTime')) return METRO_S2S;
  if (url.includes('Rail/Metro/LineTransfer')) return METRO_TRANSFERS;
  if (url.includes('Rail/Metro/LiveBoard')) return world.metroLive;
  if (url.includes('Rail/Metro/Station/')) return METRO_STATIONS;
  if (url.includes('Rail/TRA/Station')) return TRA_STATIONS;
  if (url.includes('v3/Rail/TRA/DailyTrainTimetable/TrainDate/')) return world.traTrains;
  return undefined;
}

/** Run `fn` with `fetch` and the clock replaced. `nowIso` is Asia/Taipei. */
async function withWorld<T>(
  nowIso: string,
  setup: Partial<World>,
  fn: (world: World) => Promise<T>
): Promise<T> {
  const world: World = {
    fail: [],
    busEta: {},
    metroLive: [],
    metroStationOfLine: METRO_STATION_OF_LINE,
    traTrains: TRA_TRAINS_V3,
    busRoutes: BUS_ROUTES,
    requested: [],
    ...setup,
  };
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const nowMs = Date.parse(`${nowIso}+08:00`);
  Date.now = () => nowMs;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    world.requested.push(url);
    if (world.fail.some((fragment) => url.includes(fragment))) {
      return Promise.resolve(new Response('upstream error', { status: world.failStatus ?? 500 }));
    }
    const body = respond(world, url);
    if (body === undefined) return Promise.resolve(new Response('not found', { status: 404 }));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as typeof fetch;
  try {
    return await fn(world);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
}

// deno-lint-ignore no-explicit-any
type Payload = any;

// The specifier is a variable on purpose. A literal makes `deno test` load and
// type-check tdx-client.ts even when these tests are ignored, and that fails
// outside supabase/functions/mcp-server (the directory with deno.json).
const CLIENT_MODULE = './tdx-client.ts';

async function plan(params: Record<string, unknown>): Promise<Payload> {
  const { TdxApiClient } = await import(CLIENT_MODULE);
  const client = new TdxApiClient('client-id:client-secret');
  // deno-lint-ignore no-explicit-any
  return await client.planTransit(params as any);
}

const at = (id: string) => {
  const s = trtcStation(id);
  return { lat: s.lat, lon: s.lon, name: s.name };
};
// deno-lint-ignore no-explicit-any
const rides = (itinerary: any) => itinerary.legs.filter((leg: any) => leg.type === 'ride');
const clock = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** No leg goes back in time and no wait is negative. */
// deno-lint-ignore no-explicit-any
function assertTimeOrder(itinerary: any, label: string): void {
  let previous: number | undefined;
  for (const leg of itinerary.legs) {
    const depart = clock(leg.depart);
    const arrive = clock(leg.arrive);
    assert(arrive >= depart, `${label}: ${leg.depart}→${leg.arrive} goes back in time`);
    if (previous !== undefined) {
      assert(depart >= previous, `${label}: departs ${leg.depart} before the previous leg arrives`);
    }
    assert((leg.wait_min ?? 0) >= 0, `${label}: negative wait`);
    previous = arrive;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

clientTest('planTransit: 蘆洲→輔大 changes at 大橋頭, with honest headway warnings', async () => {
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({ origin: at('O54'), destination: at('O19'), departAt: '2026-03-10T08:00' })
  );
  eq(payload.reason, undefined, 'no failure reason');
  const legs = rides(payload.itineraries[0]);
  eq(legs.length, 2, 'two rides');
  eq(legs[0].to.name, '大橋頭', 'changes at 大橋頭');
  eq(legs[1].to.name, '輔大', 'arrives at 輔大');
  eq(legs[0].routeName, 'O中和新蘆線', 'line name from the table');
  eq(legs[0].ride_min, 11, 'S2S seconds are read as minutes');
  eq(legs[0].time_source, 'estimated', 'headway wait makes the leg estimated');
  eq(legs[0].scheduled_ride, true, 'S2S ride time is noted');
  eq(legs[0].estimated_headway_min, 4, 'estimated headway is reported');
  assert(payload.warnings.includes(ESTIMATED_HEADWAY_WARNING), 'estimated headway warning');
  assert(payload.warnings.includes(METRO_COVERAGE_WARNING), 'metro coverage warning');
  // The fixture has no Keelung bus route. An empty feed is reported.
  assert(
    payload.warnings.some((w: string) => w.includes('Keelung') && w.includes('資料為空')),
    'an empty bus route feed is reported'
  );
  assertTimeOrder(payload.itineraries[0], '蘆洲→輔大');
});

clientTest('planTransit: 台北車站→淡水 is a through ride with max_transfers=0', async () => {
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({
      origin: at('R10'),
      destination: at('R28'),
      departAt: '2026-03-10T08:00',
      maxTransfers: 0,
    })
  );
  eq(payload.reason, undefined, 'no failure reason');
  const best = payload.itineraries[0];
  assert(best, 'an itinerary exists with max_transfers=0');
  eq(best.transfers, 0, 'no transfer');
  const legs = rides(best);
  eq(legs.length, 1, 'one ride');
  eq(legs[0].mode, 'metro', 'the ride is a metro ride');
  eq(legs[0].to.name, '淡水', 'the ride ends at 淡水');
  assertTimeOrder(best, '台北車站→淡水');
});

clientTest('planTransit: 蘆洲→新店 has an itinerary with the default max_transfers', async () => {
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({ origin: at('O54'), destination: at('G01'), departAt: '2026-03-10T08:00' })
  );
  eq(payload.reason, undefined, 'no failure reason');
  const best = payload.itineraries[0];
  assert(best, 'an itinerary exists with the default max_transfers');
  assert(best.transfers <= 2, `transfers ${best.transfers} are inside the default limit`);
  eq(rides(best).at(-1).to.name, '新店', 'the last ride ends at 新店');
  assertTimeOrder(best, '蘆洲→新店');
});

clientTest('planTransit: the Circular line is not ridden', async () => {
  // 頭前庄 (Y16 / O17) to 板橋 (Y12): the direct ride is the Circular line.
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({
      origin: { lat: 25.0397, lon: 121.4617, name: '頭前庄' },
      destination: { lat: 25.0152, lon: 121.4647, name: '板橋' },
      departAt: '2026-03-10T08:00',
    })
  );
  for (const itinerary of payload.itineraries) {
    assert(
      !rides(itinerary).some((leg: Payload) => String(leg.routeName).includes('環狀')),
      'no ride on the Circular line'
    );
  }
  eq(payload.itineraries.length, 0, 'no itinerary: only the Circular line joins these stations');
  assert(payload.warnings.includes(METRO_COVERAGE_WARNING), 'coverage warning says so');
});

clientTest('planTransit: S2S failure gives a warning and no invented metro ride', async () => {
  const payload = await withWorld('2026-03-10T08:00', { fail: ['S2STravelTime'] }, () =>
    plan({ origin: at('O54'), destination: at('O19'), departAt: '2026-03-10T08:00' })
  );
  eq(payload.itineraries.length, 0, 'no itinerary');
  eq(payload.reason, 'no_route', 'reason is no_route');
  assert(
    payload.warnings.some((w: string) => w.includes('S2S') && w.includes('不提供捷運乘車')),
    'warning says there is no metro ride'
  );

  // 公館 has buses and an intercity stop. They do not go to 蘆洲, and that is
  // no_route, not no_service: nothing is out of service at 08:00.
  const fromGongguan = await withWorld('2026-03-10T08:00', { fail: ['S2STravelTime'] }, () =>
    plan({ origin: GONGGUAN, destination: at('O54'), departAt: '2026-03-10T08:00' })
  );
  eq(fromGongguan.itineraries.length, 0, 'no itinerary from 公館 to 蘆洲');
  eq(fromGongguan.reason, 'no_route', 'reason is no_route with other modes near the origin');
  assert(
    !fromGongguan.warnings.some((w: string) => w.includes('已過末班')),
    'no "last service has passed" warning at 08:00'
  );
});

clientTest('planTransit: an empty TRA timetable is reported', async () => {
  const payload = await withWorld('2026-03-10T08:00', { traTrains: [] }, () =>
    plan({ origin: at('R10'), destination: at('R28'), departAt: '2026-03-10T08:00' })
  );
  assert(payload.itineraries.length >= 1, 'the metro still works');
  assert(
    payload.warnings.some((w: string) => w.includes('台鐵') && w.includes('沒有可用班次')),
    'the warning names the empty TRA timetable'
  );
});

clientTest('planTransit: 02:30 and 00:29 台北車站→淡水 are no_service', async () => {
  for (const time of ['02:30', '00:29']) {
    const iso = `2026-03-10T${time}`;
    const payload = await withWorld(iso, {}, () =>
      plan({ origin: at('R10'), destination: at('R28'), departAt: iso })
    );
    eq(payload.itineraries.length, 0, `${time}: no itinerary`);
    eq(payload.reason, 'no_service', `${time}: reason is no_service`);
  }
  const day = await withWorld('2026-03-10T08:00', {}, () =>
    plan({ origin: at('R10'), destination: at('R28'), departAt: '2026-03-10T08:00' })
  );
  eq(rides(day.itineraries[0]).map((leg: Payload) => leg.to.name).join('>'), '淡水', '08:00 works');
});

clientTest('planTransit: InterCity 9026 first boarding uses realtime ETA', async () => {
  const eta = (direction: number, seconds: number) => ({
    RouteName: zh('9026'),
    Direction: direction,
    StopUID: 'TPE-A',
    StopID: 'TPE-A',
    StopName: zh('公館'),
    EstimateTime: seconds,
    StopStatus: 0,
    UpdateTime: '2026-03-10T08:00:00+08:00',
  });
  const request = { origin: GONGGUAN, destination: KEELUNG, departAt: '2026-03-10T08:00' };

  let requested: string[] = [];
  const live = await withWorld(
    '2026-03-10T08:00',
    { busEta: { InterCity: [eta(0, 240), eta(1, 60)] } },
    (world) => {
      requested = world.requested;
      return plan(request);
    }
  );
  const first = rides(live.itineraries[0])[0];
  eq(first.routeName, '9026', 'rides 9026');
  eq(first.mode, 'intercity_bus', 'intercity mode');
  eq(first.direction, 'outbound', 'outbound pattern');
  eq(first.time_source, 'realtime', 'first boarding is realtime');
  eq(first.wait_min, 4, 'the outbound ETA is used, not the 1-minute inbound ETA');
  eq(first.estimated_headway_min, undefined, 'no estimated headway on a realtime wait');

  const etaUrls = requested.filter((url) => url.includes('EstimatedTimeOfArrival'));
  for (const scope of ['/InterCity', '/City/Taipei', '/City/NewTaipei']) {
    assert(etaUrls.some((url) => url.includes(scope)), `ETA query covers ${scope}`);
  }
  assert(!etaUrls.some((url) => url.includes('/City/Keelung')), 'no ETA query for a city out of reach');

  const noEta = await withWorld('2026-03-10T08:00', {}, () => plan(request));
  const estimated = rides(noEta.itineraries[0])[0];
  eq(estimated.time_source, 'estimated', 'without ETA the wait is estimated');
  eq(estimated.estimated_headway_min, 30, 'intercity estimated headway');
});

clientTest('planTransit: THSR connection keeps the time order and counts transfers', async () => {
  const thsr = (origin: unknown, extra: Record<string, unknown> = {}) =>
    withWorld('2026-03-10T08:00', {}, () =>
      plan({ origin, destination: { text: '高鐵台中站' }, departAt: '2026-03-10T08:00', ...extra })
    );

  // 台北車站 is a short walk from the THSR station. The 08:05 train is too soon.
  const walkIn = await thsr(at('R10'), { maxTransfers: 0 });
  const best = walkIn.itineraries[0];
  assert(best, 'walk + THSR exists with max_transfers=0');
  const train = best.legs[best.legs.length - 1];
  eq(train.mode, 'thsr', 'last leg is THSR');
  eq(train.train_no, '0605', 'the 08:24 train, not the 08:05 train');
  assert(train.wait_min >= THSR_MIN_TRANSFER_MIN, `wait ${train.wait_min} is at least 10 minutes`);
  eq(best.transfers, 0, 'walk + THSR is zero transfers');
  for (const itinerary of walkIn.itineraries) assertTimeOrder(itinerary, 'walk + THSR');

  // 公館 needs a feeder ride.
  const twoTransfers = await thsr(GONGGUAN, { maxTransfers: 2 });
  assert(twoTransfers.itineraries.length >= 1, 'feeder + THSR exists with max_transfers=2');
  for (const itinerary of twoTransfers.itineraries) {
    assertTimeOrder(itinerary, 'feeder + THSR');
    assert(itinerary.transfers <= 2, 'transfers include the THSR ride');
    eq(itinerary.transfers, rides(itinerary).length - 1, 'transfers = rides - 1');
    const last = itinerary.legs[itinerary.legs.length - 1];
    assert(last.wait_min >= THSR_MIN_TRANSFER_MIN, 'THSR wait is at least 10 minutes');
  }

  const oneTransfer = await thsr(GONGGUAN, { maxTransfers: 1 });
  assert(oneTransfer.itineraries.length >= 1, 'a one-ride feeder + THSR exists');
  for (const itinerary of oneTransfer.itineraries) {
    eq(rides(itinerary).length, 2, 'one feeder ride and the THSR ride');
  }

  const zero = await thsr(GONGGUAN, { maxTransfers: 0 });
  eq(zero.itineraries.length, 0, 'max_transfers=0 gives no feeder ride + THSR');
  eq(zero.reason, 'no_route', 'reason is no_route');
});

clientTest('planTransit: no THSR train in reach is no_service', async () => {
  const payload = await withWorld('2026-03-10T10:00', {}, () =>
    plan({
      origin: at('R10'),
      destination: { text: '高鐵台中站' },
      departAt: '2026-03-10T10:00',
    })
  );
  eq(payload.itineraries.length, 0, 'no itinerary after the last train');
  eq(payload.reason, 'no_service', 'reason is no_service');
});

clientTest('planTransit: a booked train that the feeder misses is not combined', async () => {
  const booked = (trainNo: string) =>
    withWorld('2026-03-10T08:00', {}, () =>
      plan({
        origin: GONGGUAN,
        destination: { text: '高鐵台中站' },
        departAt: '2026-03-10T08:00',
        bookedThsr: { train_no: trainNo, date: '2026-03-10', from_station: '台北', to_station: '台中' },
      })
    );

  // The 08:05 train leaves before a feeder from 公館 can arrive.
  const missed = await booked('0603');
  const check = missed.booked_thsr_check;
  eq(check.risk_level, 'at_risk', 'risk is at_risk');
  assert(check.buffer_min < THSR_MIN_TRANSFER_MIN, 'buffer is under the minimum');
  assert(missed.itineraries.length >= 1, 'the feeder is still listed');
  for (const itinerary of missed.itineraries) {
    assert(!itinerary.legs.some((leg: Payload) => leg.mode === 'thsr'), 'no THSR leg on a missed train');
    assertTimeOrder(itinerary, 'missed booked train');
  }
  // The feeder arrives at 08:19. The 08:24 train is too soon to be suggested.
  const feederArrival = clock(check.feeder_arrival_time);
  eq(check.feeder_arrival_time, '08:19', 'feeder arrival');
  eq(
    check.alternative_trains.map((t: Payload) => t.train_no).join(','),
    '0609,0615',
    'only trains at least 10 minutes after the feeder arrival are suggested'
  );
  for (const alternative of check.alternative_trains) {
    assert(
      clock(alternative.departure_time) - feederArrival >= THSR_MIN_TRANSFER_MIN,
      `alternative ${alternative.train_no} leaves at least 10 minutes after the feeder arrives`
    );
  }
  assert(check.suggested_action.includes(check.alternative_trains[0].train_no), 'action names a train');

  // The 09:20 train is reachable.
  const made = await booked('0615');
  assert(made.itineraries.length >= 1, 'feeder + booked train exists');
  for (const itinerary of made.itineraries) {
    const last = itinerary.legs[itinerary.legs.length - 1];
    eq(last.train_no, '0615', 'the booked train');
    assert(last.wait_min >= THSR_MIN_TRANSFER_MIN, 'wait is at least 10 minutes');
    assertTimeOrder(itinerary, 'booked train');
  }
});

clientTest('planTransit: metro live board uses the terminal and ignores non-arrivals', async () => {
  const live = (destinationId: string, estimate: number | null, status = 0) => ({
    LineID: 'R',
    StationID: 'R10',
    DestinationStationID: destinationId,
    EstimateTime: estimate,
    ServiceStatus: status,
    UpdateTime: '2026-03-10T08:00:00+08:00',
  });
  const day = await withWorld(
    '2026-03-10T08:00',
    { metroLive: [live('R22', 1), live('R28', 8), live('R28', null), live('R28', 0, 3)] },
    () => plan({ origin: at('R10'), destination: at('R28'), departAt: '2026-03-10T08:00' })
  );
  // The 北投 train comes first, but it does not get to 淡水. A ride on it and
  // a change to the next train is not faster than the 淡水 train itself.
  const legs = rides(day.itineraries[0]);
  eq(legs.length, 1, 'one through ride');
  eq(legs[0].to.name, '淡水', 'the ride ends at 淡水');
  eq(legs[0].time_source, 'realtime', 'the ride uses the live board');
  eq(legs[0].wait_min, 8, 'the rider waits for the 淡水 train, not the 北投 train');
  eq(day.itineraries[0].total_min, 8 + 36, 'the wait for the 淡水 train + S2S time');

  const toBeitou = await withWorld(
    '2026-03-10T08:00',
    { metroLive: [live('R22', 1), live('R28', 8)] },
    () => plan({ origin: at('R10'), destination: at('R22'), departAt: '2026-03-10T08:00' })
  );
  eq(rides(toBeitou.itineraries[0])[0].wait_min, 1, 'the 北投 train serves 台北車站→北投');

  // One ride to 劍潭 at night proves that a null estimate is not read as
  // "arriving now".
  const night = await withWorld(
    '2026-03-10T02:30',
    { metroLive: [live('R28', null, 0), live('R28', null, 4), live('R28', 2, 3)] },
    () => plan({ origin: at('R10'), destination: at('R15'), departAt: '2026-03-10T02:30' })
  );
  eq(night.itineraries.length, 0, 'no itinerary at 02:30');
  eq(night.reason, 'no_service', 'reason is no_service');
});

clientTest('planTransit: a route whose last bus has passed is not ridden', async () => {
  const lastBusPassed = {
    RouteName: zh('236'),
    Direction: 0,
    StopUID: 'TPE-A',
    StopID: 'TPE-A',
    StopName: zh('公館'),
    StopStatus: 3,
  };
  const request = { origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' };
  const usesRoute = (payload: Payload) =>
    payload.itineraries.some((it: Payload) => rides(it).some((leg: Payload) => leg.routeName === '236'));

  const open = await withWorld('2026-03-10T08:00', {}, () => plan(request));
  assert(usesRoute(open), 'route 236 is an option when it runs');

  const closed = await withWorld('2026-03-10T08:00', { busEta: { Taipei: [lastBusPassed] } }, () =>
    plan(request)
  );
  assert(closed.itineraries.length >= 1, 'the metro option is still there');
  assert(!usesRoute(closed), 'route 236 is not ridden after its last bus');
  assert(
    closed.warnings.some((w: string) => w.includes('236') && w.includes('末班車已過')),
    'the warning names the route'
  );
});

clientTest('planTransit: realtime data is not used for a departure more than 30 minutes away', async () => {
  const eta = {
    RouteName: zh('9026'),
    Direction: 0,
    StopUID: 'TPE-A',
    StopID: 'TPE-A',
    StopName: zh('公館'),
    EstimateTime: 240,
    StopStatus: 0,
  };
  const payload = await withWorld('2026-03-10T08:00', { busEta: { InterCity: [eta] } }, () =>
    plan({ origin: GONGGUAN, destination: KEELUNG, departAt: '2026-03-10T10:00' })
  );
  const first = rides(payload.itineraries[0])[0];
  eq(first.routeName, '9026', 'rides 9026');
  eq(first.time_source, 'estimated', 'the wait is estimated, not realtime');
  assert(payload.warnings.some((w: string) => w.includes('超過 30 分鐘')), 'the warning says why');
});

clientTest('planTransit: an ETA inside the 1-minute grace is realtime with a grace note', async () => {
  const eta = {
    RouteName: zh('9026'),
    Direction: 0,
    StopUID: 'TPE-A',
    StopID: 'TPE-A',
    StopName: zh('公館'),
    EstimateTime: 0,
    StopStatus: 0,
  };
  const payload = await withWorld('2026-03-10T08:00', { busEta: { InterCity: [eta] } }, () =>
    plan({ origin: GONGGUAN, destination: KEELUNG, departAt: '2026-03-10T08:00' })
  );
  const first = rides(payload.itineraries[0])[0];
  eq(first.time_source, 'realtime', 'the bus at the stop now is realtime');
  eq(first.grace, true, 'the leg has the grace note');
  assert(payload.warnings.some((w: string) => w.includes('grace')), 'the warning explains the grace');
});

clientTest('planTransit: TRA uses the timetable and one family for the same service', async () => {
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({
      origin: { lat: 25.0478, lon: 121.517, name: '臺北車站' },
      destination: KEELUNG,
      departAt: '2026-03-10T08:00',
    })
  );
  const first = rides(payload.itineraries[0])[0];
  eq(first.mode, 'tra', 'the first option is TRA');
  eq(first.routeName, '台鐵 1150', 'the 08:20 train');
  eq(first.depart, '08:20', 'scheduled departure');
  eq(first.arrive, '09:05', 'scheduled arrival');
  eq(first.time_source, 'scheduled', 'scheduled source');
  eq(first.family, 'tra:type:區間:1', 'family is train type + direction');
  eq(
    payload.itineraries.filter((it: Payload) => rides(it)[0].mode === 'tra').length,
    1,
    'the 08:40 and 09:00 trains of the same family are not listed as alternatives'
  );
});

clientTest('planTransit: a TRA-only trip at night is no_service, not no_route', async () => {
  // 臺北→基隆 with no bus route: only TRA goes there. The first train is 08:20.
  const noBuses = { Taipei: [], NewTaipei: [], Keelung: [], InterCity: [] };
  // 12:00 is after the last train of the fixture (09:00): the line still exists.
  for (const time of ['02:30', '00:29', '12:00']) {
    const iso = `2026-03-10T${time}`;
    const payload = await withWorld(iso, { busRoutes: noBuses }, () =>
      plan({ origin: { lat: 25.0478, lon: 121.517, name: '臺北車站' }, destination: KEELUNG, departAt: iso })
    );
    eq(payload.itineraries.length, 0, `${time}: no itinerary`);
    eq(payload.reason, 'no_service', `${time}: the line has trains at other times, so the reason is no_service`);
  }
});

clientTest('planTransit: a feeder with a long estimated headway lowers the booked-train rating', async () => {
  const payload = await withWorld('2026-03-10T08:00', {}, () =>
    plan({
      origin: KEELUNG,
      destination: { text: '高鐵台中站' },
      departAt: '2026-03-10T08:00',
      bookedThsr: { train_no: '0615', date: '2026-03-10', from_station: '台北', to_station: '台中' },
    })
  );
  const feeder = rides(payload.itineraries[0])[0];
  eq(feeder.routeName, '1800', 'the feeder is the intercity bus');
  eq(feeder.estimated_headway_min, 30, 'with a 30-minute estimated headway');
  const check = payload.booked_thsr_check;
  assert(check.buffer_min >= 20, `the buffer of ${check.buffer_min} minutes is "ok" by itself`);
  // The conservative end has the full 30-minute wait, not the 15 minutes of the point estimate.
  const [conservativeBuffer, optimisticBuffer] = check.buffer_min_range;
  assert(
    conservativeBuffer >= 10 && conservativeBuffer < 20,
    `the conservative buffer of ${conservativeBuffer} minutes is "tight"`
  );
  assert(check.buffer_min - conservativeBuffer >= 10, 'the conservative end has a longer wait than the point estimate');
  assert(optimisticBuffer - check.buffer_min >= 10, 'the optimistic end has a shorter wait than the point estimate');
  eq(check.risk_level, 'tight', 'the rating comes from the conservative end, with one downgrade only');
  assert(check.suggested_action.includes('不確定'), 'the action says that the arrival is not certain');
  eq(check.feeder_arrival_time_range.length, 2, 'the check has the feeder arrival range');
  assert(payload.warnings.some((w: string) => w.includes('班距估算')), 'the warning says why');
  // The conservative feeder arrival still keeps the 10-minute minimum of the train.
  const combined = payload.itineraries[0];
  eq(combined.total_min_range[1], combined.total_min, 'the THSR arrival is the conservative end');
  assert(combined.uncertainty_basis.includes('高鐵'), 'the basis names the THSR rule');
});

clientTest('planTransit: the booked-train check uses the feeder with the largest conservative buffer', async () => {
  // The metro feeder is the fastest: it arrives at 08:19. It has two estimated
  // waits, so its conservative arrival is 08:24.
  // Bus 236 has a realtime ETA of 3 min 50 s at 公館. Its point arrival is
  // 08:20, and its conservative arrival is 08:21.
  // The booked train leaves at 08:31.
  const payload = await withWorld(
    '2026-03-10T08:00',
    {
      busEta: {
        Taipei: [{
          RouteName: zh('236'),
          Direction: 0,
          StopUID: 'TPE-A',
          StopID: 'TPE-A',
          StopName: zh('公館'),
          EstimateTime: 230,
          StopStatus: 0,
          UpdateTime: '2026-03-10T08:00:00+08:00',
        }],
      },
    },
    () =>
      plan({
        origin: GONGGUAN,
        destination: { text: '高鐵台中站' },
        departAt: '2026-03-10T08:00',
        bookedThsr: { train_no: '0609', date: '2026-03-10', from_station: '台北', to_station: '台中' },
      })
  );
  eq(rides(payload.itineraries[0])[0].mode, 'metro', 'the itineraries keep the point order: the metro is first');
  const busFeeder = payload.itineraries.find((itinerary: Payload) => rides(itinerary)[0].routeName === '236');
  assert(busFeeder, 'the 236 feeder is an alternative');
  eq(rides(busFeeder)[0].time_source, 'realtime', 'with its realtime ETA');

  const check = payload.booked_thsr_check;
  eq(check.feeder_arrival_time, '08:20', 'the check uses the 236 feeder, not the 08:19 metro feeder');
  const [conservativeBuffer] = check.buffer_min_range;
  assert(conservativeBuffer >= 10, `the conservative buffer is ${conservativeBuffer} minutes`);
  // The metro feeder has a conservative buffer of 7 minutes, which is at_risk.
  eq(check.risk_level, 'tight', 'the rating is the rating of the 236 feeder');
  assert(
    payload.warnings.some((w: string) => w.includes('保守抵達最早') && w.includes('236')),
    'a warning names the feeder of the check'
  );
});

clientTest('planTransit: the booked-train check uses a feeder that is in the THSR itineraries', async () => {
  // Bus 236 is at 公館 now. The planner boards it inside the 1-minute grace,
  // and its point arrival at the THSR station is about 08:16. The conservative
  // end of a grace leg is null.
  // The metro feeder arrives at 08:19, and its conservative arrival has a bound.
  // The booked train leaves at 08:27. The 236 feeder keeps the 10-minute
  // minimum and the metro feeder does not, so only 236 + THSR is an itinerary.
  // A check that prefers a feeder with a bound uses the metro feeder: it then
  // describes a feeder that is not in the itineraries.
  const payload = await withWorld(
    '2026-03-10T08:00',
    {
      thsrTrains: [...THSR_TRAINS, thsrTrain('0607', 507)],
      busEta: {
        Taipei: [{
          RouteName: zh('236'),
          Direction: 0,
          StopUID: 'TPE-A',
          StopID: 'TPE-A',
          StopName: zh('公館'),
          EstimateTime: 0,
          StopStatus: 0,
          UpdateTime: '2026-03-10T08:00:00+08:00',
        }],
      },
    },
    () =>
      plan({
        origin: GONGGUAN,
        destination: { text: '高鐵台中站' },
        departAt: '2026-03-10T08:00',
        bookedThsr: { train_no: '0607', date: '2026-03-10', from_station: '台北', to_station: '台中' },
      })
  );
  assert(payload.itineraries.length >= 1, 'a feeder + booked train exists');
  for (const itinerary of payload.itineraries) {
    const last = itinerary.legs[itinerary.legs.length - 1];
    eq(last.train_no, '0607', 'each itinerary ends with the booked train');
    assert(rides(itinerary)[0].mode !== 'metro', 'the 08:19 metro feeder is too late for the 08:27 train');
  }
  const busItinerary = payload.itineraries.find((itinerary: Payload) => rides(itinerary)[0].routeName === '236');
  assert(busItinerary, 'the 236 feeder connects to the booked train');
  eq(rides(busItinerary)[0].grace, true, 'the 236 leg used the grace');
  const thsrLeg = busItinerary.legs[busItinerary.legs.length - 1];
  const feederEnd = busItinerary.legs[busItinerary.legs.length - 2];

  const check = payload.booked_thsr_check;
  eq(check.feeder_arrival_time, feederEnd.arrive, 'the check uses the 236 feeder, which is in the itineraries');
  assert(check.feeder_arrival_time !== '08:19', 'the check does not use the metro feeder');
  eq(check.buffer_min, thsrLeg.wait_min, 'the buffer of the check is the THSR wait of that itinerary');
  assert(check.buffer_min >= THSR_MIN_TRANSFER_MIN, `the buffer of ${check.buffer_min} minutes connects`);
  eq(check.buffer_min_range[0], null, 'a grace leg has no conservative bound: null is at index 0');
  eq(check.buffer_min_range[1] >= check.buffer_min, true, 'the optimistic buffer is at index 1');
  eq(check.risk_level, 'at_risk', 'no conservative bound is at_risk');
  assert(!check.suggested_action.includes('已錯過'), 'the check does not say that the train is missed');
  eq(check.alternative_trains, undefined, 'no other train is suggested when an itinerary connects');
});

clientTest('planTransit: the other trains start from the earliest point arrival of the feeders', async () => {
  // The booked train leaves at 08:24. Bus 236 (grace, point arrival about
  // 08:16) and the metro (08:19) are less than 10 minutes before it, so no
  // feeder connects. The check can use the metro feeder, which has a
  // conservative bound. The 08:27 train is 10 minutes or more after the 236
  // arrival and less than 10 minutes after the metro arrival: it is in the
  // list only when the list starts from the fastest feeder.
  const payload = await withWorld(
    '2026-03-10T08:00',
    {
      thsrTrains: [...THSR_TRAINS, thsrTrain('0607', 507)],
      busEta: {
        Taipei: [{
          RouteName: zh('236'),
          Direction: 0,
          StopUID: 'TPE-A',
          StopID: 'TPE-A',
          StopName: zh('公館'),
          EstimateTime: 0,
          StopStatus: 0,
          UpdateTime: '2026-03-10T08:00:00+08:00',
        }],
      },
    },
    () =>
      plan({
        origin: GONGGUAN,
        destination: { text: '高鐵台中站' },
        departAt: '2026-03-10T08:00',
        bookedThsr: { train_no: '0605', date: '2026-03-10', from_station: '台北', to_station: '台中' },
      })
  );
  assert(payload.itineraries.length >= 2, 'the 236 feeder and the metro feeder are listed');
  for (const itinerary of payload.itineraries) {
    assert(!itinerary.legs.some((leg: Payload) => leg.mode === 'thsr'), 'no feeder connects to the 08:24 train');
  }
  const earliestArrival = Math.min(
    ...payload.itineraries.map((itinerary: Payload) => clock(itinerary.legs[itinerary.legs.length - 1].arrive))
  );
  assert(earliestArrival < clock('08:19'), 'the 236 feeder arrives before the 08:19 metro feeder');

  const check = payload.booked_thsr_check;
  eq(check.risk_level, 'at_risk', 'risk is at_risk');
  assert(check.buffer_min < THSR_MIN_TRANSFER_MIN, 'the buffer of the check is under the minimum');
  eq(
    check.alternative_trains.map((t: Payload) => t.train_no).sort().join(','),
    '0607,0609,0615',
    'the 08:27 train is in the list'
  );
  for (const alternative of check.alternative_trains) {
    assert(
      clock(alternative.departure_time) - earliestArrival >= THSR_MIN_TRANSFER_MIN,
      `alternative ${alternative.train_no} leaves at least 10 minutes after the fastest feeder arrives`
    );
  }
  assert(check.suggested_action.includes('0607'), 'the action names the 08:27 train');
  assert(check.suggested_action.includes('單點最快'), 'the action says which arrival the list starts from');
});

// ---------------------------------------------------------------------------
// AGY review fixes integration tests
// ---------------------------------------------------------------------------

clientTest('planTransit: TRA uses v3 DailyTrainTimetable and reads both TrainInfo and DailyTrainInfo', async () => {
  let requested: string[] = [];
  const v3Payload = await withWorld('2026-03-10T08:00', {}, (world) => {
    requested = world.requested;
    return plan({
      origin: { lat: 25.0478, lon: 121.517, name: '臺北車站' },
      destination: KEELUNG,
      departAt: '2026-03-10T08:00',
    });
  });
  assert(
    requested.some((u) => u.includes('/v3/Rail/TRA/DailyTrainTimetable/TrainDate/2026-03-10')),
    'requests v3 DailyTrainTimetable endpoint'
  );
  assert(
    !requested.some((u) => u.includes('/v2/Rail/TRA/DailyTimetable')),
    'does not call legacy v2 TRA timetable endpoint'
  );
  eq(rides(v3Payload.itineraries[0])[0].routeName, '台鐵 1150', 'parses v3 TrainInfo.TrainNo');

  // Legacy DailyTrainInfo.TrainNo shape is also accepted.
  const legacyTra = [
    {
      DailyTrainInfo: { TrainNo: '1162', Direction: 1, TrainTypeName: zh('區間'), TripLine: 0 },
      StopTimes: [
        { StopSequence: 1, StationID: '1000', ArrivalTime: '08:19', DepartureTime: '08:20' },
        { StopSequence: 2, StationID: '0900', ArrivalTime: '09:05', DepartureTime: '09:05' },
      ],
    },
  ];
  const legacyPayload = await withWorld('2026-03-10T08:00', { traTrains: legacyTra }, () =>
    plan({
      origin: { lat: 25.0478, lon: 121.517, name: '臺北車站' },
      destination: KEELUNG,
      departAt: '2026-03-10T08:00',
    })
  );
  eq(rides(legacyPayload.itineraries[0])[0].routeName, '台鐵 1162', 'parses legacy DailyTrainInfo.TrainNo');
});

clientTest('planTransit: TRTC StationOfLine split by LineNo merges by LineID without collision', async () => {
  const orange = TRTC_LINES.find((l) => l.lineId === 'O')!;
  const red = TRTC_LINES.find((l) => l.lineId === 'R')!;
  const green = TRTC_LINES.find((l) => l.lineId === 'G')!;
  const splitStationOfLine = [
    {
      LineNo: 'O-2',
      LineID: 'O',
      LineName: zh('中和新蘆線'),
      Stations: ['O12', ...orange.stationIds.filter((id) => id.startsWith('O5'))].map((id, i) => ({
        Sequence: i + 1,
        StationID: id,
      })),
    },
    {
      LineNo: 'O-1',
      LineID: 'O',
      LineName: zh('中和新蘆線'),
      Stations: orange.stationIds
        .filter((id) => !id.startsWith('O5'))
        .map((id, i) => ({ Sequence: i + 1, StationID: id })),
    },
    {
      LineNo: 'R-1',
      LineID: 'R',
      LineName: zh('淡水信義線'),
      Stations: red.stationIds
        .filter((id) => id !== 'R22A')
        .map((id, i) => ({ Sequence: i + 1, StationID: id })),
    },
    {
      LineNo: 'R-2',
      LineID: 'R',
      LineName: zh('淡水信義線'),
      Stations: ['R22', 'R22A'].map((id, i) => ({ Sequence: i + 1, StationID: id })),
    },
    {
      LineNo: 'G-1',
      LineID: 'G',
      LineName: zh('松山新店線'),
      Stations: green.stationIds
        .filter((id) => id !== 'G03A')
        .map((id, i) => ({ Sequence: i + 1, StationID: id })),
    },
    {
      LineNo: 'G-2',
      LineID: 'G',
      LineName: zh('松山新店線'),
      Stations: ['G03', 'G03A'].map((id, i) => ({ Sequence: i + 1, StationID: id })),
    },
  ];
  const payload = await withWorld(
    '2026-03-10T08:00',
    { metroStationOfLine: splitStationOfLine },
    () => plan({ origin: at('O54'), destination: at('O19'), departAt: '2026-03-10T08:00' })
  );
  eq(payload.reason, undefined, 'no error on split StationOfLine');
  const legs = rides(payload.itineraries[0]);
  eq(legs.length, 2, 'two rides via 大橋頭');
  eq(legs[0].to.name, '大橋頭', 'changes at 大橋頭');
  eq(legs[1].to.name, '輔大', 'arrives at 輔大');
});

clientTest('planTransit: Keelung/InterCity 429 degrades to warning; Taipei/NewTaipei failure throws upstream_error', async () => {
  const degradedPayload = await withWorld(
    '2026-03-10T08:00',
    {
      fail: ['Bus/Stop/City/Keelung', 'Bus/Stop/InterCity', 'Bus/StopOfRoute/City/Keelung', 'Bus/StopOfRoute/InterCity'],
      failStatus: 429,
    },
    () => plan({ origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' })
  );
  assert(degradedPayload.itineraries.length >= 1, 'Taipei trip still succeeds despite Keelung/InterCity 429');
  assert(
    degradedPayload.warnings.some((w: string) => w.includes('Keelung') && w.includes('降級')),
    'Keelung failure degraded to warning'
  );
  assert(
    degradedPayload.warnings.some((w: string) => w.includes('InterCity') && w.includes('降級')),
    'InterCity failure degraded to warning'
  );

  let coreStopErr: { code?: string } | undefined;
  try {
    await withWorld('2026-03-10T08:00', { fail: ['Bus/Stop/City/Taipei'], failStatus: 429 }, () =>
      plan({ origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' })
    );
  } catch (err) {
    coreStopErr = err as { code?: string };
  }
  eq(coreStopErr?.code, 'upstream_error', 'Taipei bus stop failure throws upstream_error');

  let coreRouteErr: { code?: string } | undefined;
  try {
    await withWorld(
      '2026-03-10T08:00',
      { fail: ['Bus/StopOfRoute/City/NewTaipei'], failStatus: 500 },
      () => plan({ origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' })
    );
  } catch (err) {
    coreRouteErr = err as { code?: string };
  }
  eq(coreRouteErr?.code, 'upstream_error', 'NewTaipei StopOfRoute failure throws upstream_error');
});

clientTest('planTransit: SubRouteUID/SubRouteName prevents false blocking and StopStatus=1 blocks boarding', async () => {
  const busRoutesWithSub = {
    ...BUS_ROUTES,
    Taipei: [
      {
        RouteUID: 'TPE236',
        RouteName: zh('236'),
        SubRouteUID: 'TPE23601',
        SubRouteName: zh('236'),
        Direction: 0,
        Stops: [
          { StopUID: 'TPE-A', StopID: 'TPE-A', StopSequence: 1 },
          { StopUID: 'TPE-B', StopID: 'TPE-B', StopSequence: 2 },
        ],
      },
      {
        RouteUID: 'TPE236',
        RouteName: zh('236'),
        SubRouteUID: 'TPE23602',
        SubRouteName: zh('236區'),
        Direction: 0,
        Stops: [
          { StopUID: 'TPE-A', StopID: 'TPE-A', StopSequence: 1 },
          { StopUID: 'TPE-B', StopID: 'TPE-B', StopSequence: 2 },
        ],
      },
    ],
  };

  let requested: string[] = [];
  // 236區 is StopStatus=4 (no service today), while 236 main has EstimateTime=120s.
  const isolated = await withWorld(
    '2026-03-10T08:00',
    {
      busRoutes: busRoutesWithSub,
      busEta: {
        Taipei: [
          {
            RouteName: zh('236'),
            SubRouteUID: 'TPE23602',
            SubRouteName: zh('236區'),
            Direction: 0,
            StopUID: 'TPE-A',
            StopID: 'TPE-A',
            StopName: zh('公館'),
            StopStatus: 4,
          },
          {
            RouteName: zh('236'),
            SubRouteUID: 'TPE23601',
            SubRouteName: zh('236'),
            Direction: 0,
            StopUID: 'TPE-A',
            StopID: 'TPE-A',
            StopName: zh('公館'),
            EstimateTime: 120,
            StopStatus: 0,
          },
        ],
      },
    },
    (world) => {
      requested = world.requested;
      return plan({ origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' });
    }
  );
  assert(
    requested.some((u) => u.includes('Bus/StopOfRoute') && u.includes('SubRouteUID') && u.includes('SubRouteName')),
    'StopOfRoute selects SubRouteUID and SubRouteName'
  );
  assert(
    isolated.itineraries.some((it: Payload) =>
      rides(it).some((leg: Payload) => leg.routeName === '236' && leg.wait_min === 2)
    ),
    '236 main line is NOT blocked when 236區 is not operating'
  );
  assert(
    !isolated.itineraries.some((it: Payload) =>
      rides(it).some((leg: Payload) => leg.routeName === '236區')
    ),
    '236區 itself is excluded'
  );

  // StopStatus===1 (尚未發車) blocks boarding even if EstimateTime is present.
  const notDeparted = await withWorld(
    '2026-03-10T08:00',
    {
      busRoutes: { Taipei: [route('236', 0, ['TPE-A', 'TPE-B'])], NewTaipei: [], Keelung: [], InterCity: [] },
      busEta: {
        Taipei: [
          {
            RouteName: zh('236'),
            Direction: 0,
            StopUID: 'TPE-A',
            StopID: 'TPE-A',
            StopName: zh('公館'),
            EstimateTime: 60,
            StopStatus: 1,
          },
        ],
      },
    },
    () => plan({ origin: GONGGUAN, destination: at('R10'), departAt: '2026-03-10T08:00' })
  );
  assert(
    !notDeparted.itineraries.some((it: Payload) =>
      rides(it).some((leg: Payload) => leg.routeName === '236')
    ),
    'route with StopStatus===1 is treated as unboardable'
  );
  assert(
    notDeparted.warnings.some((w: string) => w.includes('236') && w.includes('尚未發車')),
    'warning explains 尚未發車'
  );
});

clientTest('planTransit: booked_thsr with origin outside north bbox fails early with out_of_scope before fetching', async () => {
  const taichungOrigin = { lat: 24.1121, lon: 120.6156, name: '台中' };
  let requested: string[] = [];
  let caught: { code?: string; message?: string } | undefined;
  await withWorld('2026-03-10T08:00', {}, async (world) => {
    try {
      await plan({
        origin: taichungOrigin,
        destination: { text: '高鐵左營站' },
        departAt: '2026-03-10T08:00',
        bookedThsr: { train_no: '0615', date: '2026-03-10', from_station: '台北', to_station: '左營' },
      });
    } catch (err) {
      caught = err as { code?: string; message?: string };
    }
    requested = world.requested;
  });
  eq(caught?.code, 'out_of_scope', 'origin outside bbox with booked_thsr throws out_of_scope');
  eq(requested.length, 0, 'no TDX requests are made before out_of_scope check');
});
