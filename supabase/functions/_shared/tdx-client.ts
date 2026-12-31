// TDX API Client for Deno runtime
// Based on lessons learned from previous implementation

import {
  extractGooglePreviewUrl,
  fetchGooglePreviewData,
  isMapsUrl,
  parseMapsUrlDirect,
  resolveMapsUrlWithRedirect,
  searchPoi,
} from './geocoding.ts';
import { getCachedTdxToken, withTdxCache } from './tdx-cache.ts';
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
  ETA_STOP_NAMES_PER_FEED,
  ESTIMATED_HEADWAY_MIN,
  ESTIMATED_HEADWAY_WARNING,
  filterPatternsTwoHop,
  formatHHMM,
  haversine,
  mapBusEtaToPatterns,
  mapMetroEtaToPatterns,
  MAX_SCHEDULED_WAIT_MIN,
  METRO_COVERAGE_WARNING,
  pickBookedFeeder,
  pickThsrTrain,
  planItineraries,
  resolveBusRouteStops,
  scopedStopUid,
  selectEtaStopNames,
  THSR_MIN_TRANSFER_MIN,
  thsrConnectionWait,
  traRouteFamily,
  type BusEtaRecord,
  type BusPatternRef,
  type EtaEntry,
  type PlanItinerary,
  type PlanPattern,
  type PlanStop,
} from './transit-planner.ts';

export { isMapsUrl };

// Deno global type declaration for TypeScript
declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
};

interface TdxTokenResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
}

interface ParkingLot {
  CarParkID: string;
  CarParkName: { Zh_tw: string; En?: string };
  Address?: string;
  Position?: { PositionLat: number; PositionLon: number };
  CarParkPosition?: { PositionLat: number; PositionLon: number };
  TotalSpaces?: number;
  ServiceTime?: string;
  FareDescription?: { Zh_tw: string } | string;
  Description?: string;
}

interface ParkingAvailability {
  CarParkID: string;
  CarParkName?: { Zh_tw: string; En?: string };
  TotalSpaces?: number;
  AvailableSpaces: number;
  UpdateTime?: string;
  CarParkPosition?: { PositionLat: number; PositionLon: number };
  Address?: string;
  Description?: string;
  FareDescription?: string;
  ServiceTime?: string;
}

export interface ParkingInfo {
  id: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  distance: number;
  totalSpaces: number;
  availableSpaces: number;
  fareInfo: string;
  updateTime: string;
  parkingCategory?: 'offstreet' | 'onstreet'; // 路外停車場 vs 路邊停車格
  isApproximate?: boolean; // true when position is not exact (fallback mode)
  
  // 特殊車位資訊
  heavyMotorcycleSpaces?: number;
  chargingSpaces?: number;
  handicapSpaces?: number;
  womenChildrenSpaces?: number;
  
  // 收費細節
  hourlyRate?: string;
  monthlyRate?: string;
  motorcycleMonthlyRate?: string;
  
  // 原始資料
  description?: string;
  fareDescription?: string;
  serviceTime?: string;
}

export interface TrafficInfo {
  roadName: string;
  distance: number;
  speed: number;
  status: 'smooth' | 'slow' | 'congested';
  messageText?: string;
  messageType?: number;
  direction?: string;
  roadClass?: number;
}

export class TdxApiClient {
  private apiKey: string;
  private tokenCache: { token: string; expiresAt: number } | null = null;
  
