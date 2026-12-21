// Shared geocoding, map URL resolution, & POI search utility.
// Primary provider: Google Maps (preview/search API) for high compatibility and accuracy in Taiwan.
// Secondary provider: Nominatim (OpenStreetMap) fallback.

import { sha256Hex, withTdxCache } from './tdx-cache.ts';

export interface GeocodeResult {
  latitude: number;
  longitude: number;
  displayName: string;
  source?: 'coordinates' | 'maps_url' | 'poi_search';
}

/**
 * Check if text contains a supported map or navigation URL (or short link).
 */
export function isMapsUrl(text: string): boolean {
  return /maps\.app\.goo\.gl|google\.com\/maps|maps\.google\.com|goo\.gl\/maps|g\.co\/maps|maps\.apple\.com|maps\.apple\/p\/|bit\.ly|tinyurl\.com|t\.co/.test(
    text
  );
}

const ALLOWED_MAP_HOST_PATTERNS = [
  /^([a-z0-9-]+\.)*google\.com$/i,
  /^([a-z0-9-]+\.)*google\.com\.tw$/i,
  /^maps\.app\.goo\.gl$/i,
  /^goo\.gl$/i,
  /^g\.co$/i,
  /^maps\.apple\.com$/i,
  /^maps\.apple$/i,
  /^bit\.ly$/i,
  /^tinyurl\.com$/i,
  /^t\.co$/i,
];

function isSafeExternalMapUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    // Block IPv4/IPv6 literals, localhost, and internal hostnames
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      host.includes(':')
    ) {
      return false;
    }
    return ALLOWED_MAP_HOST_PATTERNS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

/**
 * Extract Google Maps preview fetch URL from an HTML document.
 */
export function extractGooglePreviewUrl(html: string): string | null {
  const match = html.match(/href="(\/(?:maps\/preview\/place|search\?tbm=map)[^"]+)"/);
  if (match) {
    return 'https://www.google.com' + match[1].replace(/&amp;/g, '&');
  }
  const actionMatch = html.match(/action="(\/(?:maps\/preview\/place|search\?tbm=map)[^"]+)"/);
  if (actionMatch) {
    return 'https://www.google.com' + actionMatch[1].replace(/&amp;/g, '&');
  }
  return null;
}

/**
 * Parse coordinates and optional display name from Google preview/search response text or HTML.
 */
export function parseGooglePreviewText(
  text: string
): { latitude: number; longitude: number; displayName?: string } | null {
  let lat: number | null = null;
  let lon: number | null = null;
  let displayName: string | undefined = undefined;

  // 1. Zoom and coordinates: [[zoom, lon, lat] or [[zoom, lat, lon]
  const zoomCoordMatch = text.match(/\[\[\d+(?:\.\d+)?,(-?\d+\.\d+),(-?\d+\.\d+)\]/);
  if (zoomCoordMatch) {
    const v1 = parseFloat(zoomCoordMatch[1]);
    const v2 = parseFloat(zoomCoordMatch[2]);
    if (Math.abs(v1) > 90 && Math.abs(v2) <= 90) {
      lon = v1;
      lat = v2;
    } else if (Math.abs(v2) > 90 && Math.abs(v1) <= 90) {
      lat = v1;
      lon = v2;
    } else {
      lon = v1;
      lat = v2;
    }
  }

  // 2. [null,null,lat,lon]
  if (lat === null || lon === null) {
    const nullMatch = text.match(/\[null,null,(-?\d+\.\d{4,}),(-?\d+\.\d{4,})\]/);
    if (nullMatch) {
      const v1 = parseFloat(nullMatch[1]);
      const v2 = parseFloat(nullMatch[2]);
      if (Math.abs(v1) <= 90 && Math.abs(v2) > 90) {
        lat = v1;
        lon = v2;
      } else if (Math.abs(v2) <= 90 && Math.abs(v1) > 90) {
        lat = v2;
        lon = v1;
      } else {
        lat = v1;
        lon = v2;
      }
    }
  }

  // 3. Protobuf pattern: !3d<lat>!4d<lon>
  if (lat === null || lon === null) {
    const altMatch = text.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (altMatch) {
      lat = parseFloat(altMatch[1]);
      lon = parseFloat(altMatch[2]);
    }
  }

  // 4. Extract display name or address if available
  const nameMatch = text.match(/^\)\]\}'\s*\n\[\["([^"]+)"/) || text.match(/\["([^"]+?[市縣][^"]+?)"\]/);
  if (nameMatch) {
    displayName = nameMatch[1];
  }

  if (lat !== null && lon !== null) {
    return { latitude: lat, longitude: lon, displayName };
  }
  return null;
}

