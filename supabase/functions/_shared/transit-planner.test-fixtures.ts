// Test fixture: TRTC red, orange, and green lines.
//
// The topology (which stations are adjacent) follows the real network:
//   - Orange: 南勢角 O01 ... 大橋頭 O12 ... 迴龍 O21, and the Luzhou branch
//     大橋頭 O12 - 三重國小 O50 ... 蘆洲 O54.
//   - Red: 象山 R02 ... 北投 R22 ... 淡水 R28, and 北投 R22 - 新北投 R22A.
//   - Green: 新店 G01 ... 七張 G03 ... 松山 G19, and 七張 G03 - 小碧潭 G03A.
// The coordinates are approximate. The station order in each line puts the
// branch stations where a StationOfLine sequence puts them, so an order-based
// link (O21-O50, R22A-R23, G03A-G04) is wrong on purpose.

import type { PlanStop } from './transit-planner.ts';

export interface FixtureStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

type Row = [id: string, name: string, lat: number, lon: number];

const ORANGE: Row[] = [
  ['O01', '南勢角', 24.99, 121.5092],
  ['O02', '景安', 24.9939, 121.5052],
  ['O03', '永安市場', 25.0029, 121.5113],
  ['O04', '頂溪', 25.0138, 121.5155],
  ['O05', '古亭', 25.0263, 121.5228],
  ['O06', '東門', 25.0339, 121.5288],
  ['O07', '忠孝新生', 25.0423, 121.5329],
  ['O08', '松江南京', 25.0522, 121.5329],
  ['O09', '行天宮', 25.0598, 121.5332],
  ['O10', '中山國小', 25.0627, 121.5265],
  ['O11', '民權西路', 25.0629, 121.5193],
  ['O12', '大橋頭', 25.0633, 121.5129],
  ['O13', '台北橋', 25.0631, 121.5007],
  ['O14', '菜寮', 25.06, 121.4915],
  ['O15', '三重', 25.0557, 121.4843],
  ['O16', '先嗇宮', 25.0464, 121.4714],
  ['O17', '頭前庄', 25.0398, 121.4614],
  ['O18', '新莊', 25.0361, 121.4525],
  ['O19', '輔大', 25.0328, 121.4355],
  ['O20', '丹鳳', 25.0289, 121.4225],
  ['O21', '迴龍', 25.0218, 121.4117],
  ['O50', '三重國小', 25.0706, 121.4968],
  ['O51', '三和國中', 25.0768, 121.4865],
  ['O52', '徐匯中學', 25.0804, 121.4799],
  ['O53', '三民高中', 25.0855, 121.4731],
  ['O54', '蘆洲', 25.0915, 121.4646],
];

const RED: Row[] = [
  ['R02', '象山', 25.0328, 121.5697],
  ['R03', '台北101/世貿', 25.033, 121.5637],
  ['R04', '信義安和', 25.0331, 121.5527],
  ['R05', '大安', 25.033, 121.5435],
  ['R06', '大安森林公園', 25.0332, 121.5356],
  ['R07', '東門', 25.0338, 121.5289],
  ['R08', '中正紀念堂', 25.0327, 121.5183],
  ['R09', '台大醫院', 25.0415, 121.516],
  ['R10', '台北車站', 25.0461, 121.5175],
  ['R11', '中山', 25.0527, 121.5204],
  ['R12', '雙連', 25.0578, 121.5206],
  ['R13', '民權西路', 25.0629, 121.5193],
  ['R14', '圓山', 25.0713, 121.52],
  ['R15', '劍潭', 25.0848, 121.525],
  ['R16', '士林', 25.0935, 121.5262],
  ['R17', '芝山', 25.1031, 121.5225],
  ['R18', '明德', 25.1097, 121.5188],
  ['R19', '石牌', 25.1146, 121.5156],
  ['R20', '唭哩岸', 25.1208, 121.5063],
  ['R21', '奇岩', 25.1259, 121.501],
  ['R22', '北投', 25.1318, 121.4986],
  ['R22A', '新北投', 25.1369, 121.503],
  ['R23', '復興崗', 25.1375, 121.4854],
  ['R24', '忠義', 25.1309, 121.4732],
  ['R25', '關渡', 25.1256, 121.4671],
  ['R26', '竹圍', 25.1369, 121.4595],
  ['R27', '紅樹林', 25.154, 121.459],
  ['R28', '淡水', 25.1678, 121.4456],
];

