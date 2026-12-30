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
          console.warn(`Bus Stop City/${city} failed: ${res.status}`);
          return [] as Array<{ id: string; name: string; lat: number; lon: number }>;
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
          if (!res.ok) return {} as Record<string, any>;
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
}