/**
 * Fetch Google Maps preview endpoint and parse coordinates.
 */
export async function fetchGooglePreviewData(
  previewUrl: string
): Promise<{ latitude: number; longitude: number; displayName?: string } | null> {
  try {
    const response = await fetch(previewUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      },
    });
    if (!response.ok) return null;
    const text = await response.text();
    return parseGooglePreviewText(text);
  } catch (err) {
    console.error('Error fetching Google preview data:', err);
    return null;
  }
}

/**
 * Directly parse coordinates from a map URL or HTML body without network requests.
 */
export function parseMapsUrlDirect(url: string): { latitude: number; longitude: number } | null {
  try {
    let decoded = url;
    try {
      decoded = decodeURIComponent(url);
    } catch {
      decoded = url;
    }

    // Pattern 1: @latitude,longitude
    const coordPattern = /@(-?\d+\.\d+),(-?\d+\.\d+)/;
    const match = decoded.match(coordPattern) || url.match(coordPattern);
    if (match) {
      return { latitude: parseFloat(match[1]), longitude: parseFloat(match[2]) };
    }

    // Pattern 2: !3d<lat>!4d<lon>
    const altPattern = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/;
    const altMatch = decoded.match(altPattern) || url.match(altPattern);
    if (altMatch) {
      return { latitude: parseFloat(altMatch[1]), longitude: parseFloat(altMatch[2]) };
    }

    // Pattern 2b: !2d<lon>!3d<lat>
    const altPattern2 = /!2d(-?\d+\.\d+)!3d(-?\d+\.\d+)/;
    const altMatch2 = decoded.match(altPattern2) || url.match(altPattern2);
    if (altMatch2) {
      const v1 = parseFloat(altMatch2[1]);
      const v2 = parseFloat(altMatch2[2]);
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

    // Pattern 4: ll=lat,lon or sll=lat,lon or coordinate=lat,lon (Google Maps & Apple Maps)
    const llPattern = /[?&](?:s?ll|coordinate)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/;
    const llMatch = decoded.match(llPattern) || url.match(llPattern);
    if (llMatch) {
      return { latitude: parseFloat(llMatch[1]), longitude: parseFloat(llMatch[2]) };
    }

    const isHtml = url.includes('<html') || url.includes('<!DOCTYPE') || url.includes('<meta');

    // Pattern 5: center=lat,lon (URL only)
    if (!isHtml) {
      const centerPattern = /[?&]center=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/;
      const centerMatch = decoded.match(centerPattern) || url.match(centerPattern);
      if (centerMatch) {
        return { latitude: parseFloat(centerMatch[1]), longitude: parseFloat(centerMatch[2]) };
      }

      // Pattern 5b: destination=lat,lon or query=lat,lon
      const destPattern = /[?&](?:destination|query)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/;
      const destMatch = decoded.match(destPattern) || url.match(destPattern);
      if (destMatch) {
        return { latitude: parseFloat(destMatch[1]), longitude: parseFloat(destMatch[2]) };
      }
    }

    // Pattern 6: [null,null,lat,lon]
    const jsArrayPattern = /\[null,null,(-?\d+\.\d{4,}),(-?\d+\.\d{4,})\]/;
    const jsArrayMatch = url.match(jsArrayPattern);
    if (jsArrayMatch) {
      return { latitude: parseFloat(jsArrayMatch[1]), longitude: parseFloat(jsArrayMatch[2]) };
    }

    return null;
  } catch (error) {
    console.error('Error parsing map URL:', error);
    return null;
  }
}

/**
 * Extract address/query from a map URL and geocode it.
 */
async function geocodeAddressFromMapUrl(url: string): Promise<GeocodeResult | null> {
  try {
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
    address = address.replace(/^\d{3,6}\s*/, '').trim();
    if (!address) return null;

    const poi = await searchPoi(address);
    if (poi) {
      return { ...poi, source: 'maps_url' };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve any map URL (Google Maps short/full, Apple Maps, generic short links) to coordinates + name.
 */
export async function resolveMapsUrlWithRedirect(url: string): Promise<GeocodeResult | null> {
  try {
    let cleanUrl = url.trim().replace(/[),.!?;:，。！？]+$/, '');
    if (!isSafeExternalMapUrl(cleanUrl)) {
      console.warn('Blocked non-allowlisted or unsafe map URL:', cleanUrl.slice(0, 120));
      return null;
    }
    const direct = parseMapsUrlDirect(cleanUrl);
    if (direct) {
      return {
        latitude: direct.latitude,
        longitude: direct.longitude,
        displayName: `${direct.latitude.toFixed(5)}, ${direct.longitude.toFixed(5)}`,
        source: 'maps_url',
      };
    }

    // Strip tracking params on shorteners
    if (/maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/maps|bit\.ly|tinyurl\.com|maps\.apple\/p\//.test(cleanUrl)) {
      cleanUrl = cleanUrl.split('?')[0];
    }

    let currentUrl = cleanUrl;
    let lastRedirectUrl = '';

    for (let i = 0; i < 6; i++) {
      const response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
        },
      });

      const location = response.headers.get('location');
      if (location) {
        const nextUrl = location.startsWith('http') ? location : new URL(location, currentUrl).toString();
        if (!isSafeExternalMapUrl(nextUrl)) {
          console.warn('Blocked unsafe redirect target:', nextUrl.slice(0, 120));
          return null;
        }
        const locationResult = parseMapsUrlDirect(nextUrl);
        if (locationResult) {
          return {
            latitude: locationResult.latitude,
            longitude: locationResult.longitude,
            displayName: `${locationResult.latitude.toFixed(5)}, ${locationResult.longitude.toFixed(5)}`,
            source: 'maps_url',
          };
        }
        lastRedirectUrl = nextUrl;
        currentUrl = nextUrl;
      } else {
        const finalUrl = response.url || currentUrl;
        const finalResult = parseMapsUrlDirect(finalUrl);
        if (finalResult) {
          return {
            latitude: finalResult.latitude,
            longitude: finalResult.longitude,
            displayName: `${finalResult.latitude.toFixed(5)}, ${finalResult.longitude.toFixed(5)}`,
            source: 'maps_url',
          };
        }

        const html = await response.text();
        const previewUrl = extractGooglePreviewUrl(html);
        if (previewUrl) {
          const previewResult = await fetchGooglePreviewData(previewUrl);
          if (previewResult) {
            return {
              latitude: previewResult.latitude,
              longitude: previewResult.longitude,
              displayName: previewResult.displayName || `${previewResult.latitude.toFixed(5)}, ${previewResult.longitude.toFixed(5)}`,
              source: 'maps_url',
            };
          }
        }

        const htmlResult = parseMapsUrlDirect(html);
        if (htmlResult) {
          return {
            latitude: htmlResult.latitude,
            longitude: htmlResult.longitude,
            displayName: `${htmlResult.latitude.toFixed(5)}, ${htmlResult.longitude.toFixed(5)}`,
            source: 'maps_url',
          };
        }

        const addressUrl = lastRedirectUrl || currentUrl;
        const geocodeResult = await geocodeAddressFromMapUrl(addressUrl);
        if (geocodeResult) return geocodeResult;
        break;
      }
    }

    const fallbackUrl = lastRedirectUrl || currentUrl;
    return await geocodeAddressFromMapUrl(fallbackUrl);
  } catch (error) {
    console.error('Error resolving map URL:', error);
    return null;
  }
}