  // 預設試用 API Key - 從環境變數讀取
  // 注意：試用 Key 應該在 Supabase Dashboard 的 Edge Function Secrets 中設定
  static readonly DEFAULT_TRIAL_KEY = Deno.env.get('TDX_TRIAL_API_KEY') || '';
  static readonly TRIAL_DAILY_LIMIT = 5;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }
  
  isTrialKey(): boolean {
    return this.apiKey === TdxApiClient.DEFAULT_TRIAL_KEY;
  }

  private async getAccessToken(): Promise<string> {
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now()) {
      return this.tokenCache.token;
    }
    const token = await getCachedTdxToken(this.apiKey);
    this.tokenCache = {
      token,
      expiresAt: Date.now() + 3600 * 1000,
    };
    return token;
  }

  async queryNearbyParking(
    latitude: number,
    longitude: number,
    radius: number,
    vehicleType?: 'car' | 'motorcycle'
  ): Promise<ParkingInfo[]> {
    try {
      const city = this.getCityFromCoordinates(latitude, longitude);

      if (!city) {
        throw new Error('Location is outside supported cities');
      }

      const cacheKey = `parking:${latitude.toFixed(3)}:${longitude.toFixed(3)}:${radius}:${vehicleType || 'all'}`;
      const { data } = await withTdxCache(cacheKey, 60, async () => {
        const token = await this.getAccessToken();

        // Step 1: Get nearby parking lots (static data - OffStreet)
        const nearbyLots = await this.getNearbyParkingLots(latitude, longitude, radius, token);

        // Step 2: Get availability data
        let offStreetResults: ParkingInfo[];

        if (nearbyLots.length > 0) {
          // Normal flow: NearBy found lots, get their availability
          const carParkIds = nearbyLots.map(lot => lot.CarParkID).filter(Boolean);
          const availability = await this.getParkingAvailability(city, token, carParkIds);
          offStreetResults = this.mergeParkingData(nearbyLots, availability, latitude, longitude);
        } else {
          // Fallback: NearBy returned empty (e.g., Taipei)
          console.log(`NearBy returned 0 for ${city}, using fallback strategy`);
          offStreetResults = await this.fallbackParkingQuery(latitude, longitude, radius, city, token);
        }

        // For motorcycle queries, filter OffStreet to only show those with motorcycle spaces
        if (vehicleType === 'motorcycle') {
          offStreetResults = offStreetResults.filter(f =>
            f.heavyMotorcycleSpaces && f.heavyMotorcycleSpaces > 0
          );
        }

        // Step 3: Get OnStreet (路邊停車) data
        let onStreetResults: ParkingInfo[] = [];
        try {
          onStreetResults = await this.queryOnStreetParking(latitude, longitude, radius, city, token, vehicleType);
        } catch (error) {
          console.warn('OnStreet parking query failed, using OffStreet only:', error);
        }

        // Combine and sort by distance
        const merged = [...offStreetResults, ...onStreetResults];
        merged.sort((a, b) => a.distance - b.distance);
        return merged;
      });

      return data;
    } catch (error) {
      console.error('Error querying parking:', error);
      throw error;
    }
  }

  /**
   * Fallback when NearBy API returns empty:
   * For Taipei: use TCMSV open data (has real coordinates)
   * For other cities: use reverse geocode + name matching fallback
   */
  private async fallbackParkingQuery(
    latitude: number,
    longitude: number,
    radius: number,
    city: string,
    token: string
  ): Promise<ParkingInfo[]> {
    // Taipei has dedicated TCMSV API with real coordinates
    if (city === 'Taipei') {
      return this.queryTaipeiTCMSV(latitude, longitude, radius);
    }
    
    // Other cities: use reverse geocode + TDX availability name matching
    return this.fallbackNameMatching(latitude, longitude, radius, city, token);
  }

  /**
   * Taipei-specific: use TCMSV blob APIs
   * - TCMSV_alldesc.json: static data with TWD97 coordinates
   * - TCMSV_allavailable.json: real-time availability
   */
  private async queryTaipeiTCMSV(
    latitude: number,
    longitude: number,
    radius: number
  ): Promise<ParkingInfo[]> {
    try {
      console.log('Using Taipei TCMSV API for parking data');
      
      // Fetch static parking lot data (with coordinates)
      const descResp = await fetch('https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_alldesc.json');
      if (!descResp.ok) {
        console.error(`TCMSV desc failed: ${descResp.status}`);
        return [];
      }
      const descData = await descResp.json();
      const allParks = descData?.data?.park || [];
      console.log(`TCMSV: ${allParks.length} total parking lots`);
      
      // Filter by distance using TWD97 → WGS84 conversion
      const nearbyParks = allParks
        .map((park: any) => {
          const tw97x = parseFloat(park.tw97x);
          const tw97y = parseFloat(park.tw97y);
          if (isNaN(tw97x) || isNaN(tw97y) || tw97x === 0 || tw97y === 0) return null;
          
          // TWD97 TM2 → WGS84 conversion
          const wgs84 = this.twd97ToWgs84(tw97x, tw97y);
          const distance = this.calculateDistance(latitude, longitude, wgs84.lat, wgs84.lon);
          
          if (distance > radius) return null;
          
          return { ...park, wgs84Lat: wgs84.lat, wgs84Lon: wgs84.lon, distance };
        })
        .filter((p: any) => p !== null)
        .sort((a: any, b: any) => a.distance - b.distance);
      
      console.log(`TCMSV: ${nearbyParks.length} parks within ${radius}m`);
      
      if (nearbyParks.length === 0) return [];
      
      // Fetch real-time availability
      let availMap = new Map<string, any>();
      try {
        const availResp = await fetch('https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_allavailable.json');
        if (availResp.ok) {
          const availData = await availResp.json();
          const availParks = availData?.data?.park || [];
          availParks.forEach((a: any) => availMap.set(a.id, a));
          console.log(`TCMSV: ${availMap.size} availability records`);
        }
      } catch (e) {
        console.warn('TCMSV availability fetch failed, continuing without real-time data');
      }
      
      // Build results
      const results: ParkingInfo[] = nearbyParks.slice(0, 20).map((park: any) => {
        // Try to match availability by ID (format differs: desc uses "139", avail uses "TPE0001")
        const availById = availMap.get(park.id) || availMap.get(`TPE${park.id.padStart(4, '0')}`);
        
        const availableCar = availById?.availablecar ?? -9;
        const fareDescription = park.payex || '';
        const fareInfo = this.parseFareInfo(fareDescription);
        
        return {
          id: park.id,
          name: park.name || '',
          address: park.address || '',
          latitude: park.wgs84Lat,
          longitude: park.wgs84Lon,
          distance: Math.round(park.distance),
          totalSpaces: park.totalcar || 0,
          availableSpaces: availableCar >= 0 ? availableCar : -1,
          fareInfo: fareDescription || '收費資訊未提供',
          updateTime: '',
          parkingCategory: 'offstreet' as const,
          isApproximate: false,
          heavyMotorcycleSpaces: undefined,
          chargingSpaces: undefined,
          handicapSpaces: availById?.availablehandicap >= 0 ? availById.availablehandicap : undefined,
          womenChildrenSpaces: availById?.availablepregnancy >= 0 ? availById.availablepregnancy : undefined,
          hourlyRate: fareInfo.hourlyRate,
          monthlyRate: fareInfo.monthlyRate,
          motorcycleMonthlyRate: fareInfo.motorcycleMonthlyRate,
          fareDescription,
        } as ParkingInfo;
      });
      
      return results;
    } catch (error) {
      console.error('TCMSV query failed:', error);
      return [];
    }
  }

  /**
   * TWD97 TM2 (EPSG:3826) → WGS84 coordinate conversion
   * Approximate conversion using simplified formulas
   */
  private twd97ToWgs84(x: number, y: number): { lat: number; lon: number } {
    // TWD97 TM2 parameters
    const a = 6378137.0; // semi-major axis
    const f = 1 / 298.257222101; // flattening
    const lng0 = 121.0 * Math.PI / 180; // central meridian (121°E)
    const k0 = 0.9999; // scale factor
    const dx = 250000; // false easting
    const dy = 0; // false northing
    
    const e = Math.sqrt(2 * f - f * f);
    const e2 = e * e / (1 - e * e);
    
    const nx = x - dx;
    const ny = y - dy;
    
    const M = ny / k0;
    const mu = M / (a * (1 - e * e / 4 - 3 * e * e * e * e / 64 - 5 * e * e * e * e * e * e / 256));
    
    const e1 = (1 - Math.sqrt(1 - e * e)) / (1 + Math.sqrt(1 - e * e));
    
    const J1 = 3 * e1 / 2 - 27 * e1 * e1 * e1 / 32;
    const J2 = 21 * e1 * e1 / 16 - 55 * e1 * e1 * e1 * e1 / 32;
    const J3 = 151 * e1 * e1 * e1 / 96;
    const J4 = 1097 * e1 * e1 * e1 * e1 / 512;
    
    const fp = mu + J1 * Math.sin(2 * mu) + J2 * Math.sin(4 * mu) + J3 * Math.sin(6 * mu) + J4 * Math.sin(8 * mu);
    
    const C1 = e2 * Math.cos(fp) * Math.cos(fp);
    const T1 = Math.tan(fp) * Math.tan(fp);
    const R1 = a * (1 - e * e) / Math.pow(1 - e * e * Math.sin(fp) * Math.sin(fp), 1.5);
    const N1 = a / Math.sqrt(1 - e * e * Math.sin(fp) * Math.sin(fp));
    const D = nx / (N1 * k0);
    
    const Q1 = N1 * Math.tan(fp) / R1;
    const Q2 = D * D / 2;
    const Q3 = (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * e2) * D * D * D * D / 24;
    const Q4 = (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 3 * C1 * C1 - 252 * e2) * D * D * D * D * D * D / 720;
    
    const lat = fp - Q1 * (Q2 - Q3 + Q4);
    
    const Q5 = D;
    const Q6 = (1 + 2 * T1 + C1) * D * D * D / 6;
    const Q7 = (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * e2 + 24 * T1 * T1) * D * D * D * D * D / 120;
    
    const lon = lng0 + (Q5 - Q6 + Q7) / Math.cos(fp);
    
    return {
      lat: lat * 180 / Math.PI,
      lon: lon * 180 / Math.PI,
    };
  }

  /**
   * Fallback for non-Taipei cities: reverse geocode + name matching
   */
  private async fallbackNameMatching(
    latitude: number,
    longitude: number,
    radius: number,
    city: string,
    token: string
  ): Promise<ParkingInfo[]> {
    try {
      const areaKeywords = await this.reverseGeocodeForArea(latitude, longitude);
      console.log(`Fallback: area keywords = [${areaKeywords.join(', ')}]`);
      
      const availability = await this.getParkingAvailability(city, token);
      if (availability.length === 0) return [];
      
      let candidates: ParkingAvailability[] = [];
      
      for (const kw of areaKeywords) {
        const matches = availability.filter(a => {
          const name = a.CarParkName?.Zh_tw || '';
          const addr = a.Address || '';
          return name.includes(kw) || addr.includes(kw);
        });
        if (matches.length > 0) {
          const existingIds = new Set(candidates.map(c => c.CarParkID));
          for (const m of matches) {
            if (!existingIds.has(m.CarParkID)) {
              candidates.push(m);
              existingIds.add(m.CarParkID);
            }
          }
        }
      }
      
      if (candidates.length === 0) {
        const districtKw = areaKeywords.find(kw => kw.endsWith('區') || kw.endsWith('里'));
        if (districtKw) {
          const districtBase = districtKw.replace(/(區|里)$/, '');
          const broadMatches = availability.filter(a => {
            const name = a.CarParkName?.Zh_tw || '';
            return name.includes(districtBase) || name.includes(districtKw);
          });
          for (const m of broadMatches) {
            candidates.push(m);
            if (candidates.length >= 10) break;
          }
        }
      }
      
      candidates = candidates.slice(0, 10);
      
      return candidates.map((avail, index) => {
        const name = avail.CarParkName?.Zh_tw || avail.CarParkID;
        const fareDescription = avail.FareDescription || '';
        const fareInfo = this.parseFareInfo(fareDescription);
        
        return {
          id: avail.CarParkID,
          name,
          address: avail.Address || '',
          latitude,
          longitude,
          distance: index * 50,
          totalSpaces: avail.TotalSpaces || 0,
          availableSpaces: avail.AvailableSpaces ?? -1,
          fareInfo: fareDescription || '收費資訊未提供',
          updateTime: avail.UpdateTime || '',
          parkingCategory: 'offstreet' as const,
          isApproximate: true,
          hourlyRate: fareInfo.hourlyRate,
          monthlyRate: fareInfo.monthlyRate,
          fareDescription,
        } as ParkingInfo;
      });
    } catch (error) {
      console.error('Fallback name matching failed:', error);
      return [];
    }
  }

  private async reverseGeocodeForArea(latitude: number, longitude: number): Promise<string[]> {
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json&zoom=16&accept-language=zh-TW`;
      const response = await fetch(url, {
        headers: { 'User-Agent': 'TrafficBot/1.0' },
      });
      
      if (!response.ok) return [];
      
      const data = await response.json();
      const address = data.address || {};
      
      // Extract useful area keywords (from specific to broad)
      const keywords: string[] = [];
      
      // Road name (most specific for parking lot matching)
      if (address.road) {
        keywords.push(address.road);
        // Try base name without suffixes
        const roadBase = address.road.replace(/(路|街|大道|段|巷|弄)$/g, '');
        if (roadBase.length >= 2 && roadBase !== address.road) {
          keywords.push(roadBase);
        }
      }
      
      // Neighbourhood / area
      if (address.neighbourhood) keywords.push(address.neighbourhood);
      
      // District (區) - broader match
      if (address.suburb) keywords.push(address.suburb);
      if (address.city_district) keywords.push(address.city_district);
      
      // Known landmarks in the area
      if (address.amenity) keywords.push(address.amenity);
      
      return keywords.filter(k => k && k.length >= 2);
    } catch (error) {
      console.error('Reverse geocode failed:', error);
      return [];
    }
  }

  private async queryOnStreetParking(
    latitude: number,
    longitude: number,
    radius: number,
    city: string,
    token: string,
    vehicleType?: 'car' | 'motorcycle'
  ): Promise<ParkingInfo[]> {
    // Get on-street parking segments
    const segmentUrl = `https://tdx.transportdata.tw/api/basic/v1/Parking/OnStreet/ParkingSegment/City/${city}?$format=JSON&$spatialFilter=nearby(${latitude},${longitude},${radius})`;
    
    const segmentResponse = await fetch(segmentUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    
    if (!segmentResponse.ok) {
      console.warn(`OnStreet segment API failed for ${city}: ${segmentResponse.status}`);
      return [];
    }
    
    const segmentData = await segmentResponse.json();
    let segments = Array.isArray(segmentData) ? segmentData : (segmentData.ParkingSegments || []);
    
    // Filter by vehicle type
    if (vehicleType === 'motorcycle') {
      segments = segments.filter((s: any) => {
        const parkingType = (s.ParkingType || '').toLowerCase();
        return parkingType.includes('motorcycle') || parkingType.includes('機車') || parkingType.includes('摩托');
      });
    } else if (vehicleType === 'car') {
      segments = segments.filter((s: any) => {
        const parkingType = (s.ParkingType || '').toLowerCase();
        return !parkingType.includes('motorcycle') || parkingType.includes('car') || parkingType === '';
      });
    }
    
    if (segments.length === 0) return [];
    
    console.log(`Found ${segments.length} on-street parking segments (filtered for ${vehicleType || 'all'})`);
    
    // Get availability for these segments
    const segmentIds = segments.map((s: any) => s.ParkingSegmentID).filter(Boolean);
    const batchSize = 30;
    let allAvailabilities: any[] = [];
    
    for (let i = 0; i < segmentIds.length; i += batchSize) {
      const batch = segmentIds.slice(i, i + batchSize);
      const filterExpr = batch.map((id: string) => `ParkingSegmentID eq '${id}'`).join(' or ');
      const availUrl = `https://tdx.transportdata.tw/api/basic/v1/Parking/OnStreet/ParkingSegmentAvailability/City/${city}?$format=JSON&$filter=${filterExpr}`;
      
      const availResponse = await fetch(availUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      
      if (availResponse.ok) {
        const availData = await availResponse.json();
        const avails = Array.isArray(availData) ? availData : (availData.ParkingSegmentAvailabilities || []);
        allAvailabilities.push(...avails);
      }
    }
    
    // Merge segments with availability
    const availMap = new Map();
    allAvailabilities.forEach((avail: any) => {
      availMap.set(avail.ParkingSegmentID, avail);
    });
    
    return segments.map((segment: any) => {
      const position = segment.Position || segment.ParkingSegmentPosition;
      if (!position) return null;
      
      const avail = availMap.get(segment.ParkingSegmentID);
      const distance = this.calculateDistance(latitude, longitude, position.PositionLat, position.PositionLon);
      
      if (distance > radius) return null;
      
      // TDX returns these as multilingual objects ({ Zh_tw, En }) or plain
      // strings depending on the dataset. Normalize to a string so they don't
      // stringify to "[object Object]".
      const toText = (v: any): string =>
        typeof v === 'string' ? v : v?.Zh_tw || v?.En || '';
      const segmentName = toText(segment.ParkingSegmentName);
      const roadName = toText(segment.RoadName);
      const roadSection = toText(segment.RoadSection);
      const name = segmentName || `${roadName}${roadSection ? ` (${roadSection})` : ''}` || segment.ParkingSegmentID;
      
      const fareDescription = typeof segment.FareDescription === 'string' 
        ? segment.FareDescription 
        : segment.FareDescription?.Zh_tw || '';
      const fareInfo = this.parseFareInfo(fareDescription);
      
      return {
        id: segment.ParkingSegmentID,
        name: `${name}`,
        address: `${roadName}${roadSection ? ` ${roadSection}` : ''}`.trim() || name,
        latitude: position.PositionLat,
        longitude: position.PositionLon,
        distance: Math.round(distance),
        totalSpaces: segment.TotalSpaces || 0,
        availableSpaces: avail?.AvailableSpaces ?? -1,
        fareInfo: fareDescription || '收費資訊未提供',
        updateTime: avail?.UpdateTime || '',
        parkingCategory: 'onstreet' as const,
        hourlyRate: fareInfo.hourlyRate,
        monthlyRate: fareInfo.monthlyRate,
        fareDescription,
        serviceTime: segment.ServiceTime,
      } as ParkingInfo;
    }).filter((p: any): p is ParkingInfo => p !== null);
  }

  private async getNearbyParkingLots(
    latitude: number,
    longitude: number,
    radius: number,
    token: string
  ): Promise<ParkingLot[]> {
    // Use NearBy API with spatial filter
    const spatialFilter = `nearby(${latitude},${longitude},${radius})`;
    const url = `https://tdx.transportdata.tw/api/advanced/v1/Parking/OffStreet/CarPark/NearBy?$spatialFilter=${spatialFilter}&$format=JSON`;

    console.log(`Fetching OffStreet NearBy: ${url}`);

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      console.error(`OffStreet NearBy API failed: ${response.status} ${response.statusText}`);
      // Don't throw - return empty so OnStreet can still be queried
      return [];
    }

    const data = await response.json();
    
    // Handle multiple possible response formats from TDX
    let lots: ParkingLot[];
    if (Array.isArray(data)) {
      lots = data;
    } else if (data.CarParks && Array.isArray(data.CarParks)) {
      lots = data.CarParks;
    } else if (data.CarParkList && Array.isArray(data.CarParkList)) {
      lots = data.CarParkList;
    } else {
      // Try to find any array property in the response
      const arrayProp = Object.values(data).find(v => Array.isArray(v));
      lots = (arrayProp as ParkingLot[]) || [];
    }
    
    console.log(`OffStreet NearBy returned ${lots.length} parking lots`);
    return lots;
  }

  private async getParkingAvailability(
    city: string,
    token: string,
    carParkIds?: string[]
  ): Promise<ParkingAvailability[]> {
    // Use $filter with specific CarParkIDs for better performance
    if (carParkIds && carParkIds.length > 0) {
      const batchSize = 30;
      const allAvailabilities: ParkingAvailability[] = [];
      
      for (let i = 0; i < carParkIds.length; i += batchSize) {
        const batch = carParkIds.slice(i, i + batchSize);
        const filterExpr = batch.map(id => `CarParkID eq '${id}'`).join(' or ');
        const url = `https://tdx.transportdata.tw/api/basic/v1/Parking/OffStreet/ParkingAvailability/City/${city}?$format=JSON&$filter=${filterExpr}`;
        
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
        });
        
        if (!response.ok) {
          console.warn(`Filtered availability fetch failed: ${response.status}, falling back to full city query`);
          return this.getParkingAvailability(city, token); // Fallback without filter
        }
        
        const data = await response.json();
        const availabilities = Array.isArray(data) ? data : (data.ParkingAvailabilities || []);
        allAvailabilities.push(...availabilities);
      }
      
      console.log(`Fetched ${allAvailabilities.length} filtered availability records from API`);
      return allAvailabilities;
    }
    
    // Fallback: fetch all availability for the city
    const url = `https://tdx.transportdata.tw/api/basic/v1/Parking/OffStreet/ParkingAvailability/City/${city}?$format=JSON`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      console.warn(`Failed to fetch availability for ${city}: ${response.statusText}`);
      return [];
    }

    const data = await response.json();
    const availabilities = Array.isArray(data) ? data : (data.ParkingAvailabilities || []);
    console.log(`Fetched ${availabilities.length} availability records from API`);
    return availabilities;
  }

  private mergeParkingData(
    lots: ParkingLot[],
    availability: ParkingAvailability[],
    userLat: number,
    userLon: number
  ): ParkingInfo[] {
    console.log(`Merging data: ${lots.length} lots, ${availability.length} availability records`);
    
    const availabilityMap = new Map<string, ParkingAvailability>();
    
    // Handle case where availability might not be an array
    if (Array.isArray(availability)) {
      availability.forEach((a) => availabilityMap.set(a.CarParkID, a));
      console.log(`Availability map size: ${availabilityMap.size}`);
    } else {
      console.warn('Availability data is not an array:', availability);
    }

    return lots
      .map((lot) => {
        // Get position (handle both Position and CarParkPosition)
        const position = lot.Position || lot.CarParkPosition;
        if (!position) {
          console.warn(`No position for lot: ${lot.CarParkID}`);
          return null;
        }

        const avail = availabilityMap.get(lot.CarParkID);
        if (!avail) {
          console.log(`No availability data for: ${lot.CarParkID} (${lot.CarParkName?.Zh_tw})`);
        }
        
        const distance = this.calculateDistance(
          userLat,
          userLon,
          position.PositionLat,
          position.PositionLon
        );

        // 取得描述和收費資訊（優先使用 availability 的資料，因為它更完整）
        const description = avail?.Description || lot.Description || '';
        const fareDescription = avail?.FareDescription || 
          (typeof lot.FareDescription === 'string' ? lot.FareDescription : (lot.FareDescription?.Zh_tw || ''));
        
        // 解析特殊車位
        const specialSpaces = this.parseSpecialSpaces(description);
        
        // 解析收費資訊
        const fareInfo = this.parseFareInfo(fareDescription);

        // 優先使用 availability 的 TotalSpaces，因為它是即時資料
        const totalSpaces = avail?.TotalSpaces ?? lot.TotalSpaces ?? 0;
        const availableSpaces = avail?.AvailableSpaces ?? -1;

        return {
          id: lot.CarParkID,
          name: lot.CarParkName?.Zh_tw || lot.CarParkName?.En || 'Unknown',
          address: avail?.Address || lot.Address || '地址未提供',
          latitude: position.PositionLat,
          longitude: position.PositionLon,
          distance,
          totalSpaces,
          availableSpaces,
          fareInfo: fareDescription || '收費資訊未提供',
          updateTime: avail?.UpdateTime || '',
          
          // 特殊車位
          heavyMotorcycleSpaces: specialSpaces.heavyMotorcycle,
          chargingSpaces: specialSpaces.charging,
          handicapSpaces: specialSpaces.handicap,
          womenChildrenSpaces: specialSpaces.womenChildren,
          
          // 收費細節
          hourlyRate: fareInfo.hourlyRate,
          monthlyRate: fareInfo.monthlyRate,
          motorcycleMonthlyRate: fareInfo.motorcycleMonthlyRate,
          
          // 原始資料
          description,
          fareDescription,
          serviceTime: lot.ServiceTime,
          parkingCategory: 'offstreet' as const,
        };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null) as ParkingInfo[];
  }

  private parseSpecialSpaces(description: string): {
    heavyMotorcycle?: number;
    charging?: number;
    handicap?: number;
    womenChildren?: number;
  } {
    const result: any = {};
    
    if (!description) return result;
    
    // 大型重機
    const motorcycleMatch = description.match(/大[型重]?重?機[：:]?(\d+)格/);
    if (motorcycleMatch) {
      const count = parseInt(motorcycleMatch[1]);
      if (count > 0) result.heavyMotorcycle = count;
    }
    
    // 充電格位
    const chargingMatch = description.match(/充電格?位[：:]?(\d+)[格個]/);
    if (chargingMatch) {
      const count = parseInt(chargingMatch[1]);
      if (count > 0) result.charging = count;
    }
    
    // 身心障礙停車位
    const handicapMatch = description.match(/身心障礙停車位(\d+)格/);
    if (handicapMatch) {
      const count = parseInt(handicapMatch[1]);
      if (count > 0) result.handicap = count;
    }
    
    // 孕婦、育有六歲以下兒童停車位
    const womenChildrenMatch = description.match(/孕婦、育有六歲以下兒童停車位(\d+)格/);
    if (womenChildrenMatch) {
      const count = parseInt(womenChildrenMatch[1]);
      if (count > 0) result.womenChildren = count;
    }
    
    return result;
  }

  private parseFareInfo(fareDescription: string): {
    hourlyRate?: string;
    monthlyRate?: string;
    motorcycleMonthlyRate?: string;
  } {
    const result: any = {};
    
    if (!fareDescription) return result;
    
    // 計時收費
    const hourlyMatch = fareDescription.match(/(\d+)元[/／]時/);
    if (hourlyMatch) {
      result.hourlyRate = `${hourlyMatch[1]}元/時`;
    }
    
    // 月租（小型車）
    const monthlyMatch = fareDescription.match(/月租[^0-9]*?(\d+,?\d*)元/);
    if (monthlyMatch) {
      result.monthlyRate = `${monthlyMatch[1]}元/月`;
    }
    
    // 重機月租
    const motorcycleMonthlyMatch = fareDescription.match(/大[型重]?重?機[^0-9]*?(\d+,?\d*)元/);
    if (motorcycleMonthlyMatch) {
      result.motorcycleMonthlyRate = `${motorcycleMonthlyMatch[1]}元/月`;
    }
    
    return result;
  }

  private calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371e3; // Earth radius in meters
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;

    const a =
      Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c;
  }

  private getCityFromCoordinates(latitude: number, longitude: number): string | null {
    // City boundaries ordered from most specific (small) to broadest (large)
    // to avoid overlap issues. TDX API city name values.

    // Keelung
    if (latitude >= 25.09 && latitude <= 25.18 && longitude >= 121.69 && longitude <= 121.80) {
      return 'Keelung';
    }

    // Taipei City
    if (latitude >= 24.96 && latitude <= 25.21 && longitude >= 121.43 && longitude <= 121.67) {
      return 'Taipei';
    }

    // Hsinchu City
    if (latitude >= 24.73 && latitude <= 24.84 && longitude >= 120.89 && longitude <= 121.05) {
      return 'Hsinchu';
    }

    // Chiayi City
    if (latitude >= 23.43 && latitude <= 23.51 && longitude >= 120.39 && longitude <= 120.50) {
      return 'Chiayi';
    }

    // New Taipei City
    if (latitude >= 24.67 && latitude <= 25.30 && longitude >= 121.28 && longitude <= 122.01) {
      return 'NewTaipei';
    }

    // Taoyuan
    if (latitude >= 24.73 && latitude <= 25.12 && longitude >= 121.01 && longitude <= 121.40) {
      return 'Taoyuan';
    }

    // Hsinchu County
    if (latitude >= 24.53 && latitude <= 24.85 && longitude >= 120.85 && longitude <= 121.35) {
      return 'HsinchuCounty';
    }

    // Miaoli County
    if (latitude >= 24.30 && latitude <= 24.68 && longitude >= 120.62 && longitude <= 121.25) {
      return 'MiaoliCounty';
    }

    // Taichung
    if (latitude >= 24.03 && latitude <= 24.47 && longitude >= 120.47 && longitude <= 121.06) {
      return 'Taichung';
    }

    // Changhua County
    if (latitude >= 23.82 && latitude <= 24.18 && longitude >= 120.25 && longitude <= 120.68) {
      return 'ChanghuaCounty';
    }

    // Nantou County
    if (latitude >= 23.63 && latitude <= 24.11 && longitude >= 120.38 && longitude <= 121.32) {
      return 'NantouCounty';
    }

    // Yunlin County
    if (latitude >= 23.50 && latitude <= 23.82 && longitude >= 120.15 && longitude <= 120.73) {
      return 'YunlinCounty';
    }

    // Chiayi County
    if (latitude >= 23.24 && latitude <= 23.60 && longitude >= 120.30 && longitude <= 120.77) {
      return 'ChiayiCounty';
    }

    // Tainan
    if (latitude >= 22.88 && latitude <= 23.40 && longitude >= 120.04 && longitude <= 120.65) {
      return 'Tainan';
    }

    // Kaohsiung
    if (latitude >= 22.47 && latitude <= 23.47 && longitude >= 120.15 && longitude <= 120.86) {
      return 'Kaohsiung';
    }

    // Pingtung County
    if (latitude >= 21.90 && latitude <= 22.88 && longitude >= 120.36 && longitude <= 120.93) {
      return 'PingtungCounty';
    }

    // Yilan County
    if (latitude >= 24.30 && latitude <= 24.82 && longitude >= 121.35 && longitude <= 121.98) {
      return 'YilanCounty';
    }

    // Hualien County
    if (latitude >= 23.30 && latitude <= 24.35 && longitude >= 121.10 && longitude <= 121.75) {
      return 'HualienCounty';
    }

    // Taitung County
    if (latitude >= 22.30 && latitude <= 23.45 && longitude >= 120.75 && longitude <= 121.55) {
      return 'TaitungCounty';
    }

    // Penghu County
    if (latitude >= 23.20 && latitude <= 23.80 && longitude >= 119.30 && longitude <= 119.72) {
      return 'PenghuCounty';
    }

    // Kinmen County
    if (latitude >= 24.38 && latitude <= 24.52 && longitude >= 118.20 && longitude <= 118.45) {
      return 'KinmenCounty';
    }

    // Lienchiang County (Matsu)
    if (latitude >= 25.94 && latitude <= 26.38 && longitude >= 119.88 && longitude <= 120.51) {
      return 'LienchiangCounty';
    }

    return null;
  }

  parseGoogleMapsUrl(url: string): { latitude: number; longitude: number } | null {
    try {
      let decoded = url;
      try {
        decoded = decodeURIComponent(url);
      } catch {
        decoded = url;
      }

      // Pattern 1: @latitude,longitude (most common)
      const coordPattern = /@(-?\d+\.\d+),(-?\d+\.\d+)/;
      const match = decoded.match(coordPattern) || url.match(coordPattern);
      if (match) {
        return { latitude: parseFloat(match[1]), longitude: parseFloat(match[2]) };
      }

      // Pattern 2: !3d<lat>!4d<lon> (embedded in URL or HTML)
      const altPattern = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/;
      const altMatch = decoded.match(altPattern) || url.match(altPattern);
      if (altMatch) {
        return { latitude: parseFloat(altMatch[1]), longitude: parseFloat(altMatch[2]) };
      }

      // Pattern 2b: !2d<lon>!3d<lat> (alternative protobuf order in Google Maps)
      const altPattern2 = /!2d(-?\d+\.\d+)!3d(-?\d+\.\d+)/;
      const altMatch2 = decoded.match(altPattern2) || url.match(altPattern2);
      if (altMatch2) {
        const v1 = parseFloat(altMatch2[1]);
        const v2 = parseFloat(altMatch2[2]);
        // Lat: -90~90, Lng: -180~180 (In Taiwan, Lng is ~119~122, Lat is ~21~26)
        if (Math.abs(v1) > 90 && Math.abs(v2) <= 90) {
          return { latitude: v2, longitude: v1 };
        } else if (Math.abs(v2) > 90 && Math.abs(v1) <= 90) {
          return { latitude: v1, longitude: v2 };
        }
      }

      // Pattern 3: ?q=lat,lon or &q=lat,lon or loc:lat,lon
      const qPattern = /[?&]q=(?:loc:)?(-?\d+\.\d+),(-?\d+\.\d+)/;
      const qMatch = decoded.match(qPattern) || url.match(qPattern);
      if (qMatch) {
        return { latitude: parseFloat(qMatch[1]), longitude: parseFloat(qMatch[2]) };
      }

      // Pattern 4: ll=lat,lon or sll=lat,lon (Google Maps & Apple Maps)
      const llPattern = /[?&]s?ll=(-?\d+\.\d+),(-?\d+\.\d+)/;
      const llMatch = decoded.match(llPattern) || url.match(llPattern);
      if (llMatch) {
        return { latitude: parseFloat(llMatch[1]), longitude: parseFloat(llMatch[2]) };
      }
      
      // Pattern 5: center=lat,lon (supports comma or %2C, only for URLs, not HTML)
      if (!url.includes('<html') && !url.includes('<!DOCTYPE') && !url.includes('<meta')) {
        const centerPattern = /[?&]center=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/;
        const centerMatch = decoded.match(centerPattern) || url.match(centerPattern);
        if (centerMatch) {
          return { latitude: parseFloat(centerMatch[1]), longitude: parseFloat(centerMatch[2]) };
        }
      }

      // Pattern 5b: destination=lat,lon or query=lat,lon (only for URLs, not HTML)
      if (!url.includes('<html') && !url.includes('<!DOCTYPE') && !url.includes('<meta')) {
        const destPattern = /[?&](?:destination|query)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/;
        const destMatch = decoded.match(destPattern) || url.match(destPattern);
        if (destMatch) {
          return { latitude: parseFloat(destMatch[1]), longitude: parseFloat(destMatch[2]) };
        }
      }

      // Pattern 6: [null,null,lat,lon] in Google Maps JS data (common in HTML source)
      const jsArrayPattern = /\[null,null,(-?\d+\.\d{4,}),(-?\d+\.\d{4,})\]/;
      const jsArrayMatch = url.match(jsArrayPattern);
      if (jsArrayMatch) {
        return { latitude: parseFloat(jsArrayMatch[1]), longitude: parseFloat(jsArrayMatch[2]) };
      }

      // Pattern 7: "lat":22.995,"lng":120.196 or similar JSON patterns
      const jsonPattern = /"lat(?:itude)?":\s*(-?\d+\.\d+).*?"lng|lon(?:gitude)?":\s*(-?\d+\.\d+)/;
      const jsonMatch = url.match(jsonPattern);
      if (jsonMatch) {
        return { latitude: parseFloat(jsonMatch[1]), longitude: parseFloat(jsonMatch[2]) };
      }

      // Pattern 8: Google Maps APP_INITIALIZATION_STATE with coordinates like [0,0,lat,lon]
      const appInitPattern = /APP_INITIALIZATION_STATE.*?\[\d+[^[]*\[[\d.e-]+,[\d.e-]+,(-?\d+\.\d{4,}),(-?\d+\.\d{4,})\]/s;
      const appInitMatch = url.match(appInitPattern);
      if (appInitMatch) {
        return { latitude: parseFloat(appInitMatch[1]), longitude: parseFloat(appInitMatch[2]) };
      }

      return null;
    } catch (error) {
      console.error('Error parsing Google Maps URL:', error);
      return null;
    }
  }

  async parseGoogleMapsUrlWithRedirect(url: string): Promise<{ latitude: number; longitude: number } | null> {
    try {
      // Clean trailing punctuation that might come from chat messages
      let cleanUrl = url.trim().replace(/[),.!?;:，。！？]+$/, '');
      console.log('parseGoogleMapsUrlWithRedirect input:', url, '-> clean:', cleanUrl);

      // 1. First try direct parsing on original URL (preserves ?q=, ?ll= etc.)
      const directResult = this.parseGoogleMapsUrl(cleanUrl);
      if (directResult) {
        return directResult;
      }

      // Check if it's a short link or redirectable URL
      const isShortOrRedirect = /maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/maps|tinyurl\.com|bit\.ly|t\.co|maps\.apple\.com|google\.com\/maps/.test(cleanUrl);

      if (isShortOrRedirect) {
        console.log('Detected map/short link, following redirect...');

        // Remove tracking query parameters only for short links (e.g., ?g_st=ac, ?si=...)
        if (/maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/maps|bit\.ly|tinyurl\.com/.test(cleanUrl)) {
          cleanUrl = cleanUrl.split('?')[0];
        }
        
        // Use manual redirect to capture intermediate URLs
        let currentUrl = cleanUrl;
        let lastRedirectUrl = '';
        for (let i = 0; i < 5; i++) {
          const response = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
            },
          });
          
          const location = response.headers.get('location');
          console.log(`Redirect step ${i}: status=${response.status}, location=${location?.substring(0, 200)}`);
          
          if (location) {
            // Normalize relative redirect URL if needed
            const nextUrl = location.startsWith('http') ? location : new URL(location, currentUrl).toString();

            // Try parsing the redirect location URL
            const locationResult = this.parseGoogleMapsUrl(nextUrl);
            if (locationResult) {
              console.log('Parsed coordinates from redirect location');
              return locationResult;
            }
            lastRedirectUrl = nextUrl;
            currentUrl = nextUrl;
          } else {
            // No more redirects, try parsing the final URL and body
            const finalUrl = response.url || currentUrl;
            console.log('Final URL:', finalUrl.substring(0, 200));
            
            const finalResult = this.parseGoogleMapsUrl(finalUrl);
            if (finalResult) {
              return finalResult;
            }

            // Parse HTML body for coordinates or Google preview endpoint
            const html = await response.text();
            console.log('HTML body length:', html.length);

            // 1. Check Google Maps preview endpoint preload link (most reliable for Google Maps place redirects)
            const previewUrl = extractGooglePreviewUrl(html);
            if (previewUrl) {
              console.log('Found Google preview URL, fetching details...');
              const previewResult = await fetchGooglePreviewData(previewUrl);
              if (previewResult) {
                console.log('Parsed coordinates from Google preview endpoint:', previewResult.latitude, previewResult.longitude);
                return { latitude: previewResult.latitude, longitude: previewResult.longitude };
              }
            }
            
            // 2. Direct coordinate pattern matching in HTML body
            const htmlResult = this.parseGoogleMapsUrl(html);
            if (htmlResult) {
              console.log('Parsed coordinates from HTML body');
              return htmlResult;
            }

            // 3. Fallback: geocode address from URL
            const addressUrl = lastRedirectUrl || currentUrl;
            if (/\/maps\/(?:place|search)\/|[?&]address=|[?&]q=/.test(addressUrl)) {
              const geocodeResult = await this.geocodeFromMapsUrl(addressUrl);
              if (geocodeResult) {
                console.log('Parsed coordinates from geocoding address');
                return geocodeResult;
              }
            }
            break;
          }
        }

        // Last resort: extract address from the redirect URL and geocode it
        const addressUrl = lastRedirectUrl || currentUrl;
        const geocodeResult = await this.geocodeFromMapsUrl(addressUrl);
        if (geocodeResult) {
          console.log('Parsed coordinates from geocoding address');
          return geocodeResult;
        }
      }

      return null;
    } catch (error) {
      console.error('Error parsing Google Maps URL with redirect:', error);
      return null;
    }
  }

  private async geocodeFromMapsUrl(url: string): Promise<{ latitude: number; longitude: number } | null> {
    try {
      // Extract address/query from Google Maps or Apple Maps place URL
      let rawAddress = '';

      const placeMatch = url.match(/\/maps\/place\/([^/?]+)/);
      const searchMatch = url.match(/\/maps\/search\/([^/?]+)/);
      const addressParamMatch = url.match(/[?&]address=([^&]+)/);
      const qParamMatch = url.match(/[?&]q=([^&]+)/);

      if (placeMatch) {
        rawAddress = placeMatch[1];
      } else if (searchMatch) {
        rawAddress = searchMatch[1];
      } else if (addressParamMatch) {
        rawAddress = addressParamMatch[1];
      } else if (qParamMatch) {
        const decodedQ = decodeURIComponent(qParamMatch[1]);
        if (!/^-?\d+\.\d+,-?\d+\.\d+$/.test(decodedQ)) {
          rawAddress = qParamMatch[1];
        }
      }

      if (!rawAddress) return null;

      let address = decodeURIComponent(rawAddress).replace(/\+/g, ' ');
      console.log('Raw address from URL:', address);

      // Remove leading postal code
      address = address.replace(/^\d{3,6}\s*/, '').trim();

      // 1. Try searchPoi first (uses Google search + cloud-friendly preview endpoint)
      const poiResult = await searchPoi(address);
      if (poiResult) {
        console.log('Geocoded coordinates from searchPoi:', poiResult.latitude, poiResult.longitude);
        return { latitude: poiResult.latitude, longitude: poiResult.longitude };
      }

      const headers = {
        'User-Agent': 'TrafficBot/1.0 (https://github.com/CokeFever/TrafficBot; contact:bot@ixo.app)',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      };

      const queryNominatim = async (params: URLSearchParams) => {
        try {
          const nominatimUrl = `https://nominatim.openstreetmap.org/search?${params.toString()}`;
          const response = await fetch(nominatimUrl, { headers });
          if (!response.ok) return null;
          const results = await response.json();
          if (results && results.length > 0) {
            const lat = parseFloat(results[0].lat);
            const lon = parseFloat(results[0].lon);
            return { latitude: lat, longitude: lon };
          }
          return null;
        } catch {
          return null;
        }
      };

      // Parse structured Taiwan address: city(市/縣) + district(區/鄉/鎮/市) + [optional 村/里] + street + number(號) + [optional POI]
      const twAddressMatch = address.match(/^(.+?[市縣])(.+?[區鄉鎮市])(?:.+?[村里])?(.+?)(\d+)號(?:\s*(.*))?$/);
      
      if (twAddressMatch) {
        const city = twAddressMatch[1];
        const district = twAddressMatch[2];
        let street = twAddressMatch[3].replace(/^.+?[村里]/, '').trim();
        const number = twAddressMatch[4];
        const poi = (twAddressMatch[5] || '').trim();
        
        console.log(`Parsed address: city=${city}, district=${district}, street=${street}, number=${number}, poi=${poi}`);
        
        // 1. Structured query with house number and clean street
        const res1 = await queryNominatim(new URLSearchParams({
          street: `${number} ${street}`,
          city: city,
          county: district,
          format: 'json',
          limit: '1',
          countrycodes: 'tw',
        }));
        if (res1) {
          console.log('Geocoded coordinates (structured):', res1.latitude, res1.longitude);
          return res1;
        }
        
        // 2. Structured query with street only
        const res2 = await queryNominatim(new URLSearchParams({
          street: street,
          city: city,
          county: district,
          format: 'json',
          limit: '1',
          countrycodes: 'tw',
        }));
        if (res2) {
          console.log('Geocoded coordinates (street):', res2.latitude, res2.longitude);
          return res2;
        }

        // 3. Fallback q query with city + district + street
        const res3 = await queryNominatim(new URLSearchParams({
          q: `${city}${district}${street}`,
          format: 'json',
          limit: '1',
          countrycodes: 'tw',
        }));
        if (res3) {
          console.log('Geocoded coordinates (city+district+street):', res3.latitude, res3.longitude);
          return res3;
        }

        // 4. Fallback with POI name if present
        if (poi) {
          const res4 = await queryNominatim(new URLSearchParams({
            q: `${city} ${poi.split(' ')[0]}`,
            format: 'json',
            limit: '1',
            countrycodes: 'tw',
          }));
          if (res4) {
            console.log('Geocoded coordinates (poi):', res4.latitude, res4.longitude);
            return res4;
          }
        }
      }

      // Free-form fallback query
      const cleanFallback = address.replace(/\s*[+,-].*$/, '').trim();
      if (cleanFallback.length >= 3) {
        const freeRes = await queryNominatim(new URLSearchParams({
          q: cleanFallback,
          format: 'json',
          limit: '1',
          countrycodes: 'tw',
        }));
        if (freeRes) {
          console.log('Geocoded coordinates (free-form):', freeRes.latitude, freeRes.longitude);
          return freeRes;
        }
      }

      console.log('Nominatim returned no results');
      return null;
    } catch (error) {
      console.error('Geocoding error:', error);
      return null;
    }
  }

  async queryNearbyTraffic(
    latitude: number,
    longitude: number,
    radius: number
  ): Promise<TrafficInfo[]> {
    try {
      const city = this.getCityFromCoordinates(latitude, longitude);

      if (!city) {
        throw new Error('Location is outside supported cities');
      }

      const cacheKey = `traffic:${latitude.toFixed(3)}:${longitude.toFixed(3)}:${radius}`;
      const { data } = await withTdxCache(cacheKey, 60, async () => {
        const token = await this.getAccessToken();
        const [cmsData, vdData] = await Promise.all([
          this.queryCMSData(latitude, longitude, radius, city, token),
          this.queryVDData(latitude, longitude, radius, city, token),
        ]);
        return [...cmsData, ...vdData].sort((a, b) => a.distance - b.distance);
      });

      return data;
    } catch (error) {
      console.error('Error querying traffic:', error);
      throw error;
    }
  }

  private async queryCMSData(
    latitude: number,
    longitude: number,
    radius: number,
    city: string,
    token: string
  ): Promise<TrafficInfo[]> {
    try {
      // Use Basic Tier City endpoints (works on Free Basic Member, cached 24h / 60s)
      const [devicesRes, liveRes] = await Promise.all([
        withTdxCache(`cms:devices:${city}`, 86400, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/CMS/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`CMS City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.CMSs || [];
        }),
        withTdxCache(`cms:live:${city}`, 60, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/CMS/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`CMS Live City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.CMSLives || [];
        }),
      ]);

      const liveMap = new Map<string, any>();
      for (const live of devicesRes.data.length > 0 ? liveRes.data : []) {
        if (live.CMSID) liveMap.set(live.CMSID, live);
      }

      const trafficData: TrafficInfo[] = [];
      for (const device of devicesRes.data) {
        const lat = device.PositionLat ?? device.Position?.PositionLat;
        const lon = device.PositionLon ?? device.Position?.PositionLon;
        if (typeof lat !== 'number' || typeof lon !== 'number') continue;

        const distance = this.calculateDistance(latitude, longitude, lat, lon);
        if (distance > radius) continue;

        const live = liveMap.get(device.CMSID);
        if (!live || live.MessageStatus === 0 || !live.Messages || live.Messages.length === 0) {
          continue;
        }

        const message = live.Messages[0];
        trafficData.push({
          roadName: device.RoadName || '未知路段',
          distance: Math.round(distance),
          speed: 0,
          status: this.getStatusFromMessageType(message.Type),
          messageText: message.Text,
          messageType: message.Type,
          direction: device.RoadDirection,
        });
      }

      return trafficData;
    } catch (error) {
      console.error('CMS query error:', error);
      return [];
    }
  }

  private async queryVDData(
    latitude: number,
    longitude: number,
    radius: number,
    city: string,
    token: string
  ): Promise<TrafficInfo[]> {
    try {
      // Use Basic Tier City endpoints (works on Free Basic Member, cached 24h / 60s)
      const [devicesRes, liveRes] = await Promise.all([
        withTdxCache(`vd:devices:${city}`, 86400, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/VD/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`VD City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.VDs || [];
        }),
        withTdxCache(`vd:live:${city}`, 60, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/VD/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`VD Live City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.VDLives || [];
        }),
      ]);

      const liveMap = new Map<string, any>();
      for (const live of devicesRes.data.length > 0 ? liveRes.data : []) {
        if (live.VDID) liveMap.set(live.VDID, live);
      }

      const trafficData: TrafficInfo[] = [];
      for (const device of devicesRes.data) {
        const lat = device.PositionLat ?? device.Position?.PositionLat;
        const lon = device.PositionLon ?? device.Position?.PositionLon;
        if (typeof lat !== 'number' || typeof lon !== 'number') continue;

        const distance = this.calculateDistance(latitude, longitude, lat, lon);
        if (distance > radius) continue;

        const live = liveMap.get(device.VDID);
        if (!live || !live.LinkFlows || live.LinkFlows.length === 0) continue;

        let totalSpeed = 0;
        let laneCount = 0;
        for (const link of live.LinkFlows) {
          if (link.Lanes) {
            for (const lane of link.Lanes) {
              if (lane.Speed > 0 && lane.Speed !== -99) {
                totalSpeed += lane.Speed;
                laneCount++;
              }
            }
          }
        }

        if (laneCount === 0) continue;

        const avgSpeed = Math.round(totalSpeed / laneCount);
        const roadClass = device.RoadClass || 6;

        trafficData.push({
          roadName: device.RoadName || '未知路段',
          distance: Math.round(distance),
          speed: avgSpeed,
          status: this.classifySpeedByRoadClass(avgSpeed, roadClass),
          roadClass,
        });
      }

      return trafficData;
    } catch (error) {
      console.error('VD query error:', error);
      return [];
    }
  }

  private getStatusFromMessageType(type?: number): 'smooth' | 'slow' | 'congested' {
    // Message types: 1=travel time, 2=congestion, 3=accident, 4=construction, 5=parking, 6=announcement, 7=other
    if (type === 2 || type === 3) return 'congested';
    if (type === 4) return 'slow';
    return 'smooth';
  }

  private classifySpeedByRoadClass(speed: number, roadClass: number): 'smooth' | 'slow' | 'congested' {
    // Handle invalid speed
    if (speed === -99 || speed < 0) return 'smooth';
    
    let thresholds: { smooth: number; slow: number };
    
    switch (roadClass) {
      case 0: // 國道
        thresholds = { smooth: 80, slow: 50 };
        break;
      case 1: // 快速道路
      case 2: // 市區快速道路
        thresholds = { smooth: 60, slow: 40 };
        break;
      case 7: // 匝道
        thresholds = { smooth: 50, slow: 30 };
        break;
      default: // 一般道路
        thresholds = { smooth: 40, slow: 25 };
        break;
    }
    
    if (speed >= thresholds.smooth) return 'smooth';
    if (speed >= thresholds.slow) return 'slow';
    return 'congested';
  }

  /**
   * Find nearby YouBike / public bikeshare stations with live availability.
   */
  async findBikeshare(
    latitude: number,
    longitude: number,
    radius = 800
  ): Promise<
    Array<{
      station_uid: string;
      station_id: string;
      name: string;
      address: string;
      distance_m: number;
      available_rent_bikes: number;
      available_return_bikes: number;
      general_bikes?: number;
      electric_bikes?: number;
      total_capacity?: number;
      service_status: string;
      update_time?: string;
      latitude: number;
      longitude: number;
    }>
  > {
    const token = await this.getAccessToken();
    const city = this.getCityFromCoordinates(latitude, longitude);

    let stations: any[] = [];
    let avails: any[] = [];

    if (city) {
      // Use Basic Tier City endpoints (works on Free Basic Member, cached 24h/60s)
      const [stRes, avRes] = await Promise.all([
        withTdxCache(`bike:stations:${city}`, 86400, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Bike/Station/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`Bike Station City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.Stations || [];
        }),
        withTdxCache(`bike:avail:${city}`, 60, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Bike/Availability/City/${city}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) {
            console.warn(`Bike Availability City/${city} failed: ${res.status}`);
            return [] as any[];
          }
          const json = await res.json();
          return Array.isArray(json) ? json : json.Availabilities || [];
        }),
      ]);
      stations = stRes.data;
      avails = avRes.data;
    } else {
      const spatial = `nearby(${latitude},${longitude},${radius})`;
      const [stationRes, availRes] = await Promise.all([
        fetch(
          `https://tdx.transportdata.tw/api/advanced/v2/Bike/Station/NearBy?$spatialFilter=${spatial}&$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } }
        ),
        fetch(
          `https://tdx.transportdata.tw/api/advanced/v2/Bike/Availability/NearBy?$spatialFilter=${spatial}&$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } }
        ),
      ]);
      stations = stationRes.ok ? await stationRes.json() : [];
      avails = availRes.ok ? await availRes.json() : [];
    }

    const availMap = new Map<string, any>();
    for (const a of Array.isArray(avails) ? avails : []) {
      if (a.StationUID) availMap.set(a.StationUID, a);
    }

    const statusMap: Record<number, string> = {
      0: 'stopped',
      1: 'normal',
      2: 'suspended',
    };

    return (Array.isArray(stations) ? stations : [])
      .map((st: any) => {
        const pos = st.StationPosition;
        if (!pos?.PositionLat || !pos?.PositionLon) return null;
        const dist = Math.round(
          this.calculateDistance(latitude, longitude, pos.PositionLat, pos.PositionLon)
        );
        if (dist > radius) return null;
        const avail = availMap.get(st.StationUID);
        return {
          station_uid: st.StationUID,
          station_id: st.StationID,
          name: st.StationName?.Zh_tw || st.StationName?.En || st.StationID,
          address: st.StationAddress?.Zh_tw || st.StationAddress?.En || '',
          distance_m: dist,
          available_rent_bikes: avail?.AvailableRentBikes ?? -1,
          available_return_bikes: avail?.AvailableReturnBikes ?? -1,
          general_bikes: avail?.AvailableRentBikesDetail?.GeneralBikes,
          electric_bikes: avail?.AvailableRentBikesDetail?.ElectricBikes,
          total_capacity: st.BikesCapacity,
          service_status: statusMap[avail?.ServiceStatus ?? 1] || 'normal',
          update_time: avail?.UpdateTime || avail?.SrcUpdateTime,
          latitude: pos.PositionLat,
          longitude: pos.PositionLon,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.distance_m - b.distance_m);
  }

  /**
   * Check specific parking lot(s) by name keyword or CarParkID in a city (defaults to Taipei if omitted).
   */
  async checkParkingLot(
    query: string,
    city = 'Taipei'
  ): Promise<ParkingInfo[]> {
    const ALLOWED_CITIES = new Set([
      'Taipei', 'NewTaipei', 'Taoyuan', 'Taichung', 'Tainan', 'Kaohsiung',
      'Keelung', 'Hsinchu', 'HsinchuCounty', 'MiaoliCounty', 'ChanghuaCounty',
      'NantouCounty', 'YunlinCounty', 'Chiayi', 'ChiayiCounty', 'PingtungCounty',
      'YilanCounty', 'HualienCounty', 'TaitungCounty', 'KinmenCounty',
      'PenghuCounty', 'LienchiangCounty',
    ]);
    if (!ALLOWED_CITIES.has(city)) {
      throw new Error(`Unsupported city code: ${city}`);
    }

    const token = await this.getAccessToken();
    const trimmed = query.trim().toLowerCase();

    // 1. Primary: Live TDX City Availability + Static CarPark metadata (same live source as find_parking)
    const availList = (
      await withTdxCache(`avail:${city}`, 60, () => this.getParkingAvailability(city, token))
    ).data;

    const staticLots = (
      await withTdxCache(`carparks:${city}`, 86400, async () => {
        const res = await fetch(
          `https://tdx.transportdata.tw/api/basic/v1/Parking/OffStreet/CarPark/City/${city}?$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) return [] as any[];
        const json = await res.json();
        return Array.isArray(json) ? json : json.CarParks || [];
      })
    ).data;

    const staticMap = new Map<string, any>();
    for (const lot of staticLots) {
      if (lot.CarParkID) staticMap.set(lot.CarParkID, lot);
    }

    const matches = availList.filter((a) => {
      const st = staticMap.get(a.CarParkID);
      const name = (a.CarParkName?.Zh_tw || st?.CarParkName?.Zh_tw || '').toLowerCase();
      const id = (a.CarParkID || '').toLowerCase();
      const addr = (a.Address || st?.Address || '').toLowerCase();
      return id === trimmed || name.includes(trimmed) || addr.includes(trimmed);
    });

    if (matches.length > 0) {
      // Enrich Taipei static metadata from TCMSV_alldesc (24h cached) when TDX CarPark/City lacks coords/address/fare
      const tcmsvDescMap = new Map<string, any>();
      if (city === 'Taipei') {
        try {
          const descRes = await withTdxCache('tcmsv:desc', 86400, async () => {
            const res = await fetch('https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_alldesc.json');
            if (!res.ok) return [] as any[];
            const json = await res.json();
            return json.data?.park || [];
          });
          for (const p of descRes.data) {
            const rawId = String(p.id || '');
            if (rawId) {
              tcmsvDescMap.set(rawId, p);
              const padded = rawId.toUpperCase().startsWith('TPE')
                ? rawId.toUpperCase()
                : `TPE${rawId.padStart(4, '0')}`;
              tcmsvDescMap.set(padded, p);
            }
          }
        } catch {
          // Ignore enrichment error
        }
      }

      return matches.slice(0, 10).map((a) => {
        const st = staticMap.get(a.CarParkID);
        const td = tcmsvDescMap.get(String(a.CarParkID).toUpperCase()) || tcmsvDescMap.get(String(a.CarParkID));
        const pos = a.CarParkPosition || st?.CarParkPosition || st?.Position;
        let lat = pos?.PositionLat || 0;
        let lon = pos?.PositionLon || 0;
        if ((!lat || !lon) && td?.tw97x && td?.tw97y) {
          const wgs = this.twd97ToWgs84(Number(td.tw97x), Number(td.tw97y));
          lat = wgs.lat;
          lon = wgs.lon;
        }
        const fareDesc =
          (typeof st?.FareDescription === 'string'
            ? st.FareDescription
            : st?.FareDescription?.Zh_tw) ||
          a.FareDescription ||
          td?.payex ||
          '';
        const fareInfo = this.parseFareInfo(fareDesc);
        return {
          id: a.CarParkID,
          name: a.CarParkName?.Zh_tw || st?.CarParkName?.Zh_tw || td?.name || a.CarParkID,
          address: a.Address || st?.Address || td?.address || '',
          latitude: lat,
          longitude: lon,
          distance: 0,
          totalSpaces: a.TotalSpaces ?? st?.TotalSpaces ?? (td?.totalcar ? Number(td.totalcar) : 0),
          availableSpaces: a.AvailableSpaces ?? -1,
          fareInfo: fareDesc || '收費資訊未提供',
          updateTime: a.UpdateTime || '',
          parkingCategory: 'offstreet',
          description: a.Description || st?.Description || td?.summary || '',
          fareDescription: fareDesc,
          serviceTime: a.ServiceTime || st?.ServiceTime || td?.serviceTime || '',
          hourlyRate: fareInfo.hourlyRate,
          monthlyRate: fareInfo.monthlyRate,
        };
      });
    }

    // 2. Fallback for Taipei if TDX didn't match
    if (city === 'Taipei') {
      try {
        const [descData, availData] = await Promise.all([
          withTdxCache('tcmsv:desc', 86400, async () => {
            const res = await fetch('https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_alldesc.json');
            if (!res.ok) return [] as any[];
            const json = await res.json();
            return json.data?.park || [];
          }),
          withTdxCache('tcmsv:avail', 60, async () => {
            const res = await fetch('https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_allavailable.json');
            if (!res.ok) return [] as any[];
            const json = await res.json();
            return json.data?.park || [];
          }),
        ]);

        const availMap = new Map<string, any>();
        for (const a of availData.data) {
          if (a.id) availMap.set(String(a.id), a);
        }

        const tcmsvMatches = descData.data
          .filter((p: any) => {
            const name = (p.name || '').toLowerCase();
            const id = String(p.id || '').toLowerCase();
            const addr = (p.address || '').toLowerCase();
            return id === trimmed || `tpe${id.padStart(4, '0')}` === trimmed || name.includes(trimmed) || addr.includes(trimmed);
          })
          .slice(0, 10)
          .map((p: any) => {
            const rawId = String(p.id);
            const paddedId = rawId.toUpperCase().startsWith('TPE')
              ? rawId.toUpperCase()
              : `TPE${rawId.padStart(4, '0')}`;
            const avail = availMap.get(rawId) || availMap.get(paddedId);
            const coords = this.twd97ToWgs84(Number(p.tw97x || 0), Number(p.tw97y || 0));
            const fareDesc = p.payex || '';
            const fareInfo = this.parseFareInfo(fareDesc);
            return {
              id: paddedId,
              name: p.name || rawId,
              address: p.address || '',
              latitude: coords.lat,
              longitude: coords.lon,
              distance: 0,
              totalSpaces: Number(p.totalcar ?? 0),
              availableSpaces: avail?.availablecar !== undefined ? Number(avail.availablecar) : -1,
              fareInfo: fareDesc || '收費資訊未提供',
              updateTime: avail?.updatetime || '',
              parkingCategory: 'offstreet' as const,
              description: p.summary || '',
              fareDescription: fareDesc,
              serviceTime: p.serviceTime || '',
              hourlyRate: fareInfo.hourlyRate,
              monthlyRate: fareInfo.monthlyRate,
              chargingSpaces: avail?.ChargeStation > 0 ? Number(avail.ChargeStation) : undefined,
              handicapSpaces: avail?.availablehandicap >= 0 ? Number(avail.availablehandicap) : undefined,
              womenChildrenSpaces: avail?.availablepregnancy >= 0 ? Number(avail.availablepregnancy) : undefined,
            } as ParkingInfo;
          });

        if (tcmsvMatches.length > 0) return tcmsvMatches;
      } catch (err) {
        console.warn('TCMSV checkParkingLot fallback failed:', err);
      }
    }

    return [];
  }

  /**
   * Query Taiwan Freeway live traffic conditions & CMS/incident messages.
   */
  async queryFreewayTraffic(
    freewayNameFilter?: string
  ): Promise<{
    congested_sections: Array<{
      section_id: string;
      section_name: string;
      road_name: string;
      direction: string;
      travel_speed_kmh: number;
      congestion_level: string;
      travel_time_sec?: number;
      update_time?: string;
    }>;
    cms_alerts: Array<{
      cms_id: string;
      road_name: string;
      message: string;
      message_type: number;
    }>;
    total_sections_checked: number;
  }> {
    const token = await this.getAccessToken();

    // 1. Static Freeway Sections (cached 24h) - use v2 key so old empty/partial cache isn't reused
    const sectionMap = (
      await withTdxCache('freeway:sections:v2', 86400, async () => {
        const res = await fetch(
          'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Section/Freeway?$format=JSON',
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) {
          console.warn(`Freeway Section API failed: ${res.status}`);
          return {} as Record<string, any>;
        }
        const json = await res.json();
        const list = Array.isArray(json)
          ? json
          : json.Sections || json.SectionList || Object.values(json).find(Array.isArray) || [];
        const map: Record<string, any> = {};
        const toText = (v: any) => (typeof v === 'string' ? v : v?.Zh_tw || v?.En || '');
        for (const s of list) {
          if (s.SectionID) {
            const road = toText(s.RoadName);
            const start = toText(s.SectionStart || s.Start);
            const end = toText(s.SectionEnd || s.End);
            const sectionDesc =
              toText(s.SectionName) ||
              toText(s.RoadSection) ||
              (start && end ? `${start}－${end}` : s.SectionID);
            map[s.SectionID] = {
              name: sectionDesc,
              road,
              direction: toText(s.RoadDirection),
            };
          }
        }
        return map;
      })
    ).data;

    // 2. Live Freeway Traffic (cached 60s)
    const liveList = (
      await withTdxCache('freeway:live', 60, async () => {
        const res = await fetch(
          'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/Freeway?$format=JSON',
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) {
          console.warn(`Freeway Live API failed: ${res.status}`);
          return [] as any[];
        }
        const json = await res.json();
        return Array.isArray(json) ? json : json.LiveTraffics || [];
      })
    ).data;

    // 3. Freeway CMS messages (cached 60s)
    const cmsList = (
      await withTdxCache('freeway:cms', 60, async () => {
        const res = await fetch(
          'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/CMS/Freeway?$format=JSON',
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) {
          console.warn(`Freeway CMS API failed: ${res.status}`);
          return [] as any[];
        }
        const json = await res.json();
        return Array.isArray(json) ? json : json.CMSLives || [];
      })
    ).data;

    const deriveRoadFromId = (id: string): string => {
      const m = String(id).match(/^N(\d+)/i);
      if (m) return `國道${m[1]}號`;
      if (/^0001|^1000/.test(id)) return '國道1號';
      if (/^0003|^3000/.test(id)) return '國道3號';
      if (/^0005|^5000/.test(id)) return '國道5號';
      return '';
    };

    const normalizeNum = (s: string) =>
      s
        .replace(/國道1號|國一/g, '國道一號')
        .replace(/國道2號|國二/g, '國道二號')
        .replace(/國道3號|國三/g, '國道三號')
        .replace(/國道4號|國四/g, '國道四號')
        .replace(/國道5號|國五/g, '國道五號')
        .toLowerCase();

    const filterNorm = freewayNameFilter ? normalizeNum(freewayNameFilter.trim()) : '';

    const sections = liveList
      .map((item: any) => {
        const meta = sectionMap[item.SectionID] || {};
        const roadName = meta.road || deriveRoadFromId(item.SectionID);
        const speed = Number(item.TravelSpeed ?? -1);
        const levelNum = Number(item.CongestionLevel ?? 1);
        const levelLabel =
          levelNum >= 4
            ? 'congested'
            : levelNum === 3
            ? 'slow'
            : levelNum === 2
            ? 'moderate'
            : 'smooth';
        return {
          section_id: item.SectionID,
          section_name: meta.name || item.SectionID,
          road_name: roadName,
          direction: meta.direction || '',
          travel_speed_kmh: speed,
          congestion_level: levelLabel,
          congestion_level_code: levelNum,
          travel_time_sec: item.TravelTime,
          update_time: item.DataCollectTime,
        };
      })
      .filter((s: any) => {
        if (!filterNorm) return true;
        return (
          normalizeNum(s.road_name).includes(filterNorm) ||
          normalizeNum(s.section_name).includes(filterNorm) ||
          s.section_id.toLowerCase().includes(filterNorm)
        );
      });

    // Prioritize congested/slow sections, or top 25 if filtered
    const congested = sections
      .filter((s: any) => (filterNorm ? true : s.congestion_level_code >= 3 || (s.travel_speed_kmh > 0 && s.travel_speed_kmh < 60)))
      .sort((a: any, b: any) => a.travel_speed_kmh - b.travel_speed_kmh)
      .slice(0, 25);

    const cmsAlerts = cmsList
      .flatMap((c: any) => {
        const cmsId = String(c.CMSID || '');
        const cmsRoadMatch = cmsId.match(/CMS-N(\d+)/i);
        const derivedRoad = cmsRoadMatch ? `國道${cmsRoadMatch[1]}號` : '';
        const roadName = c.RoadName || derivedRoad;
        return (c.Messages || [])
          .filter((m: any) => {
            if (!m.Text) return false;
            if (filterNorm) {
              return (
                normalizeNum(roadName).includes(filterNorm) ||
                normalizeNum(m.Text).includes(filterNorm) ||
                cmsId.toLowerCase().includes(filterNorm)
              );
            }
            return m.Type === 2 || m.Type === 3 || m.Type === 4;
          })
          .map((m: any) => ({
            cms_id: cmsId,
            road_name: roadName,
            message: m.Text,
            message_type: m.Type ?? 0,
          }));
      })
      .slice(0, 15);

    return {
      congested_sections: congested,
      cms_alerts: cmsAlerts,
      total_sections_checked: sections.length,
    };
  }

  /**
   * Query real-time Taiwan bus arrival times (ETA) by route name, stop name, or coordinates.
   * Uses TDX Basic v2 Bus APIs (works on Free Basic Member tier).
   */
  async queryBusEta(params: {
    city?: string;
    routeName?: string;
    stopName?: string;
    latitude?: number;
    longitude?: number;
    radius?: number;
  }): Promise<{
    city: string;
    mode: 'route' | 'stop' | 'nearby';
    arrivals: Array<{
      route_name: string;
      stop_name: string;
      direction: 'outbound' | 'inbound' | 'loop' | 'unknown';
      stop_status: string;
      estimate_minutes?: number;
      estimate_seconds?: number;
      plate_numb?: string;
      distance_m?: number;
      update_time?: string;
    }>;
    nearby_stops?: Array<{
      name: string;
      distance_m: number;
      latitude: number;
      longitude: number;
    }>;
  }> {
    const ALLOWED_CITIES = new Set([
      'Taipei', 'NewTaipei', 'Taoyuan', 'Taichung', 'Tainan', 'Kaohsiung',
      'Keelung', 'Hsinchu', 'HsinchuCounty', 'MiaoliCounty', 'ChanghuaCounty',
      'NantouCounty', 'YunlinCounty', 'Chiayi', 'ChiayiCounty', 'PingtungCounty',
      'YilanCounty', 'HualienCounty', 'TaitungCounty', 'KinmenCounty',
      'PenghuCounty', 'LienchiangCounty',
    ]);

    let city = params.city || 'Taipei';
    if (params.latitude !== undefined && params.longitude !== undefined && !params.city) {
      city = this.getCityFromCoordinates(params.latitude, params.longitude) || 'Taipei';
    }
    if (!ALLOWED_CITIES.has(city)) {
      throw new Error(`Unsupported city code: ${city}`);
    }

    const token = await this.getAccessToken();
    const statusMap: Record<number, string> = {
      0: 'normal',
      1: 'not_started',
      2: 'traffic_control_skip',
      3: 'last_bus_passed',
      4: 'no_service_today',
    };
    const dirMap: Record<number, 'outbound' | 'inbound' | 'loop' | 'unknown'> = {
      0: 'outbound',
      1: 'inbound',
      2: 'loop',
    };

    const mapEtaItem = (item: any, dist?: number) => {
      const estSec = typeof item.EstimateTime === 'number' ? item.EstimateTime : undefined;
      return {
        route_name: item.RouteName?.Zh_tw || item.RouteName?.En || '',
        stop_name: item.StopName?.Zh_tw || item.StopName?.En || '',
        direction: dirMap[item.Direction] || 'unknown',
        stop_status: statusMap[item.StopStatus ?? 0] || 'normal',
        estimate_minutes: estSec !== undefined ? Math.max(0, Math.round(estSec / 60)) : undefined,
        estimate_seconds: estSec,
        plate_numb: item.PlateNumb || undefined,
        distance_m: dist,
        update_time: item.UpdateTime || item.SrcUpdateTime || undefined,
      };
    };

    // Case 1: Route name provided -> query City or InterCity (4-digit highway/intercity routes like 9026, 1815)
    if (params.routeName && params.routeName.trim()) {
      const routeQuery = params.routeName.trim();
      const isLikelyInterCity = /^\d{4}/.test(routeQuery);

      const fetchRouteEta = async (scope: 'city' | 'intercity') => {
        const cacheKey =
          scope === 'intercity'
            ? `bus:eta:intercity:${routeQuery}`
            : `bus:eta:route:${city}:${routeQuery}`;
        const url =
          scope === 'intercity'
            ? `https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/InterCity/${encodeURIComponent(
                routeQuery
              )}?$format=JSON`
            : `https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/City/${city}/${encodeURIComponent(
                routeQuery
              )}?$format=JSON`;
        return (
          await withTdxCache(cacheKey, 30, async () => {
            const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
            if (!res.ok) {
              console.warn(`Bus ETA ${scope} API failed (${routeQuery}): ${res.status}`);
              return [] as any[];
            }
            const json = await res.json();
            return Array.isArray(json) ? json : [];
          })
        ).data;
      };

      const primaryScope: 'city' | 'intercity' =
        isLikelyInterCity && !params.city ? 'intercity' : 'city';
      let rawEtas = await fetchRouteEta(primaryScope);
      let resolvedCity = primaryScope === 'intercity' ? 'InterCity' : city;

      if ((!Array.isArray(rawEtas) || rawEtas.length === 0) && !params.city) {
        const secondaryScope: 'city' | 'intercity' =
          primaryScope === 'intercity' ? 'city' : 'intercity';
        const fallbackEtas = await fetchRouteEta(secondaryScope);
        if (Array.isArray(fallbackEtas) && fallbackEtas.length > 0) {
          rawEtas = fallbackEtas;
          resolvedCity = secondaryScope === 'intercity' ? 'InterCity' : city;
        }
      }

      const normTai = (s: string) => s.replace(/台/g, '臺').toLowerCase();
      const stopFilter = params.stopName ? normTai(params.stopName.trim()) : '';
      const mapped = (Array.isArray(rawEtas) ? rawEtas : [])
        .filter((item: any) => {
          if (!stopFilter) return true;
          const sn = normTai(item.StopName?.Zh_tw || '');
          return sn.includes(stopFilter);
        })
        .map((item: any) => mapEtaItem(item))
        .sort((a, b) => (a.estimate_seconds ?? 999999) - (b.estimate_seconds ?? 999999))
        .slice(0, 40);

      return { city: resolvedCity, mode: 'route', arrivals: mapped };
    }

    // Case 2: Nearby coordinates or stopName -> resolve stops from 24h cached Stop list, then OData filter ETA
    const stopList = (
      await withTdxCache(`bus:stops:${city}`, 86400, async () => {
        const res = await fetch(
          `https://tdx.transportdata.tw/api/basic/v2/Bus/Stop/City/${city}?$select=StopID,StopName,StopPosition&$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) {
          throw new Error(`Bus Stop City/${city} failed: ${res.status}`);
        }
        const json = await res.json();
        const arr = Array.isArray(json) ? json : [];
        return arr
          .map((s: any) => ({
            id: String(s.StopID || ''),
            name: String(s.StopName?.Zh_tw || ''),
            lat: Number(s.StopPosition?.PositionLat || 0),
            lon: Number(s.StopPosition?.PositionLon || 0),
          }))
          .filter((s: any) => s.name && s.lat && s.lon);
      })
    ).data;

    let candidateStops: Array<{ name: string; distance_m: number; latitude: number; longitude: number }> = [];
    const radius = params.radius ?? 500;

    if (params.latitude !== undefined && params.longitude !== undefined) {
      const byName = new Map<string, { name: string; distance_m: number; latitude: number; longitude: number }>();
      for (const s of stopList) {
        const d = Math.round(this.calculateDistance(params.latitude, params.longitude, s.lat, s.lon));
        if (d <= radius) {
          const prev = byName.get(s.name);
          if (!prev || d < prev.distance_m) {
            byName.set(s.name, { name: s.name, distance_m: d, latitude: s.lat, longitude: s.lon });
          }
        }
      }
      candidateStops = Array.from(byName.values())
        .sort((a, b) => a.distance_m - b.distance_m)
        .slice(0, 5);
    } else if (params.stopName && params.stopName.trim()) {
      const kw = params.stopName.trim().replace(/台/g, '臺').toLowerCase();
      const byName = new Map<string, { name: string; distance_m: number; latitude: number; longitude: number }>();
      for (const s of stopList) {
        if (s.name.replace(/台/g, '臺').toLowerCase().includes(kw) && !byName.has(s.name)) {
          byName.set(s.name, { name: s.name, distance_m: 0, latitude: s.lat, longitude: s.lon });
        }
      }
      candidateStops = Array.from(byName.values())
        .sort((a, b) => a.name.length - b.name.length)
        .slice(0, 3);
    }

    if (candidateStops.length === 0) {
      return {
        city,
        mode: params.latitude !== undefined ? 'nearby' : 'stop',
        arrivals: [],
        nearby_stops: [],
      };
    }

    // Query ETA for up to 3 closest/best-matching stop names via OData $filter
    const targetNames = candidateStops.slice(0, 3).map((s) => s.name);
    const distMap = new Map(candidateStops.map((s) => [s.name, s.distance_m]));
    const filterExpr = targetNames
      .map((n) => `StopName/Zh_tw eq '${n.replace(/'/g, "''")}'`)
      .join(' or ');

    const { data: stopEtas } = await withTdxCache(
      `bus:eta:stops:${city}:${targetNames.join('|')}`,
      30,
      async () => {
        const url = `https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/City/${city}?$filter=${encodeURIComponent(
          filterExpr
        )}&$format=JSON`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) {
          console.warn(`Bus ETA stops filter failed (${city}): ${res.status}`);
          return [] as any[];
        }
        const json = await res.json();
        return Array.isArray(json) ? json : [];
      }
    );

    const arrivals = (Array.isArray(stopEtas) ? stopEtas : [])
      .map((item: any) => {
        const sn = item.StopName?.Zh_tw || '';
        return mapEtaItem(item, distMap.get(sn));
      })
      .sort((a, b) => {
        // Prioritize buses that are actively running (normal) and arriving soonest
        const aActive = a.stop_status === 'normal' && a.estimate_seconds !== undefined ? 0 : 1;
        const bActive = b.stop_status === 'normal' && b.estimate_seconds !== undefined ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return (a.estimate_seconds ?? 999999) - (b.estimate_seconds ?? 999999);
      })
      .slice(0, 40);

    return {
      city,
      mode: params.latitude !== undefined ? 'nearby' : 'stop',
      nearby_stops: candidateStops,
      arrivals,
    };
  }

  /**
   * Query Provincial Highway / Expressway (省道與快速道路) live traffic & CMS alerts.
   */
  async queryHighwayTraffic(params: {
    highwayName?: string;
    scope?: 'freeway' | 'provincial' | 'all';
  }): Promise<{
    scope: string;
    filter: string;
    freeway?: Awaited<ReturnType<TdxApiClient['queryFreewayTraffic']>>;
    provincial_highway?: {
      congested_sections: Array<{
        section_id: string;
        section_name: string;
        road_name: string;
        travel_speed_kmh: number;
        congestion_level: string;
        update_time?: string;
      }>;
      cms_alerts: Array<{
        cms_id: string;
        road_name: string;
        message: string;
        message_type: number;
      }>;
      total_sections_checked: number;
    };
  }> {
    const scope = params.scope || 'all';
    const filter = params.highwayName?.trim() || undefined;
    const out: {
      scope: string;
      filter: string;
      freeway?: Awaited<ReturnType<TdxApiClient['queryFreewayTraffic']>>;
      provincial_highway?: any;
    } = {
      scope,
      filter: filter || 'all_congested',
    };

    if (scope === 'freeway' || scope === 'all') {
      out.freeway = await this.queryFreewayTraffic(filter);
    }

    if (scope === 'provincial' || scope === 'all') {
      const token = await this.getAccessToken();
      const [sectionMap, liveList, cmsList] = await Promise.all([
        withTdxCache('highway:sections', 86400, async () => {
          const res = await fetch(
            'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Section/Highway?$format=JSON',
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) throw new Error(`Highway Section API failed: ${res.status}`);
          const json = await res.json();
          const list = Array.isArray(json) ? json : json.Sections || Object.values(json).find(Array.isArray) || [];
          const map: Record<string, any> = {};
          const toText = (v: any) => (typeof v === 'string' ? v : v?.Zh_tw || v?.En || '');
          for (const s of list) {
            if (s.SectionID) {
              map[s.SectionID] = {
                name: toText(s.SectionName) || toText(s.RoadSection) || s.SectionID,
                road: toText(s.RoadName),
              };
            }
          }
          return map;
        }).then((r) => r.data),
        withTdxCache('highway:live', 60, async () => {
          const res = await fetch(
            'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/Highway?$format=JSON',
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) return [] as any[];
          const json = await res.json();
          return Array.isArray(json) ? json : json.LiveTraffics || [];
        }).then((r) => r.data),
        withTdxCache('highway:cms', 60, async () => {
          const res = await fetch(
            'https://tdx.transportdata.tw/api/basic/v2/Road/Traffic/Live/CMS/Highway?$format=JSON',
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) return [] as any[];
          const json = await res.json();
          return Array.isArray(json) ? json : json.CMSLives || [];
        }).then((r) => r.data),
      ]);

      const norm = (s: string) => s.replace(/台/g, '臺').toLowerCase();
      const filterNorm = filter ? norm(filter) : '';

      const sections = (Array.isArray(liveList) ? liveList : [])
        .map((item: any) => {
          const meta = sectionMap[item.SectionID] || {};
          const speed = Number(item.TravelSpeed ?? -1);
          const lvl = Number(item.CongestionLevel ?? 1);
          return {
            section_id: item.SectionID,
            section_name: meta.name || item.SectionID,
            road_name: meta.road || '',
            travel_speed_kmh: speed,
            congestion_level: lvl >= 4 ? 'congested' : lvl === 3 ? 'slow' : lvl === 2 ? 'moderate' : 'smooth',
            congestion_level_code: lvl,
            update_time: item.DataCollectTime,
          };
        })
        .filter((s: any) => {
          if (!filterNorm) return true;
          return norm(s.road_name).includes(filterNorm) || norm(s.section_name).includes(filterNorm);
        });

      const congested = sections
        .filter((s: any) => (filterNorm ? true : s.congestion_level_code >= 3 || (s.travel_speed_kmh > 0 && s.travel_speed_kmh < 45)))
        .sort((a: any, b: any) => a.travel_speed_kmh - b.travel_speed_kmh)
        .slice(0, 20);

      const cmsAlerts = (Array.isArray(cmsList) ? cmsList : [])
        .flatMap((c: any) => {
          const cmsId = String(c.CMSID || '');
          const roadName = c.RoadName || '';
          return (c.Messages || [])
            .filter((m: any) => {
              if (!m.Text) return false;
              if (filterNorm) {
                return norm(roadName).includes(filterNorm) || norm(m.Text).includes(filterNorm) || cmsId.toLowerCase().includes(filterNorm);
              }
              return m.Type === 2 || m.Type === 3 || m.Type === 4;
            })
            .map((m: any) => ({
              cms_id: cmsId,
              road_name: roadName,
              message: m.Text,
              message_type: m.Type ?? 0,
            }));
        })
        .slice(0, 15);

      out.provincial_highway = {
        congested_sections: congested,
        cms_alerts: cmsAlerts,
        total_sections_checked: sections.length,
      };
    }

    return out;
  }

  /**
   * Query Taiwan Rail real-time status & schedules (THSR, TRA, Metro).
   */
  async queryRail(params: {
    system: 'thsr' | 'tra' | 'metro';
    station?: string;
    origin?: string;
    destination?: string;
    date?: string;
    timeAfter?: string;
    metroSystem?: 'TRTC' | 'TYMC' | 'TMRT' | 'KRTC' | 'KLRT';
  }): Promise<Record<string, unknown>> {
    const token = await this.getAccessToken();
    const normTai = (s: string) => s.replace(/台/g, '臺').trim().toLowerCase();
    const todayTaipei = new Date(Date.now() + 8 * 3600 * 1000).toISOString().split('T')[0];

    // -----------------------------------------------------------------------
    // 1. THSR (高鐵): Schedule + Live Available Seat Status
    // -----------------------------------------------------------------------
    if (params.system === 'thsr') {
      const trainDate = params.date?.trim() || todayTaipei;
      const originKw = params.origin ? normTai(params.origin) : '';
      const destKw = params.destination ? normTai(params.destination) : '';
      if (!originKw || !destKw) {
        throw new Error('THSR query requires both origin and destination station names (e.g. "台北", "左營")');
      }

      const stations = (
        await withTdxCache('rail:thsr:stations:v2', 86400, async () => {
          const res = await fetch('https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/Station?$format=JSON', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) throw new Error(`THSR Station API failed: ${res.status}`);
          const json = await res.json();
          if (!Array.isArray(json) || json.length === 0) throw new Error('THSR Station API returned empty');
          return json;
        })
      ).data;

      const findStation = (kw: string) =>
        (Array.isArray(stations) ? stations : []).find(
          (s: any) =>
            normTai(s.StationName?.Zh_tw || '').includes(kw) ||
            (s.StationName?.En || '').toLowerCase().includes(kw)
        );

      const origSt = findStation(originKw);
      const destSt = findStation(destKw);
      if (!origSt || !destSt) {
        throw new Error(`Could not match THSR station: ${!origSt ? params.origin : params.destination}`);
      }

      const timetables = (
        await withTdxCache(`rail:thsr:timetable:v2:${trainDate}`, 21600, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/DailyTimetable/TrainDate/${encodeURIComponent(
              trainDate
            )}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) throw new Error(`THSR Timetable API failed: ${res.status}`);
          const json = await res.json();
          if (!Array.isArray(json) || json.length === 0) throw new Error('THSR Timetable API returned empty');
          return json;
        })
      ).data;

      const seatStatuses = (
        await withTdxCache(
          `rail:thsr:seats:od:v1:${origSt.StationID}:${destSt.StationID}:${trainDate}`,
          120,
          async () => {
            const odUrl = `https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/AvailableSeatStatus/Train/OD/${encodeURIComponent(
              origSt.StationID
            )}/to/${encodeURIComponent(destSt.StationID)}/TrainDate/${encodeURIComponent(trainDate)}?$format=JSON`;
            const res = await fetch(odUrl, { headers: { Authorization: `Bearer ${token}` } });
            if (res.ok) {
              const json = await res.json();
              const arr = Array.isArray(json) ? json : json.AvailableSeats || [];
              if (arr.length > 0) return arr;
            }
            // Fallback for today if OD endpoint returns empty
            if (trainDate === todayTaipei) {
              const fbRes = await fetch(
                `https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/AvailableSeatStatusList/${encodeURIComponent(
                  origSt.StationID
                )}?$format=JSON`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              if (fbRes.ok) {
                const fbJson = await fbRes.json();
                return Array.isArray(fbJson) ? fbJson : fbJson.AvailableSeats || [];
              }
            }
            return [] as any[];
          }
        )
      ).data;

      // Build trainNo -> seat status map
      const normTrainNo = (n: unknown) => String(n ?? '').trim().padStart(4, '0');
      const mapSeatCode = (code?: string) => {
        if (!code) return undefined;
        if (code === 'O') return 'available (O)';
        if (code === 'L') return 'limited (L)';
        if (code === 'X') return 'full (X)';
        return code;
      };
      const seatMap = new Map<string, { standard?: string; business?: string }>();
      for (const item of Array.isArray(seatStatuses) ? seatStatuses : []) {
        const list = item.AvailableSeats || (item.TrainNo ? [item] : []);
        for (const s of list) {
          const trainNo = normTrainNo(s.TrainNo);
          if (!trainNo || trainNo === '0000') continue;
          if (Array.isArray(s.StopStations)) {
            const origStop = s.StopStations.find((st: any) => st.StationID === origSt.StationID) || s.StopStations[0];
            if (origStop) {
              seatMap.set(trainNo, {
                standard: mapSeatCode(origStop.StandardSeatStatus),
                business: mapSeatCode(origStop.BusinessSeatStatus),
              });
            }
          } else if (s.StandardSeatStatus || s.BusinessSeatStatus) {
            seatMap.set(trainNo, {
              standard: mapSeatCode(s.StandardSeatStatus),
              business: mapSeatCode(s.BusinessSeatStatus),
            });
          }
        }
      }

      const timeAfter = params.timeAfter?.trim() || '';
      const trains = (Array.isArray(timetables) ? timetables : [])
        .map((t: any) => {
          const stops: any[] = t.StopTimes || [];
          const oIdx = stops.findIndex((st) => st.StationID === origSt.StationID);
          const dIdx = stops.findIndex((st) => st.StationID === destSt.StationID);
          if (oIdx < 0 || dIdx < 0 || oIdx >= dIdx) return null;
          const depTime = stops[oIdx].DepartureTime || stops[oIdx].ArrivalTime || '';
          const arrTime = stops[dIdx].ArrivalTime || stops[dIdx].DepartureTime || '';
          if (timeAfter && depTime < timeAfter) return null;
          const trainNo = String(t.DailyTrainInfo?.TrainNo || '');
          const seats = seatMap.get(normTrainNo(trainNo));
          return {
            train_no: trainNo,
            departure_time: depTime,
            arrival_time: arrTime,
            standard_seat_status: seats?.standard,
            business_seat_status: seats?.business,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => a.departure_time.localeCompare(b.departure_time))
        .slice(0, 25);

      return {
        system: 'thsr',
        train_date: trainDate,
        origin: origSt.StationName?.Zh_tw,
        destination: destSt.StationName?.Zh_tw,
        total_matching: trains.length,
        trains,
      };
    }

    // -----------------------------------------------------------------------
    // 2. TRA (台鐵): v3 StationLiveBoard (live arrival/departure & delay)
    // -----------------------------------------------------------------------
    if (params.system === 'tra') {
      const stationKw = params.station ? normTai(params.station) : params.origin ? normTai(params.origin) : '';
      if (!stationKw) {
        throw new Error('TRA query requires station name (e.g. "台北", "板橋", "新竹")');
      }

      const stations = (
        await withTdxCache('rail:tra:stations:v3_1', 86400, async () => {
          const res = await fetch('https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/Station?$format=JSON', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) throw new Error(`TRA Station API failed: ${res.status}`);
          const json = await res.json();
          const arr = Array.isArray(json) ? json : json.Stations || [];
          if (arr.length === 0) throw new Error('TRA Station API returned empty');
          return arr;
        })
      ).data;

      const st = (Array.isArray(stations) ? stations : []).find(
        (s: any) => normTai(s.StationName?.Zh_tw || '') === stationKw
      ) || (Array.isArray(stations) ? stations : []).find(
        (s: any) => normTai(s.StationName?.Zh_tw || '').includes(stationKw)
      );

      if (!st) {
        throw new Error(`Could not find TRA station: ${params.station || params.origin}`);
      }

      const liveBoards = (
        await withTdxCache(`rail:tra:live:${st.StationID}`, 30, async () => {
          const res = await fetch(
            `https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/StationLiveBoard/Station/${st.StationID}?$format=JSON`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!res.ok) return [] as any[];
          const json = await res.json();
          return Array.isArray(json) ? json : json.StationLiveBoards || [];
        })
      ).data;

      const trains = (Array.isArray(liveBoards) ? liveBoards : [])
        .map((b: any) => ({
          train_no: b.TrainNo,
          train_type: b.TrainTypeName?.Zh_tw || b.TrainTypeCode,
          direction: b.Direction === 0 ? 'clockwise/southbound' : 'counter-clockwise/northbound',
          ending_station: b.EndingStationName?.Zh_tw || '',
          scheduled_arrival: b.ScheduleArrivalTime || undefined,
          scheduled_departure: b.ScheduleDepartureTime || undefined,
          delay_minutes: b.DelayTime ?? 0,
          running_status: b.RunningStatus === 0 ? 'on_time' : b.RunningStatus === 1 ? 'delayed' : 'canceled',
          update_time: b.UpdateTime,
        }))
        .slice(0, 25);

      return {
        system: 'tra',
        station_id: st.StationID,
        station_name: st.StationName?.Zh_tw,
        total_found: trains.length,
        trains,
      };
    }

    // -----------------------------------------------------------------------
    // 3. Metro (捷運): TRTC / TYMC / TMRT / KRTC / KLRT LiveBoard
    // -----------------------------------------------------------------------
    const metroSys = params.metroSystem || 'TRTC';
    const stationKw = params.station ? normTai(params.station) : '';
    const liveMetro = (
      await withTdxCache(`rail:metro:live:${metroSys}`, 30, async () => {
        const res = await fetch(
          `https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LiveBoard/${metroSys}?$format=JSON`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!res.ok) {
          console.warn(`Metro LiveBoard/${metroSys} failed: ${res.status}`);
          return [] as any[];
        }
        const json = await res.json();
        return Array.isArray(json) ? json : [];
      })
    ).data;

    const arrivals = (Array.isArray(liveMetro) ? liveMetro : [])
      .filter((m: any) => {
        if (!stationKw) return true;
        return normTai(m.StationName?.Zh_tw || '').includes(stationKw);
      })
      .map((m: any) => ({
        line_name: m.LineName?.Zh_tw || m.LineID || '',
        station_name: m.StationName?.Zh_tw || '',
        destination: m.DestinationStationName?.Zh_tw || m.TripHeadSign || '',
        estimate_minutes: m.EstimateTime,
        service_status: m.ServiceStatus,
        update_time: m.UpdateTime || m.SrcUpdateTime,
      }))
      .sort((a: any, b: any) => (a.estimate_minutes ?? 999) - (b.estimate_minutes ?? 999))
      .slice(0, 25);

    return {
      system: 'metro',
      metro_system: metroSys,
      station_filter: params.station || undefined,
      total_found: arrivals.length,
      arrivals,
    };
  }

  /**
   * Plan a north-Taiwan (Taipei/New Taipei/Keelung) transit trip.
   *
   * This is intentionally a best-effort planner: bus waits outside the first
   * boarding stop use headway estimates, metro/TRA ride times can be scheduled
   * or estimated, and THSR legs are timetable + seat status only (not per-train
   * live delay). See the `warnings` and `time_source` fields in the response.
   */
  async planTransit(params: {
    origin: { lat: number; lon: number; name?: string };
    destination: { lat?: number; lon?: number; name?: string; text?: string };
    departAt?: string;
    maxTransfers?: number;
    maxWalkM?: number;
    prefer?: 'fastest' | 'fewest_transfers';
    bookedThsr?: { train_no: string; date: string; from_station: string; to_station: string };
  }): Promise<Record<string, unknown>> {
    const BBOX = { minLat: 24.9, maxLat: 25.35, minLon: 121.3, maxLon: 121.95 };
    const CITIES = ['Taipei', 'NewTaipei', 'Keelung'] as const;
    const CORE_BUS_SCOPES = new Set<string>(['Taipei', 'NewTaipei']);
    // Feeder data exists only for these three THSR stations. Taoyuan HSR is
    // outside the north transit bbox and has no feeder dataset.
    const FEEDER_THSR_NAMES = ['南港', '台北', '板橋'];
    const THSR_STATUS_SOURCE = '表定時刻 + 通阻/營運狀態 + 標準/商務餘位；非逐車次即時誤點';

    type TransitStation = { id: string; name: string; en: string; lat: number; lon: number };

    const warnings: string[] = [];
    const nowMs = Date.now();

    const fail = (code: string, message: string): Error => {
      const err = new Error(message) as Error & { code?: string };
      err.code = code;
      return err;
    };
    const inBbox = (lat: number, lon: number) =>
      lat >= BBOX.minLat && lat <= BBOX.maxLat && lon >= BBOX.minLon && lon <= BBOX.maxLon;
    const textOf = (value: any): string =>
      typeof value === 'string' ? value : String(value?.Zh_tw || value?.En || '');
    const norm = (value: any): string =>
      String(value ?? '')
        .replace(/高鐵/g, '')
        .replace(/hsr/gi, '')
        .replace(/臺/g, '台')
        .replace(/\s+/g, '')
        .replace(/站$/i, '')
        .replace(/station$/i, '')
        .toLowerCase();
    const normRoute = (value: any): string =>
      String(value ?? '')
        .replace(/\s+/g, '')
        .replace(/臺/g, '台')
        .toLowerCase();
    const parseClock = (value: any): number | undefined => {
      const match = String(value ?? '').match(/^(\d{1,2}):(\d{2})/);
      if (!match) return undefined;
      const hh = Number(match[1]);
      const mm = Number(match[2]);
      if (!Number.isFinite(hh) || !Number.isFinite(mm) || mm > 59) return undefined;
      return hh * 60 + mm;
    };
    const dayDiff = (dateA: string, dateB: string): number => {
      const a = Date.parse(`${dateA}T00:00:00Z`);
      const b = Date.parse(`${dateB}T00:00:00Z`);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
      return Math.round((a - b) / 86400000);
    };
    const origin = params.origin;
    if (!Number.isFinite(origin?.lat) || !Number.isFinite(origin?.lon)) {
      throw fail('insufficient_data', 'origin requires valid lat/lon');
    }
    if (!inBbox(origin.lat, origin.lon)) {
      throw fail('out_of_scope', '起點不在北北基轉乘規劃範圍');
    }

    // ---- Departure time in Asia/Taipei -------------------------------------
    const nowTaipei = new Date(nowMs + 8 * 3600 * 1000);
    let departDate = nowTaipei.toISOString().slice(0, 10);
    let departMin = nowTaipei.getUTCHours() * 60 + nowTaipei.getUTCMinutes();
    let departAtIso = new Date(nowMs).toISOString();

    if (params.departAt) {
      const raw = String(params.departAt).trim();
      const naiveLocal = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;
      const ms = Date.parse(naiveLocal.test(raw) ? `${raw}+08:00` : raw);
      if (!Number.isFinite(ms)) {
        throw fail('insufficient_data', `Invalid depart_at: ${params.departAt}`);
      }
      const taipei = new Date(ms + 8 * 3600 * 1000);
      departDate = taipei.toISOString().slice(0, 10);
      departMin = taipei.getUTCHours() * 60 + taipei.getUTCMinutes();
      departAtIso = new Date(ms).toISOString();
    }

    const rawMaxTransfers = Number(params.maxTransfers);
    const maxTransfers = Number.isFinite(rawMaxTransfers)
      ? Math.max(0, Math.min(2, Math.floor(rawMaxTransfers)))
      : 2;
    const rawMaxWalk = Number(params.maxWalkM);
    const maxWalkM = Number.isFinite(rawMaxWalk)
      ? clampMaxWalkM(Math.max(100, Math.round(rawMaxWalk)))
      : 1000;
    const prefer = params.prefer === 'fewest_transfers' ? 'fewest_transfers' : 'fastest';

    const token = await this.getAccessToken();
    const fetchJson = async (url: string, label: string): Promise<any> => {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw fail('upstream_error', `${label} failed: ${res.status}`);
      return await res.json();
    };

    // ---- THSR stations (shared cache with queryRail) -----------------------
    const thsrRaw = (
      await withTdxCache('rail:thsr:stations:v2', 86400, async () => {
        const json = await fetchJson(
          'https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/Station?$format=JSON',
          'THSR Station API'
        );
        if (!Array.isArray(json) || json.length === 0) {
          throw fail('upstream_error', 'THSR Station API returned empty');
        }
        return json;
      })
    ).data as any[];

    const thsrStations: TransitStation[] = (Array.isArray(thsrRaw) ? thsrRaw : [])
      .map((s: any) => ({
        id: String(s?.StationID ?? ''),
        name: textOf(s?.StationName),
        en: String(s?.StationName?.En || ''),
        lat: Number(s?.StationPosition?.PositionLat ?? s?.PositionLat ?? 0),
        lon: Number(s?.StationPosition?.PositionLon ?? s?.PositionLon ?? 0),
      }))
      .filter((s) => s.id && s.name && s.lat && s.lon);

    const matchThsrStation = (raw: string): TransitStation | undefined => {
      const kw = norm(raw);
      if (!kw) return undefined;
      return thsrStations.find((s) => {
        const zh = norm(s.name);
        const en = norm(s.en);
        return (
          zh === kw ||
          en === kw ||
          (kw.length >= 2 && (zh.includes(kw) || (en.length > 0 && en.includes(kw))))
        );
      });
    };

    // ---- Destination: normal north stop, THSR station, or out of scope -----
    const destText = String(params.destination?.text ?? params.destination?.name ?? '').trim();
    let destName = params.destination?.name || destText || undefined;
    let destCoords =
      Number.isFinite(params.destination?.lat) && Number.isFinite(params.destination?.lon)
        ? { lat: Number(params.destination!.lat), lon: Number(params.destination!.lon) }
        : undefined;
    let thsrTarget: TransitStation | undefined;

    const destStationMatch = destText ? matchThsrStation(destText) : undefined;
    const explicitThsrText = /高鐵|hsr/i.test(destText);
    // 「桃園站」 usually means the TRA/city station. Only treat it as THSR
    // Taoyuan when the text explicitly says 高鐵/HSR or coordinates are near
    // the HSR station (handled by the out-of-bbox coordinate fallback below).
    const matchedIsTaoyuan =
      destStationMatch !== undefined && norm(destStationMatch.name) === '桃園';
    const effectiveDestStationMatch =
      matchedIsTaoyuan && !explicitThsrText ? undefined : destStationMatch;
    if (effectiveDestStationMatch && !inBbox(effectiveDestStationMatch.lat, effectiveDestStationMatch.lon)) {
      thsrTarget = effectiveDestStationMatch;
      destName = effectiveDestStationMatch.name;
      if (!destCoords) {
        destCoords = { lat: effectiveDestStationMatch.lat, lon: effectiveDestStationMatch.lon };
      }
    } else if (effectiveDestStationMatch && !destCoords) {
      destCoords = { lat: effectiveDestStationMatch.lat, lon: effectiveDestStationMatch.lon };
      destName = effectiveDestStationMatch.name;
    }

    if (!thsrTarget && destCoords && !inBbox(destCoords.lat, destCoords.lon)) {
      let nearest: TransitStation | undefined;
      let nearestM = 3000;
      for (const station of thsrStations) {
        if (inBbox(station.lat, station.lon)) continue;
        const d = haversine(destCoords.lat, destCoords.lon, station.lat, station.lon);
        if (d <= nearestM) {
          nearestM = d;
          nearest = station;
        }
      }
      if (nearest) {
        thsrTarget = nearest;
        destName = nearest.name;
      }
    }

    if (!destCoords && !thsrTarget && !params.bookedThsr) {
      return {
        origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
        destination: { name: destName || destText || null },
        depart_at: departAtIso,
        itineraries: [],
        reason: 'insufficient_data',
        warnings: [...warnings, '無法解析目的地座標或高鐵站名。'],
        data_as_of: new Date(nowMs).toISOString(),
      };
    }

    if (
      !thsrTarget &&
      destCoords &&
      !inBbox(destCoords.lat, destCoords.lon) &&
      !params.bookedThsr
    ) {
      return {
        origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
        destination: { lat: destCoords.lat, lon: destCoords.lon, name: destName },
        depart_at: departAtIso,
        itineraries: [],
        reason: 'out_of_scope',
        warnings: [
          ...warnings,
          '目的地不在北北基範圍，且未對應到外縣市高鐵站；plan_transit 僅支援北北基接駁與高鐵段。',
        ],
        data_as_of: new Date(nowMs).toISOString(),
      };
    }

    // ---- Booked THSR anchor ------------------------------------------------
    let booked:
      | { trainNo: string; date: string; from: TransitStation; to: TransitStation }
      | undefined;
    if (params.bookedThsr) {
      const b = params.bookedThsr;
      const from = matchThsrStation(b.from_station);
      const to = matchThsrStation(b.to_station);
      if (!from || !to) {
        throw fail(
          'insufficient_data',
          `Could not match booked THSR station: ${!from ? b.from_station : b.to_station}`
        );
      }
      booked = {
        trainNo: String(b.train_no || '').trim(),
        date: String(b.date || departDate).trim() || departDate,
        from,
        to,
      };
      if (!booked.trainNo) throw fail('insufficient_data', 'booked_thsr.train_no is required');
    }

    const fetchRawThsrTimetable = async (date: string): Promise<any[]> => {
      const { data } = await withTdxCache(`rail:thsr:timetable:v2:${date}`, 21600, async () => {
        const json = await fetchJson(
          `https://tdx.transportdata.tw/api/basic/v2/Rail/THSR/DailyTimetable/TrainDate/${encodeURIComponent(
            date
          )}?$format=JSON`,
          'THSR Timetable API'
        );
        if (!Array.isArray(json) || json.length === 0) {
          throw fail('upstream_error', 'THSR Timetable API returned empty');
        }
        return json;
      });
      return (Array.isArray(data) ? data : []) as any[];
    };

    const loadBookedTrain = async (
      trainNo: string,
      date: string,
      from: TransitStation,
      to: TransitStation
    ): Promise<any | null> => {
      const target = String(trainNo).trim().padStart(4, '0');
      const raw = await fetchRawThsrTimetable(date);
      for (const t of raw) {
        const no = String(t?.DailyTrainInfo?.TrainNo ?? '').trim();
        if (no.padStart(4, '0') !== target) continue;
        const stopTimes = Array.isArray(t?.StopTimes) ? t.StopTimes : [];
        const stationIds = stopTimes.map((st: any) => String(st?.StationID ?? ''));
        const order = assessBookedTrainStopOrder(stationIds, from.id, to.id);
        if (order === 'reverse') {
          throw fail(
            'insufficient_data',
            `已訂高鐵車次 ${trainNo} 停靠順序為 ${to.name}→${from.name}，與 ${from.name}→${to.name} 方向相反`
          );
        }
        if (order === 'missing') continue;
        const fromIndex = stationIds.indexOf(from.id);
        const toIndex = stationIds.indexOf(to.id, fromIndex + 1);
        const o = stopTimes[fromIndex];
        const d = stopTimes[toIndex];
        if (!o || !d) continue;
        const depMin = parseClock(o.DepartureTime || o.ArrivalTime);
        const arrMin = parseClock(d.ArrivalTime || d.DepartureTime);
        if (depMin === undefined || arrMin === undefined) continue;
        const found: any = {
          train_no: no || trainNo,
          departure_time: String(o.DepartureTime || o.ArrivalTime || '').slice(0, 5),
          arrival_time: String(d.ArrivalTime || d.DepartureTime || '').slice(0, 5),
          _depMin: depMin,
          _arrMin: arrMin < depMin ? arrMin + 1440 : arrMin,
        };
        try {
          const rail = await this.queryRail({
            system: 'thsr',
            origin: from.name,
            destination: to.name,
            date,
            timeAfter: found.departure_time,
          });
          const trains = Array.isArray((rail as any)?.trains) ? (rail as any).trains : [];
          const seat = trains.find(
            (x: any) => String(x.train_no ?? '').trim().padStart(4, '0') === target
          );
          if (seat) {
            found.standard_seat_status = seat.standard_seat_status;
            found.business_seat_status = seat.business_seat_status;
          }
        } catch {
          warnings.push('高鐵餘位查詢失敗，已訂班次仍以表定時刻呈現。');
        }
        return found;
      }
      return null;
    };

    const combineWithThsr = (
      feeder: PlanItinerary,
      from: TransitStation,
      to: TransitStation,
      train: any,
      maxWaitMin?: number
    ): PlanItinerary | null =>
      combineFeederWithThsr({
        feeder,
        departMin,
        maxTransfers,
        from: { stopId: `thsr:${from.id}`, name: from.name, lat: from.lat, lon: from.lon },
        to: { stopId: `thsr:${to.id}`, name: to.name, lat: to.lat, lon: to.lon },
        train: {
          trainNo: String(train.train_no),
          depMin: train._depMin,
          arrMin: train._arrMin,
          standardSeatStatus: train.standard_seat_status,
          businessSeatStatus: train.business_seat_status,
        },
        maxWaitMin,
      });

    // A booked departure outside the four north THSR stations cannot be fed by
    // the north bus/metro/TRA dataset. Return an honest anchor check instead.
    if (booked && !FEEDER_THSR_NAMES.includes(norm(booked.from.name))) {
      const train = await loadBookedTrain(booked.trainNo, booked.date, booked.from, booked.to);
      if (!train) {
        throw fail(
          'insufficient_data',
          `找不到已訂高鐵車次 ${booked.trainNo}（${booked.date} ${booked.from.name}→${booked.to.name}）`
        );
      }
      return {
        origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
        destination: { lat: booked.to.lat, lon: booked.to.lon, name: booked.to.name },
        depart_at: departAtIso,
        itineraries: [],
        reason: 'out_of_scope',
        warnings: [
          ...warnings,
          '訂位上車站不在南港/台北/板橋三個可接駁高鐵站，無法規劃北北基接駁。',
        ],
        data_as_of: new Date(nowMs).toISOString(),
        booked_thsr_check: {
          train_no: String(train.train_no),
          date: booked.date,
          from_station: booked.from.name,
          to_station: booked.to.name,
          thsr_departure_time: train.departure_time,
          thsr_arrival_time: train.arrival_time,
          standard_seat_status: train.standard_seat_status,
          business_seat_status: train.business_seat_status,
          feeder_arrival_time: null,
          feeder_arrival_time_range: null,
          buffer_min: null,
          buffer_min_range: null,
          risk_level: 'unknown',
          suggested_action: '上車站不在北北基接駁範圍，請自行確認前往車站時間。',
          thsr_status_source: THSR_STATUS_SOURCE,
        },
      };
    }

    // ---- Static/dynamic north transit data ---------------------------------
    type BusStopWithScope = {
      stopUid: string;
      stopId: string;
      stationId: string;
      name: string;
      lat: number;
      lon: number;
      scope: string;
    };
    type CompactRoute = {
      routeName: string;
      subRouteUid?: string;
      subRouteName?: string;
      direction: number;
      stops: Array<{ stopUid: string; stopId: string }>;
    };

    const degraded = <T,>(
      result: PromiseSettledResult<T>,
      label: string,
      fallback: T
    ): T => {
      if (result.status === 'fulfilled') return result.value;
      warnings.push(`${label}取得失敗，已降級略過相關資料。`);
      return fallback;
    };

    const busStopScopes = [...CITIES, 'InterCity'] as const;
    const busStopPromises = busStopScopes.map((scope) =>
      withTdxCache(`transit:bus:stops:v2:${scope}`, 86400, async () => {
        const url =
          scope === 'InterCity'
            ? 'https://tdx.transportdata.tw/api/basic/v2/Bus/Stop/InterCity?$select=StopUID,StopID,StopName,StopPosition,StationID&$format=JSON'
            : `https://tdx.transportdata.tw/api/basic/v2/Bus/Stop/City/${scope}?$select=StopUID,StopID,StopName,StopPosition,StationID&$format=JSON`;
        const json = await fetchJson(url, `Bus Stop ${scope}`);
        const arr = Array.isArray(json) ? json : [];
        return arr
          .map((s: any) => ({
            stopUid: String(s?.StopUID ?? ''),
            stopId: String(s?.StopID ?? ''),
            stationId: String(s?.StationID ?? ''),
            name: textOf(s?.StopName),
            lat: Number(s?.StopPosition?.PositionLat ?? 0),
            lon: Number(s?.StopPosition?.PositionLon ?? 0),
            scope,
          }))
          .filter((s) => s.stopUid && s.name && s.lat && s.lon);
      }).then((r) => r.data as BusStopWithScope[])
    );

    const metroStationsPromise = withTdxCache('transit:metro:stations:v1:TRTC', 86400, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/Station/TRTC?$format=JSON',
        'Metro Station TRTC'
      );
      const arr = Array.isArray(json) ? json : [];
      return arr
        .map((s: any) => ({
          id: String(s?.StationID ?? ''),
          name: textOf(s?.StationName),
          lat: Number(s?.StationPosition?.PositionLat ?? 0),
          lon: Number(s?.StationPosition?.PositionLon ?? 0),
        }))
        .filter((s: any) => s.id && s.name && s.lat && s.lon);
    }).then((r) => r.data as any[]);

    const metroLinesPromise = withTdxCache('transit:metro:lines:v2:TRTC', 86400, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/StationOfLine/TRTC?$format=JSON',
        'Metro StationOfLine TRTC'
      );
      const arr = Array.isArray(json) ? json : [];
      // TRTC StationOfLine splits main/branch lines across multiple records with
      // the same LineID and distinct LineNo (e.g. O-1 / O-2). Merge by LineID so
      // branch junctions are preserved and patternIds never collide.
      const sortedArr = arr.slice().sort((a: any, b: any) =>
        String(a?.LineNo ?? '').localeCompare(String(b?.LineNo ?? ''))
      );
      const merged = new Map<
        string,
        {
          lineId: string;
          lineName: string;
          stationIds: string[];
          seen: Set<string>;
          flat: Array<{ id: string; seq: number }>;
        }
      >();
      for (const item of sortedArr) {
        const lineId = String(item?.LineID ?? '').trim();
        if (!lineId) continue;
        const rawName = textOf(item?.LineName);
        let entry = merged.get(lineId);
        if (!entry) {
          entry = {
            lineId,
            lineName: rawName || lineId,
            stationIds: [],
            seen: new Set<string>(),
            flat: [],
          };
          merged.set(lineId, entry);
        } else if (entry.lineName === lineId && rawName) {
          entry.lineName = rawName;
        }
        if (Array.isArray(item?.Stations)) {
          const stationIds = item.Stations.slice()
            .sort((a: any, b: any) => Number(a?.Sequence ?? 0) - Number(b?.Sequence ?? 0))
            .map((s: any) => String(s?.StationID ?? '').trim())
            .filter(Boolean);
          for (const sid of stationIds) {
            if (!entry.seen.has(sid)) {
              entry.seen.add(sid);
              entry.stationIds.push(sid);
            }
          }
        } else if (item?.StationID) {
          entry.flat.push({ id: String(item.StationID).trim(), seq: Number(item.Sequence ?? 0) });
        }
      }
      const lines: Array<{ lineId: string; lineName: string; stationIds: string[] }> = [];
      for (const entry of merged.values()) {
        if (entry.flat.length > 0) {
          entry.flat.sort((a, b) => a.seq - b.seq);
          for (const s of entry.flat) {
            if (s.id && !entry.seen.has(s.id)) {
              entry.seen.add(s.id);
              entry.stationIds.push(s.id);
            }
          }
        }
        if (entry.stationIds.length > 0) {
          lines.push({
            lineId: entry.lineId,
            lineName: entry.lineName,
            stationIds: entry.stationIds,
          });
        }
      }
      return lines;
    }).then((r) => r.data as Array<{ lineId: string; lineName: string; stationIds: string[] }>);

    const metroS2SPromise = withTdxCache('transit:metro:s2s:v2:TRTC', 86400, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/S2STravelTime/TRTC?$format=JSON',
        'Metro S2STravelTime TRTC'
      );
      const arr = Array.isArray(json) ? json : [];
      const entries: any[] = [];
      for (const item of arr) {
        if (Array.isArray(item?.TravelTimes)) entries.push(...item.TravelTimes);
        else entries.push(item);
      }
      // S2S time is RunTime + StopTime. TDX normally reports seconds; accept
      // already-minute values when every value is small.
      const rawTimes = entries.map((e) => {
        const run = Number(e?.RunTime ?? 0);
        const stop = Number(e?.StopTime ?? 0);
        const sum =
          (Number.isFinite(run) ? run : 0) + (Number.isFinite(stop) ? stop : 0);
        return sum > 0 ? sum : Number(e?.TravelTime ?? 0);
      });
      const divisor = rawTimes.some((v) => Number.isFinite(v) && v > 30) ? 60 : 1;
      return entries
        .map((e, index) => ({
          from: String(e?.FromStationID ?? ''),
          to: String(e?.ToStationID ?? ''),
          minutes: Number(rawTimes[index] ?? 0) / divisor,
        }))
        .filter((e) => e.from && e.to && Number.isFinite(e.minutes) && e.minutes > 0);
    }).then((r) => r.data as Array<{ from: string; to: string; minutes: number }>);

    const metroTransfersPromise = withTdxCache('transit:metro:transfers:v1:TRTC', 86400, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LineTransfer/TRTC?$format=JSON',
        'Metro LineTransfer TRTC'
      );
      const arr = Array.isArray(json) ? json : [];
      return arr
        .map((e: any) => {
          const raw = Number(e?.TransferTime ?? e?.TransferTimeMin ?? e?.WalkTime ?? 0);
          return {
            from: String(e?.FromStationID ?? ''),
            to: String(e?.ToStationID ?? ''),
            minutes: raw > 30 ? raw / 60 : raw,
          };
        })
        .filter((e: any) => e.from && e.to && Number.isFinite(e.minutes) && e.minutes >= 0);
    }).then((r) => r.data as Array<{ from: string; to: string; minutes: number }>);

    const traStationsPromise = withTdxCache('rail:tra:stations:v3_1', 86400, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/Station?$format=JSON',
        'TRA Station API'
      );
      const arr = Array.isArray(json) ? json : json?.Stations || [];
      if (arr.length === 0) throw fail('upstream_error', 'TRA Station API returned empty');
      return arr;
    }).then((r) => r.data as any[]);

    const metroLivePromise = withTdxCache('rail:metro:live:TRTC', 30, async () => {
      const json = await fetchJson(
        'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LiveBoard/TRTC?$format=JSON',
        'Metro LiveBoard TRTC'
      );
      return Array.isArray(json) ? json : [];
    }).then((r) => r.data as any[]);

    const [
      taipeiStopsResult,
      newTaipeiStopsResult,
      keelungStopsResult,
      intercityStopsResult,
      metroStationsResult,
      metroLinesResult,
      metroS2SResult,
      metroTransfersResult,
      traStationsResult,
      metroLiveResult,
    ] = await Promise.allSettled([
      busStopPromises[0],
      busStopPromises[1],
      busStopPromises[2],
      busStopPromises[3],
      metroStationsPromise,
      metroLinesPromise,
      metroS2SPromise,
      metroTransfersPromise,
      traStationsPromise,
      metroLivePromise,
    ] as const);

    const busStopResults = [
      taipeiStopsResult,
      newTaipeiStopsResult,
      keelungStopsResult,
      intercityStopsResult,
    ];
    const busStopLists: BusStopWithScope[] = [];
    let coreStopFailure: string | undefined;
    busStopScopes.forEach((scope, index) => {
      const result = busStopResults[index];
      if (result.status === 'fulfilled') {
        for (const stop of result.value) busStopLists.push(stop);
      } else if (CORE_BUS_SCOPES.has(scope)) {
        coreStopFailure = coreStopFailure || scope;
      } else {
        warnings.push(`${scope} 公車站牌資料取得失敗，已降級略過該來源站牌。`);
      }
    });
    if (coreStopFailure) {
      throw fail('upstream_error', `Bus Stop ${coreStopFailure} failed`);
    }

    const metroStationsRaw = degraded<any[]>(metroStationsResult, '捷運車站資料', []);
    const metroLinesRaw = degraded<Array<{ lineId: string; lineName: string; stationIds: string[] }>>(
      metroLinesResult,
      '捷運路線資料',
      []
    );
    const metroS2SRaw = degraded<Array<{ from: string; to: string; minutes: number }>>(
      metroS2SResult,
      '捷運 S2S 站間資料',
      []
    );
    const metroTransfersRaw = degraded<Array<{ from: string; to: string; minutes: number }>>(
      metroTransfersResult,
      '捷運 LineTransfer 資料',
      []
    );
    const traStationsRaw = degraded<any[]>(traStationsResult, '台鐵車站資料', []);
    const metroLiveRaw = degraded<any[]>(metroLiveResult, '捷運即時到站資料', []);

    // ---- Index stops --------------------------------------------------------
    // StopUID is the only cross-agency-safe key. StopID is indexed per scope
    // for legacy feeds that omit StopUID.
    const busStopMap = new Map<string, BusStopWithScope>();
    const busStopIdIndex = new Map<string, Map<string, string>>();
    for (const s of busStopLists) {
      // The same StopUID text in two feeds is two different stops.
      const scopedUid = scopedStopUid(s.scope, s.stopUid);
      if (!busStopMap.has(scopedUid)) busStopMap.set(scopedUid, s);
      const index = busStopIdIndex.get(s.scope) || new Map<string, string>();
      if (!index.has(s.stopId)) index.set(s.stopId, s.stopUid);
      busStopIdIndex.set(s.scope, index);
    }
    if (busStopMap.size === 0) {
      throw fail('upstream_error', 'Bus Stop APIs returned no usable stops');
    }

    const aggregatedBus = aggregateBusStops(
      Array.from(busStopMap.values()).map((s) => ({
        stopUid: s.stopUid,
        stopId: s.stopId,
        stationId: s.stationId,
        name: s.name,
        lat: s.lat,
        lon: s.lon,
        scope: s.scope,
      }))
    );

    const metroStationMap = new Map<string, { id: string; name: string; lat: number; lon: number }>();
    for (const s of metroStationsRaw) {
      if (!metroStationMap.has(s.id)) metroStationMap.set(s.id, s);
    }

    const traStationMap = new Map<string, { id: string; name: string; lat: number; lon: number }>();
    for (const s of traStationsRaw) {
      const id = String(s?.StationID ?? '').trim();
      const lat = Number(s?.StationPosition?.PositionLat ?? 0);
      const lon = Number(s?.StationPosition?.PositionLon ?? 0);
      const name = textOf(s?.StationName);
      if (id && name && lat && lon && inBbox(lat, lon)) {
        traStationMap.set(id, { id, name, lat, lon });
      }
    }

    // ---- TRA timetable (v3 compact cache; only trains touching the bbox) ---
    const loadTraTimetable = async (date: string): Promise<any[]> => {
      const { data } = await withTdxCache(`transit:tra:timetable:v3_1:${date}`, 21600, async () => {
        const json = await fetchJson(
          `https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/DailyTrainTimetable/TrainDate/${encodeURIComponent(
            date
          )}?$format=JSON`,
          'TRA DailyTrainTimetable API'
        );
        const arr = Array.isArray(json)
          ? json
          : json?.TrainTimetables || json?.DailyTimetables || [];
        const out: any[] = [];
        for (const t of arr) {
          const trainNo = String(
            t?.TrainInfo?.TrainNo ?? t?.DailyTrainInfo?.TrainNo ?? t?.TrainNo ?? ''
          ).trim();
          if (!trainNo) continue;
          const stopTimes = Array.isArray(t?.StopTimes) ? t.StopTimes : [];
          const kept: any[] = [];
          for (const st of stopTimes) {
            const stationId = String(st?.StationID ?? st?.StopStationID ?? '').trim();
            if (!traStationMap.has(stationId)) continue;
            const arrMin = parseClock(st?.ArrivalTime);
            const depMin = parseClock(st?.DepartureTime);
            if (arrMin === undefined && depMin === undefined) continue;
            kept.push({
              stationId,
              seq: Number(st?.StopSequence ?? kept.length + 1),
              arriveMin: arrMin ?? depMin,
              departMin: depMin ?? arrMin,
            });
          }
          if (kept.length < 2) continue;
          kept.sort((a, b) => a.seq - b.seq);
          let previous = -Infinity;
          for (const k of kept) {
            while (k.arriveMin < previous - 720) k.arriveMin += 1440;
            while (k.departMin < k.arriveMin - 720) k.departMin += 1440;
            if (k.departMin < k.arriveMin) k.departMin = k.arriveMin;
            previous = Math.max(k.arriveMin, k.departMin);
          }
          out.push({
            trainNo,
            trainType: textOf(
              t?.TrainInfo?.TrainTypeName ?? t?.DailyTrainInfo?.TrainTypeName ?? t?.TrainTypeName
            ),
            lineName: textOf(
              t?.TrainInfo?.LineName ?? t?.DailyTrainInfo?.LineName ?? t?.LineName
            ),
            tripLine: String(
              t?.TrainInfo?.TripLine ?? t?.DailyTrainInfo?.TripLine ?? t?.TripLine ?? ''
            ),
            direction: String(
              t?.TrainInfo?.Direction ?? t?.DailyTrainInfo?.Direction ?? t?.Direction ?? ''
            ),
            firstStationId: String(kept[0]?.stationId ?? ''),
            lastStationId: String(kept[kept.length - 1]?.stationId ?? ''),
            stops: kept,
          });
        }
        return out;
      });
      return (Array.isArray(data) ? data : []) as any[];
    };

    const traDates = [departDate];
    if (departMin > 22 * 60) {
      traDates.push(
        new Date(Date.parse(`${departDate}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
      );
    }
    const traResults = await Promise.allSettled(traDates.map((date) => loadTraTimetable(date)));
    const traTimetable: any[] = [];
    traResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        warnings.push(`台鐵 ${traDates[index]} 時刻表取得失敗，已略過該日台鐵班次。`);
        return;
      }
      if (result.value.length === 0) {
        warnings.push(`台鐵 ${traDates[index]} 時刻表沒有可用班次，未納入該日台鐵。`);
      }
      const dayOffset = index === 0 ? 0 : 1440;
      for (const train of result.value) {
        traTimetable.push({
          ...train,
          date: traDates[index],
          stops: (train.stops as any[]).map((s) => ({
            ...s,
            arriveMin: Number(s.arriveMin) + dayOffset,
            departMin: Number(s.departMin) + dayOffset,
          })),
        });
      }
    });

    // ---- Bus StopOfRoute (compact cache) -----------------------------------
    const routeScopes = [...CITIES, 'InterCity'] as const;
    const routeResults = await Promise.allSettled(
      routeScopes.map((scope) =>
        withTdxCache(`transit:bus:routes:v3:${scope}`, 86400, async () => {
          const url =
            scope === 'InterCity'
              ? 'https://tdx.transportdata.tw/api/basic/v2/Bus/StopOfRoute/InterCity?$select=RouteUID,RouteName,SubRouteUID,SubRouteName,Direction,Stops&$format=JSON'
              : `https://tdx.transportdata.tw/api/basic/v2/Bus/StopOfRoute/City/${scope}?$select=RouteUID,RouteName,SubRouteUID,SubRouteName,Direction,Stops&$format=JSON`;
          const json = await fetchJson(url, `Bus StopOfRoute ${scope}`);
          const arr = Array.isArray(json) ? json : [];
          return arr
            .map((r: any) => {
              const stops = Array.isArray(r?.Stops) ? r.Stops.slice() : [];
              stops.sort(
                (a: any, b: any) => Number(a?.StopSequence ?? 0) - Number(b?.StopSequence ?? 0)
              );
              const subRouteUid = String(r?.SubRouteUID ?? '').trim() || undefined;
              const subRouteName = textOf(r?.SubRouteName).trim() || undefined;
              return {
                routeName: textOf(r?.RouteName),
                subRouteUid,
                subRouteName,
                direction: Number(r?.Direction ?? 0),
                stops: stops
                  .map((s: any) => ({
                    stopUid: String(s?.StopUID ?? ''),
                    stopId: String(s?.StopID ?? ''),
                  }))
                  .filter((s: { stopUid: string; stopId: string }) => s.stopUid || s.stopId),
              };
            })
            .filter((r: CompactRoute) => r.routeName && r.stops.length >= 2);
        }).then((r) => r.data as CompactRoute[])
      )
    );
    const routeData: Record<string, CompactRoute[]> = {};
    const failedRouteScopes = new Set<string>();
    let coreRouteFailure: string | undefined;
    routeScopes.forEach((scope, index) => {
      const result = routeResults[index];
      if (result.status === 'fulfilled') {
        routeData[scope] = result.value;
      } else {
        routeData[scope] = [];
        failedRouteScopes.add(scope);
        if (CORE_BUS_SCOPES.has(scope)) {
          coreRouteFailure = coreRouteFailure || scope;
        } else {
          warnings.push(`${scope} 公車路線資料取得失敗，已降級略過該來源路線。`);
        }
      }
    });
    if (coreRouteFailure) {
      throw fail('upstream_error', `Bus StopOfRoute ${coreRouteFailure} failed`);
    }

    // ---- Realtime first-boarding data ---------------------------------------
    const dataAsOfCandidates: string[] = [];
    const nowDay = nowTaipei.toISOString().slice(0, 10);
    const nowMinInDepartFrame =
      nowTaipei.getUTCHours() * 60 + nowTaipei.getUTCMinutes() - dayDiff(departDate, nowDay) * 1440;
    const realtimeApplicable = Math.abs(departMin - nowMinInDepartFrame) <= 30;

    const directionLabel = (direction: number): string =>
      direction === 0
        ? 'outbound'
        : direction === 1
        ? 'inbound'
        : direction === 2
        ? 'loop'
        : String(direction);

    // Bus ETA covers each feed that has a stop in walking reach of the origin:
    // the origin city, the adjacent cities, and InterCity (9026 and others).
    const busEtaRecords: BusEtaRecord[] = [];
    if (realtimeApplicable) {
      const etaReachM = Math.max(500, maxWalkM);
      const etaNames = selectEtaStopNames(busStopLists, origin, etaReachM, ETA_STOP_NAMES_PER_FEED);
      const allNames = selectEtaStopNames(busStopLists, origin, etaReachM, Number.MAX_SAFE_INTEGER);
      if (Array.from(allNames).some(([scope, names]) => names.length > etaNames.get(scope)!.length)) {
        warnings.push(
          `起點步行範圍內的站牌較多，即時 ETA 與末班車狀態只查每個來源最近 ${ETA_STOP_NAMES_PER_FEED} 個站名；其餘站牌的等待時間為估計值。`
        );
      }
      const etaScopes = Array.from(etaNames.keys());
      const etaResults = await Promise.allSettled(
        etaScopes.map((scope) => {
          const names = etaNames.get(scope)!;
          const filterExpr = names
            .map((name) => `StopName/Zh_tw eq '${name.replace(/'/g, "''")}'`)
            .join(' or ');
          const base =
            scope === 'InterCity'
              ? 'https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/InterCity'
              : `https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/City/${scope}`;
          return withTdxCache(`transit:bus:eta:v2:${scope}:${names.join('|')}`, 30, async () => {
            const json = await fetchJson(
              `${base}?$filter=${encodeURIComponent(filterExpr)}&$format=JSON`,
              `Bus ETA ${scope}`
            );
            return (Array.isArray(json) ? json : []).map((item: any) => {
              const rawDirection = Number(item?.Direction);
              const status = Number(item?.StopStatus ?? 0);
              const subRouteUid = String(item?.SubRouteUID ?? '').trim() || undefined;
              const subRouteName = textOf(item?.SubRouteName).trim() || undefined;
              return {
                scope,
                routeName: textOf(item?.RouteName),
                subRouteUid,
                subRouteName,
                direction:
                  rawDirection === 0 || rawDirection === 1 || rawDirection === 2
                    ? directionLabel(rawDirection)
                    : undefined,
                stopUid: String(item?.StopUID ?? ''),
                stopId: String(item?.StopID ?? ''),
                estimateMin:
                  status === 0 && typeof item?.EstimateTime === 'number'
                    ? item.EstimateTime / 60
                    : undefined,
                // 1: not departed yet; 2: stop skipped (traffic control);
                // 3: last bus passed; 4: no service today.
                blockedStatus:
                  status === 3
                    ? 'last_bus_passed'
                    : status === 4
                    ? 'no_service_today'
                    : status === 2
                    ? 'stop_skipped'
                    : status === 1
                    ? 'not_departed'
                    : undefined,
                updateTime: item?.UpdateTime || item?.SrcUpdateTime || undefined,
              };
            });
          }).then((r) => r.data as Array<BusEtaRecord & { updateTime?: string }>);
        })
      );
      etaResults.forEach((result, index) => {
        if (result.status === 'rejected') {
          warnings.push(
            `${etaScopes[index]} 公車即時 ETA 取得失敗，該範圍首段等待時間改用表定或估算。`
          );
          return;
        }
        for (const record of result.value) {
          busEtaRecords.push(record);
          if (record.updateTime) dataAsOfCandidates.push(record.updateTime);
        }
      });
    } else {
      warnings.push('depart_at 距現在超過 30 分鐘，未套用即時 ETA 與末班車排除。');
    }

    // TRTC EstimateTime is in minutes. Only the terminal station decides which
    // alighting stops a train serves, so an entry without a terminal is not kept.
    // An entry with no estimate, or with a service status other than normal (0),
    // is not an arrival.
    const liveByStation = new Map<string, EtaEntry[]>();
    for (const m of metroLiveRaw) {
      const stationId = String(m?.StationID ?? '');
      const destinationId = String(m?.DestinationStationID ?? m?.DestinationStaionID ?? '');
      const rawMinutes = m?.EstimateTime;
      if (typeof rawMinutes !== 'number' || !Number.isFinite(rawMinutes) || rawMinutes < 0) continue;
      if (m?.ServiceStatus !== undefined && m.ServiceStatus !== null && Number(m.ServiceStatus) !== 0) {
        continue;
      }
      if (!stationId || !destinationId) continue;
      const list = liveByStation.get(stationId) || [];
      list.push({ destinationId, minutes: rawMinutes === 0 ? 0.5 : rawMinutes });
      liveByStation.set(stationId, list);
      const update = m?.UpdateTime || m?.SrcUpdateTime;
      if (update) dataAsOfCandidates.push(update);
    }

    // ---- Build planner patterns --------------------------------------------
    const patterns: PlanPattern[] = [];
    const plannerStops = new Map<string, PlanStop>();
    const realtimeDepartures: Record<string, number> = {};
    const walkTimeOverrides: Record<string, number> = {};

    for (const node of aggregatedBus.nodes) plannerStops.set(node.id, node);
    for (const s of metroStationMap.values()) {
      plannerStops.set(`metro:${s.id}`, { ...s, id: `metro:${s.id}`, kind: 'metro' });
    }
    for (const s of traStationMap.values()) {
      plannerStops.set(`tra:${s.id}`, { ...s, id: `tra:${s.id}`, kind: 'tra' });
    }
    for (const s of thsrStations) {
      plannerStops.set(`thsr:${s.id}`, {
        id: `thsr:${s.id}`,
        name: s.name,
        lat: s.lat,
        lon: s.lon,
        kind: 'thsr',
      });
    }

    // ---- Metro: S2S edges define the network, not StationOfLine order ------
    const metroNetwork = buildMetroNetwork({
      lines: metroLinesRaw,
      s2sEdges: metroS2SRaw,
      knownStationIds: metroStationMap.keys(),
      excludedLineIds: ['Y'],
      patternPrefix: 'metro:TRTC:',
      estimatedHeadwayMin: ESTIMATED_HEADWAY_MIN.metro,
    });
    warnings.push(...metroNetwork.warnings);
    patterns.push(...metroNetwork.patterns);
    const s2sMinutes = metroNetwork.s2sMinutes;
    if (metroLinesRaw.length === 0 || metroStationMap.size === 0) {
      warnings.push('捷運路線或車站資料為空，本次未納入捷運。');
    }
    warnings.push(METRO_COVERAGE_WARNING);

    if (realtimeApplicable) {
      Object.assign(
        realtimeDepartures,
        mapMetroEtaToPatterns({
          patterns: metroNetwork.patterns,
          adjacency: metroNetwork.adjacency,
          liveByStation,
          nowMin: nowMinInDepartFrame,
        })
      );
    }
    for (const transfer of metroTransfersRaw) {
      walkTimeOverrides[`metro:${transfer.from}|metro:${transfer.to}`] = transfer.minutes;
    }

    // ---- TRA: per-stop scheduled arrival/departure minutes -----------------
    // Each train is one pattern. A train with a departure in the next 3 hours
    // stays: a trip has at most three rides and no wait over 90 minutes. Of
    // the other trains, one stays for each stop sequence. Nobody can board
    // it, but it lets the planner tell no_service (the line exists) from
    // no_route.
    const traWindowEndMin = departMin + 180;
    const traSequencesOutsideWindow = new Set<string>();
    for (const train of traTimetable) {
      const trainStops = train.stops as any[];
      if (trainStops.length < 2) continue;
      const inWindow = trainStops.some(
        (s) => Number(s.departMin) >= departMin && Number(s.departMin) <= traWindowEndMin
      );
      if (!inWindow) {
        const sequence = trainStops.map((s) => s.stationId).join('>');
        if (traSequencesOutsideWindow.has(sequence)) continue;
        traSequencesOutsideWindow.add(sequence);
      }
      patterns.push({
        id: `tra:${train.trainNo}:${train.date || departDate}:${patterns.length}`,
        mode: 'tra',
        routeName: `台鐵 ${train.trainNo}`,
        direction: train.trainType || undefined,
        stops: trainStops.map((s, index) => ({
          stopId: `tra:${s.stationId}`,
          seq: index + 1,
          arriveMin: Number(s.arriveMin),
          departMin: Number(s.departMin),
        })),
        estimatedHeadwayMin: 0,
        speedKmh: 65,
        dwellSec: 30,
        departures: trainStops.map((s) => ({
          stopId: `tra:${s.stationId}`,
          departMin: Number(s.departMin),
        })),
        family: traRouteFamily({
          lineName: train.lineName,
          tripLine: train.tripLine,
          trainType: train.trainType,
          direction: train.direction,
          firstStationId: train.firstStationId,
          lastStationId: train.lastStationId,
        }),
      });
    }

    // ---- Bus / intercity bus patterns (scope + StopUID keyed) --------------
    const busPatternRefs: BusPatternRef[] = [];
    const seenRouteKeys = new Set<string>();
    for (const scope of routeScopes) {
      const mode: 'bus' | 'intercity_bus' = scope === 'InterCity' ? 'intercity_bus' : 'bus';
      const stopIdToUid = busStopIdIndex.get(scope);
      for (const route of routeData[scope] || []) {
        const direction = directionLabel(route.direction);
        const nodeIds = resolveBusRouteStops(
          route.stops,
          aggregatedBus.stopUidToNode,
          stopIdToUid,
          scope
        );
        if (nodeIds.length < 2) continue;
        const displayName = route.subRouteName || route.routeName;
        const subKey = route.subRouteUid || normRoute(displayName);
        const dedupeKey = `${scope}|${normRoute(route.routeName)}|${subKey}|${route.direction}|${nodeIds.join(',')}`;
        if (seenRouteKeys.has(dedupeKey)) continue;
        seenRouteKeys.add(dedupeKey);

        const patternId = `${mode}:${scope}:${subKey}:${route.direction}:${patterns.length}`;
        patterns.push({
          id: patternId,
          mode,
          routeName: displayName,
          direction,
          stops: nodeIds.map((id, index) => ({ stopId: id, seq: index + 1 })),
          estimatedHeadwayMin: ESTIMATED_HEADWAY_MIN[mode],
          speedKmh: mode === 'bus' ? 18 : 45,
          dwellSec: mode === 'bus' ? 30 : 20,
        });
        busPatternRefs.push({
          patternId,
          scope,
          routeName: route.routeName,
          subRouteUid: route.subRouteUid,
          subRouteName: route.subRouteName,
          direction,
          nodeIds,
        });
      }
    }

    for (const scope of routeScopes) {
      if (!failedRouteScopes.has(scope) && (routeData[scope] || []).length === 0) {
        warnings.push(`${scope} 公車路線資料為空，本次未納入該來源的公車。`);
      }
    }

    const busEta = mapBusEtaToPatterns({
      records: busEtaRecords,
      patterns: busPatternRefs,
      stopUidToNode: aggregatedBus.stopUidToNode,
      stopIdToUidByScope: busStopIdIndex,
      nowMin: nowMinInDepartFrame,
    });
    Object.assign(realtimeDepartures, busEta.realtimeDepartures);
    const blockedBoardings = busEta.blockedBoardings;
    const blockedRouteLabels = new Set<string>();
    for (const blocked of busEta.blockedPatterns) {
      const label = `${blocked.routeName}（${blocked.direction}）${
        blocked.status === 'no_service_today'
          ? '今日無營運'
          : blocked.status === 'not_departed'
          ? '尚未發車'
          : '末班車已過'
      }`;
      if (blockedRouteLabels.has(label)) continue;
      blockedRouteLabels.add(label);
      warnings.push(`公車/客運 ${label}，已自候選路線排除。`);
    }

    if (patterns.some((pattern) => pattern.estimatedHeadwayMin > 0)) {
      warnings.push(ESTIMATED_HEADWAY_WARNING);
    }

    // ---- Two-hop pattern/node filtering ------------------------------------
    const feederThsrStations = thsrStations.filter((s) =>
      FEEDER_THSR_NAMES.includes(norm(s.name))
    );
    let filterDestination: { lat: number; lon: number } = destCoords || {
      lat: origin.lat,
      lon: origin.lon,
    };
    let extraSeedCenters: Array<{ lat: number; lon: number }> = [];
    if (thsrTarget) {
      const centers = feederThsrStations.length > 0 ? feederThsrStations : [thsrTarget];
      filterDestination = { lat: centers[0].lat, lon: centers[0].lon };
      extraSeedCenters = centers.slice(1).map((s) => ({ lat: s.lat, lon: s.lon }));
    } else if (booked) {
      filterDestination = { lat: booked.from.lat, lon: booked.from.lon };
    }

    const railStationsForFilter = [
      ...metroStationMap.values(),
      ...traStationMap.values(),
      ...thsrStations.filter((s) => inBbox(s.lat, s.lon)),
    ].map((s) => ({ lat: s.lat, lon: s.lon }));

    // A first or last ride needs a stop in walking reach, so the seed radius
    // is the straight-line reach of the walking limit.
    const walkReachM = Math.ceil(maxWalkM / 1.35) + 1;
    const filterResult = filterPatternsTwoHop({
      patterns,
      stops: Array.from(plannerStops.values()),
      origin: { lat: origin.lat, lon: origin.lon },
      destination: filterDestination,
      railStations: railStationsForFilter,
      seedRadiusM: walkReachM,
      transferRadiusM: 400,
      destinationRadiusM: walkReachM,
      maxPatterns: DEFAULT_MAX_PATTERNS,
      // The graph adds the origin and the destination to the data nodes.
      maxNodes: DEFAULT_MAX_NODES - 2,
      extraSeedCenters,
      departMin,
    });
    warnings.push(...filterResult.warnings);

    // One graph for every search of this request. The three THSR feeder
    // stations change only the destination of the search.
    const sharedPlanGraph = buildPlanGraph({
      stops: filterResult.stops,
      patterns: filterResult.patterns,
      origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
      maxWalkM,
      walkTimeOverrides,
    });

    let searchTruncated = false;
    // Each search of this request (three THSR feeder stations, for example)
    // uses the same work budget.
    const searchBudget = { steps: 0 };
    const planFeeder = (
      destination: { lat: number; lon: number; name?: string },
      maxRides?: number
    ) => {
      const planned = planItineraries({
        stops: filterResult.stops,
        patterns: filterResult.patterns,
        origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
        destination,
        departMin,
        maxTransfers,
        maxRides,
        maxWalkM,
        prefer,
        realtimeDepartures,
        nowMin: nowMinInDepartFrame,
        blockedBoardings,
        s2sMinutes,
        walkTimeOverrides,
        preparedGraph: sharedPlanGraph,
        searchBudget,
      });
      if (planned.search_truncated && !searchTruncated) {
        searchTruncated = true;
        warnings.push('路網搜尋量超過上限，已提前停止；結果可能缺少部分可行方案。');
      }
      return planned;
    };

    // A search that stopped at its budget cannot tell no_route from no_service.
    const failureReason = (reason: string | undefined): string =>
      searchTruncated ? 'insufficient_data' : reason || 'no_route';

    const noteItineraries = (itineraries: PlanItinerary[]) => {
      if (itineraries.some((it) => it.legs.some((leg) => leg.grace))) {
        warnings.push(
          '首段即時 ETA 顯示車輛已在 1 分鐘內到站或離站（grace），可能趕不上該班車。'
        );
      }
    };

    let dataAsOf = new Date(nowMs).toISOString();
    let latest = 0;
    for (const candidate of dataAsOfCandidates) {
      const ms = Date.parse(candidate);
      if (Number.isFinite(ms) && ms > latest) {
        latest = ms;
        dataAsOf = new Date(ms).toISOString();
      }
    }

    const baseResponse = () => ({
      origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
      destination: destCoords
        ? { lat: destCoords.lat, lon: destCoords.lon, name: destName }
        : { name: destName },
      depart_at: departAtIso,
      data_as_of: dataAsOf,
    });
    const NO_SERVICE_WARNING = '目前時段查無可搭乘班次（可能已過末班、尚未發車或今日無服務）。';

    // ---- Booked THSR: feeder to the booked origin station ------------------
    if (booked) {
      const train = await loadBookedTrain(booked.trainNo, booked.date, booked.from, booked.to);
      if (!train) {
        throw fail(
          'insufficient_data',
          `找不到已訂高鐵車次 ${booked.trainNo}（${booked.date} ${booked.from.name}→${booked.to.name}）`
        );
      }
      // The THSR ride uses one ride of the transfer budget.
      const feederResult = planFeeder(
        { lat: booked.from.lat, lon: booked.from.lon, name: booked.from.name },
        maxTransfers
      );
      const bookedDestination = { lat: booked.to.lat, lon: booked.to.lon, name: booked.to.name };
      const check: Record<string, unknown> = {
        train_no: String(train.train_no),
        date: booked.date,
        from_station: booked.from.name,
        to_station: booked.to.name,
        thsr_departure_time: train.departure_time,
        thsr_arrival_time: train.arrival_time,
        standard_seat_status: train.standard_seat_status,
        business_seat_status: train.business_seat_status,
        thsr_status_source: THSR_STATUS_SOURCE,
      };
      if (feederResult.itineraries.length === 0) {
        check.feeder_arrival_time = null;
        check.feeder_arrival_time_range = null;
        check.buffer_min = null;
        check.buffer_min_range = null;
        check.risk_level = 'unknown';
        check.suggested_action = '查無可行的北北基接駁方案，請自行預留前往高鐵站時間。';
        const reason = failureReason(feederResult.reason);
        return {
          ...baseResponse(),
          destination: bookedDestination,
          itineraries: [],
          reason,
          warnings: [
            ...warnings,
            `查無可接駁到訂位上車站的方案（max_transfers=${maxTransfers} 已含高鐵段）。`,
            ...(reason === 'no_service' ? [NO_SERVICE_WARNING] : []),
          ],
          booked_thsr_check: check,
        };
      }

      const fastestFeeder = feederResult.itineraries.reduce((a, b) =>
        b.total_min < a.total_min ? b : a
      );
      const bookedDayOffset = dayDiff(booked.date, departDate);
      const anchoredTrain = {
        ...train,
        _depMin: train._depMin + bookedDayOffset * 1440,
        _arrMin: train._arrMin + bookedDayOffset * 1440,
      };
      // A feeder that arrives less than 10 minutes before the train is not
      // combined with it, so no itinerary goes back in time.
      const combined = feederResult.itineraries.map((feeder) => ({
        feeder,
        itinerary: combineWithThsr(feeder, booked!.from, booked!.to, anchoredTrain),
      }));
      const connectingFeeders = combined
        .filter((entry) => entry.itinerary !== null)
        .map((entry) => entry.feeder);
      // The check uses a feeder that is in the THSR itineraries when there is
      // one. Among them it uses the largest conservative buffer, not the
      // fastest point estimate. See pickBookedFeeder. A check on a feeder that
      // does not connect, next to an itinerary that does, is a contradiction.
      // The order of feederResult.itineraries does not change.
      const checkCandidates =
        connectingFeeders.length > 0 ? connectingFeeders : feederResult.itineraries;
      const bestFeeder =
        pickBookedFeeder(checkCandidates, departMin, anchoredTrain._depMin) ?? fastestFeeder;
      if (bestFeeder !== fastestFeeder) {
        const firstRide = bestFeeder.legs.find((leg) => leg.type === 'ride');
        warnings.push(
          `booked_thsr_check 採${
            connectingFeeders.length > 0 ? '可銜接已訂班次的方案中' : ''
          }保守抵達最早的接駁方案（${
            firstRide?.routeName ?? '步行'
          }，單點約 ${bestFeeder.total_min} 分），不是單點最快的方案（約 ${fastestFeeder.total_min} 分）。`
        );
      }
      const feederArrival = departMin + bestFeeder.total_min;
      // The risk class uses the conservative end of the feeder arrival range.
      // That end includes the full estimated headway, so there is no second
      // downgrade for a long headway.
      const [feederOptimisticMin, feederConservativeMin] = bestFeeder.total_min_range;
      const assessment = assessBookedThsr(feederArrival, anchoredTrain._depMin, {
        earliest: departMin + feederOptimisticMin,
        latest: feederConservativeMin === null ? null : departMin + feederConservativeMin,
      });
      check.feeder_arrival_time = formatHHMM(feederArrival);
      check.feeder_arrival_time_range = bestFeeder.arrival_time_range;
      check.buffer_min = assessment.buffer_min;
      check.buffer_min_range = assessment.buffer_min_range;
      check.risk_level = assessment.risk_level;
      check.suggested_action = assessment.suggested_action;
      const longEstimatedHeadway = bestFeeder.legs.some(
        (leg) =>
          leg.type === 'ride' &&
          leg.time_source === 'estimated' &&
          (leg.estimated_headway_min ?? 0) > 20
      );
      if (longEstimatedHeadway) {
        warnings.push(
          '接駁等待為班距估算（估計班距超過 20 分），實際候車時間不確定；風險等級已依 buffer_min_range 的保守端判定。'
        );
      }
      if (bookedDayOffset !== 0) {
        warnings.push('訂位日期與出發日期不同，buffer 與總行程已按日期差計算。');
      }
      warnings.push('高鐵段採表定時刻與餘位，非逐車次即時誤點。');
      warnings.push('轉乘次數已計入高鐵段（接駁段有搭乘時，高鐵算一次轉乘）。');

      const itineraries = combined
        .map((entry) => entry.itinerary)
        .filter((itinerary): itinerary is PlanItinerary => itinerary !== null);
      if (itineraries.length > 0) {
        if (assessment.buffer_min > MAX_SCHEDULED_WAIT_MIN) {
          warnings.push(
            `依此出發時間，抵達高鐵站後需等候約 ${assessment.buffer_min} 分鐘才發車，可延後出發。`
          );
        }
        noteItineraries(itineraries);
        return {
          ...baseResponse(),
          destination: bookedDestination,
          itineraries,
          warnings,
          booked_thsr_check: check,
        };
      }

      let alternatives: any[] = [];
      // The other trains are the trains after the earliest point arrival of
      // each feeder. The feeder of the check can be a slower one, and its
      // arrival must not hide a train that the fastest feeder gets.
      const earliestFeederArrival = departMin + fastestFeeder.total_min;
      const arrivalOnBookedDate = earliestFeederArrival - bookedDayOffset * 1440;
      try {
        // A feeder that arrives after the booked date has no later train on it.
        const rail =
          arrivalOnBookedDate < 1440
            ? await this.queryRail({
                system: 'thsr',
                origin: booked.from.name,
                destination: booked.to.name,
                date: booked.date,
                timeAfter: formatHHMM(Math.max(0, arrivalOnBookedDate)),
              })
            : { trains: [] };
        const bookedNo = String(train.train_no).trim().padStart(4, '0');
        alternatives = (Array.isArray((rail as any)?.trains) ? (rail as any).trains : [])
          .filter((t: any) => String(t.train_no ?? '').trim().padStart(4, '0') !== bookedNo)
          .filter((t: any) => {
            const dep = parseClock(t.departure_time);
            return (
              dep !== undefined &&
              thsrConnectionWait(earliestFeederArrival, dep + bookedDayOffset * 1440) !== null
            );
          })
          .slice(0, 3)
          .map((t: any) => ({
            train_no: String(t.train_no ?? ''),
            departure_time: t.departure_time,
            arrival_time: t.arrival_time,
            standard_seat_status: t.standard_seat_status,
            business_seat_status: t.business_seat_status,
          }));
      } catch {
        warnings.push('高鐵其他班次查詢失敗，請自行查詢改搭班次。');
      }
      const earliestArrivalText = `單點最快的接駁方案（${formatHHMM(earliestFeederArrival)} 抵達）`;
      const alternativeText =
        alternatives.length > 0
          ? `${earliestArrivalText}之後可銜接的其他班次：${alternatives
              .map((t) => `${t.train_no}（${t.departure_time}）`)
              .join('、')}`
          : `當日查無${earliestArrivalText}之後可銜接的其他班次`;
      // Three cases. The train is missed only when the optimistic arrival is
      // also after the departure. A late point estimate with an optimistic
      // arrival before the departure is not stated as a missed train.
      const optimisticBuffer = assessment.buffer_min_range[1];
      const scenario =
        assessment.buffer_min >= 0 ? 'short' : optimisticBuffer < 0 ? 'missed' : 'point_late';
      check.risk_level = 'at_risk';
      check.suggested_action =
        scenario === 'missed'
          ? `接駁抵達時已錯過已訂班次，建議改搭其他班次；${alternativeText}。`
          : scenario === 'point_late'
          ? `單點估計接駁會比已訂班次開車晚 ${-assessment.buffer_min} 分抵達，很可能趕不上；` +
            `樂觀情境仍可在開車前 ${optimisticBuffer} 分抵達。建議改搭更早接駁或改搭其他班次；${alternativeText}。`
          : `接駁抵達時間距高鐵開車不足 ${THSR_MIN_TRANSFER_MIN} 分鐘，無法安全銜接；${alternativeText}。`;
      if (alternatives.length > 0) check.alternative_trains = alternatives;
      warnings.push(
        scenario === 'missed'
          ? '接駁抵達時間晚於已訂高鐵開車時間，未提供高鐵行程；itineraries 只列接駁段。'
          : scenario === 'point_late'
          ? '接駁的單點估計抵達時間晚於已訂高鐵開車時間（樂觀情境仍可能在開車前抵達），未提供高鐵行程；itineraries 只列接駁段。'
          : `接駁抵達時間距高鐵開車不足 ${THSR_MIN_TRANSFER_MIN} 分鐘，未提供高鐵行程；itineraries 只列接駁段。`
      );
      noteItineraries(feederResult.itineraries);
      return {
        ...baseResponse(),
        destination: bookedDestination,
        itineraries: feederResult.itineraries,
        warnings,
        booked_thsr_check: check,
      };
    }

    // ---- THSR destination: feeder to a north station + HSR train -----------
    if (thsrTarget) {
      const target = thsrTarget;
      type Combo = { itinerary: PlanItinerary; station: TransitStation; trainNo: string };
      const combos: Combo[] = [];
      let anyFeeder = false;
      let feederNoService = false;
      let thsrAttempted = 0;
      let thsrSucceeded = 0;

      for (const station of feederThsrStations) {
        // The THSR ride uses one ride of the transfer budget.
        const feederResult = planFeeder(
          { lat: station.lat, lon: station.lon, name: station.name },
          maxTransfers
        );
        if (feederResult.itineraries.length === 0) {
          if (feederResult.reason === 'no_service') feederNoService = true;
          continue;
        }
        anyFeeder = true;
        const firstArrival = Math.min(
          ...feederResult.itineraries.map((feeder) => departMin + feeder.total_min)
        );
        // A feeder that arrives after midnight has no train on departDate.
        if (firstArrival >= 1440) continue;
        let trains: Array<{ _depMin: number; _arrMin: number; train_no: string }> = [];
        thsrAttempted += 1;
        try {
          const rail = await this.queryRail({
            system: 'thsr',
            origin: station.name,
            destination: target.name,
            date: departDate,
            timeAfter: formatHHMM(firstArrival),
          });
          trains = (Array.isArray((rail as any)?.trains) ? (rail as any).trains : [])
            .map((t: any) => {
              const dep = parseClock(t.departure_time);
              const arr = parseClock(t.arrival_time);
              if (dep === undefined || arr === undefined) return null;
              return { ...t, _depMin: dep, _arrMin: arr < dep ? arr + 1440 : arr };
            })
            .filter(Boolean);
          thsrSucceeded += 1;
        } catch {
          warnings.push(`高鐵 ${station.name} 站班次查詢失敗，未納入由該站出發的方案。`);
          continue;
        }
        for (const feeder of feederResult.itineraries) {
          const train = pickThsrTrain(departMin + feeder.total_min, trains);
          if (!train) continue;
          const itinerary = combineWithThsr(feeder, station, target, train, MAX_SCHEDULED_WAIT_MIN);
          if (itinerary) combos.push({ itinerary, station, trainNo: String(train.train_no) });
        }
      }

      const thsrDestination = { lat: target.lat, lon: target.lon, name: target.name };
      if (combos.length === 0) {
        if (thsrAttempted > 0 && thsrSucceeded === 0) {
          throw fail('upstream_error', 'THSR timetable query failed');
        }
        // Feeders exist but no train is in reach: that is no_service.
        const reason = failureReason(anyFeeder || feederNoService ? 'no_service' : 'no_route');
        return {
          ...baseResponse(),
          destination: thsrDestination,
          itineraries: [],
          reason,
          warnings: [
            ...warnings,
            anyFeeder
              ? `接駁抵達後 ${THSR_MIN_TRANSFER_MIN}–${MAX_SCHEDULED_WAIT_MIN} 分鐘內查無可搭的高鐵班次（可能已過末班）。`
              : `查無可從北北基接駁到南港/台北/板橋高鐵站的方案（max_transfers=${maxTransfers} 已含高鐵段）。`,
            '高鐵段採表定時刻與餘位，非逐車次即時誤點；目的地端僅規劃至高鐵站。',
          ],
        };
      }

      combos.sort((a, b) =>
        prefer === 'fewest_transfers'
          ? a.itinerary.transfers - b.itinerary.transfers ||
            a.itinerary.total_min - b.itinerary.total_min
          : a.itinerary.total_min - b.itinerary.total_min ||
            a.itinerary.transfers - b.itinerary.transfers
      );
      const itineraries: PlanItinerary[] = [];
      const seen = new Set<string>();
      for (const combo of combos) {
        const key = `${combo.station.id}|${combo.trainNo}`;
        if (seen.has(key)) continue;
        seen.add(key);
        itineraries.push(combo.itinerary);
        if (itineraries.length >= 3) break;
      }
      warnings.push(
        '高鐵段採表定時刻與餘位，非逐車次即時誤點；目的地端僅規劃至高鐵站，未含站外接駁。'
      );
      warnings.push('轉乘次數已計入高鐵段（接駁段有搭乘時，高鐵算一次轉乘）。');
      const thsrWaits = itineraries.map((it) => it.legs[it.legs.length - 1].wait_min ?? 0);
      if (thsrWaits.some((wait) => wait < 20)) {
        warnings.push('部分方案抵達高鐵站後轉乘時間少於 20 分鐘，請預留進站與候車時間。');
      }
      noteItineraries(itineraries);
      return {
        ...baseResponse(),
        destination: thsrDestination,
        itineraries,
        warnings,
      };
    }

    // ---- Ordinary north-Taiwan planning ------------------------------------
    const result = planFeeder(destCoords!);
    if (result.itineraries.length === 0) {
      const reason = failureReason(result.reason);
      return {
        ...baseResponse(),
        itineraries: [],
        reason,
        warnings: reason === 'no_service' ? [...warnings, NO_SERVICE_WARNING] : warnings,
      };
    }
    noteItineraries(result.itineraries);
    return {
      ...baseResponse(),
      itineraries: result.itineraries,
      warnings,
    };
  }
}
