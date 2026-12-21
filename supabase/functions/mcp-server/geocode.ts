// Location resolution for MCP tools.
// Supports coordinates ("lat,lon"), any map/short URL (Google Maps, Apple Maps, etc.),
// and Taiwan POI names / addresses.

import { resolveAnyLocation } from '../_shared/geocoding.ts';

export interface ResolvedLocation {
  latitude: number;
  longitude: number;
  resolvedName: string;
  source?: 'coordinates' | 'maps_url' | 'poi_search';
}

export async function resolveLocation(location: string): Promise<ResolvedLocation | null> {
  const res = await resolveAnyLocation(location);
  if (!res) return null;
  return {
    latitude: res.latitude,
    longitude: res.longitude,
    resolvedName: res.displayName,
    source: res.source,
  };
}