/**
 * Search POI or address.
 * Uses Google Maps search first (works in cloud/datacenter environments),
 * then falls back to Nominatim OSM.
 */
export async function searchPoi(query: string): Promise<GeocodeResult | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  // 1. Google Maps search
  try {
    const googleSearchUrl = `https://www.google.com/maps/search/${encodeURIComponent(trimmed)}`;
    const response = await fetch(googleSearchUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
    });

    if (response.ok) {
      const html = await response.text();
      const previewUrl = extractGooglePreviewUrl(html);
      if (previewUrl) {
        const previewResult = await fetchGooglePreviewData(previewUrl);
        if (previewResult) {
          return {
            latitude: previewResult.latitude,
            longitude: previewResult.longitude,
            displayName: previewResult.displayName || trimmed,
            source: 'poi_search',
          };
        }
      }

      const htmlResult = parseGooglePreviewText(html);
      if (htmlResult) {
        return {
          latitude: htmlResult.latitude,
          longitude: htmlResult.longitude,
          displayName: htmlResult.displayName || trimmed,
          source: 'poi_search',
        };
      }
    }
  } catch (error) {
    console.error('Google POI search failed:', error);
  }

  // 2. Nominatim fallback
  try {
    const nominatimUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
      trimmed
    )}&format=json&limit=1&countrycodes=tw&accept-language=zh-TW`;
    const response = await fetch(nominatimUrl, {
      headers: {
        'User-Agent': 'TrafficBot/1.0 (https://github.com/CokeFever/TrafficBot; contact:bot@ixo.app)',
      },
    });

    if (response.ok) {
      const results = await response.json();
      if (results && results.length > 0) {
        return {
          latitude: parseFloat(results[0].lat),
          longitude: parseFloat(results[0].lon),
          displayName: results[0].display_name || trimmed,
          source: 'poi_search',
        };
      }
    }
  } catch (error) {
    console.error('Nominatim fallback failed:', error);
  }

  return null;
}

/**
 * Unified location resolver for AI Agents / MCP:
 * Accepts:
 *  - "lat,lon" coordinates (e.g. "25.033,121.564")
 *  - Any map link / short URL (Google Maps, Apple Maps, bit.ly, etc.)
 *  - A POI name or Taiwan address (e.g. "台北體育館", "三虎居酒屋 大安店")
 */
export async function resolveAnyLocation(input: string): Promise<GeocodeResult | null> {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. Direct "lat,lon"
  const coordMatch = trimmed.match(/^(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)$/);
  if (coordMatch) {
    const lat = parseFloat(coordMatch[1]);
    const lon = parseFloat(coordMatch[2]);
    if (lat >= 21 && lat <= 27 && lon >= 118 && lon <= 122.5) {
      return {
        latitude: lat,
        longitude: lon,
        displayName: `${lat},${lon}`,
        source: 'coordinates',
      };
    }
  }

  // 2. Cached resolution (24h TTL, does not count against TDX quota)
  const keyHash = await sha256Hex(trimmed.toLowerCase());
  const { data } = await withTdxCache<GeocodeResult | null>(
    `geo:${keyHash}`,
    86400,
    async () => {
      if (/^https?:\/\//i.test(trimmed) || isMapsUrl(trimmed)) {
        const urlMatch = trimmed.match(/(https?:\/\/[^\s]+)/i);
        const url = urlMatch ? urlMatch[1] : trimmed;
        const urlRes = await resolveMapsUrlWithRedirect(url);
        if (urlRes) return urlRes;
      }
      return await searchPoi(trimmed);
    },
    false
  );

  return data;
}