const GREEN: Row[] = [
  ['G01', '新店', 24.9577, 121.5376],
  ['G02', '新店區公所', 24.9674, 121.5413],
  ['G03', '七張', 24.9751, 121.543],
  ['G03A', '小碧潭', 24.9719, 121.53],
  ['G04', '大坪林', 24.9829, 121.5416],
  ['G05', '景美', 24.993, 121.5409],
  ['G06', '萬隆', 25.0019, 121.539],
  ['G07', '公館', 25.0147, 121.5343],
  ['G08', '台電大樓', 25.0207, 121.5282],
  ['G09', '古亭', 25.0263, 121.5228],
  ['G10', '中正紀念堂', 25.0327, 121.5183],
  ['G11', '小南門', 25.0353, 121.5108],
  ['G12', '西門', 25.0421, 121.5083],
  ['G13', '北門', 25.0497, 121.5102],
  ['G14', '中山', 25.0527, 121.5204],
  ['G15', '松江南京', 25.0522, 121.5329],
  ['G16', '南京復興', 25.0522, 121.544],
  ['G17', '台北小巨蛋', 25.0517, 121.5516],
  ['G18', '南京三民', 25.0516, 121.5643],
  ['G19', '松山', 25.05, 121.5777],
];

const toStations = (rows: Row[]): FixtureStation[] =>
  rows.map(([id, name, lat, lon]) => ({ id, name, lat, lon }));

export const TRTC_STATIONS: FixtureStation[] = [
  ...toStations(ORANGE),
  ...toStations(RED),
  ...toStations(GREEN),
];

export const TRTC_LINES = [
  { lineId: 'R', lineName: '淡水信義線', stationIds: RED.map((row) => row[0]) },
  { lineId: 'O', lineName: '中和新蘆線', stationIds: ORANGE.map((row) => row[0]) },
  { lineId: 'G', lineName: '松山新店線', stationIds: GREEN.map((row) => row[0]) },
];

const range = (prefix: string, from: number, to: number): string[] => {
  const ids: string[] = [];
  for (let n = from; n <= to; n++) ids.push(`${prefix}${String(n).padStart(2, '0')}`);
  return ids;
};

const chainEdges = (ids: string[], minutes: number) =>
  ids.slice(1).map((to, i) => ({ from: ids[i], to, minutes }));

/** S2S edges of the real network. Each edge is 2 minutes, a branch edge 3. */
export const TRTC_S2S_EDGES = [
  ...chainEdges(range('O', 1, 21), 2),
  { from: 'O12', to: 'O50', minutes: 3 },
  ...chainEdges(range('O', 50, 54), 2),
  ...chainEdges(range('R', 2, 28), 2),
  { from: 'R22', to: 'R22A', minutes: 3 },
  ...chainEdges(range('G', 1, 19), 2),
  { from: 'G03', to: 'G03A', minutes: 3 },
];

/** In-station transfers between lines (LineTransfer), in minutes. */
export const TRTC_LINE_TRANSFERS = [
  { from: 'O11', to: 'R13', minutes: 3 },
  { from: 'O05', to: 'G09', minutes: 2 },
  { from: 'O06', to: 'R07', minutes: 2 },
  { from: 'O08', to: 'G15', minutes: 3 },
  { from: 'R08', to: 'G10', minutes: 1 },
  { from: 'R11', to: 'G14', minutes: 3 },
];

export const TRTC_PLAN_STOPS: PlanStop[] = TRTC_STATIONS.map((s) => ({
  id: `metro:${s.id}`,
  name: s.name,
  lat: s.lat,
  lon: s.lon,
  kind: 'metro',
}));

export function trtcStation(id: string): FixtureStation {
  const found = TRTC_STATIONS.find((s) => s.id === id);
  if (!found) throw new Error(`fixture station not found: ${id}`);
  return found;
}
