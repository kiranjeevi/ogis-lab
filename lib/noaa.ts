import { haversineMiles } from "./geo";
import { Station, DailyPrecip, Atlas14Result } from "./types";

const SEARCH_URL = "https://www.ncei.noaa.gov/access/services/search/v1/data";
const DATA_URL = "https://www.ncei.noaa.gov/access/services/data/v1";
const USER_AGENT = "rainfall-events-toolkit (LEED rainfall data tool)";

interface SearchDataType {
  id?: string;
  coverage?: number;
  startDate?: string;
  endDate?: string;
}

interface SearchResult {
  stations?: { id?: string; name?: string; dataTypes?: SearchDataType[] }[];
  location?: { coordinates?: [number, number] };
}

/**
 * fetch with a per-attempt timeout and one retry on network errors,
 * timeouts or 5xx responses; NOAA's services are intermittently slow.
 */
async function fetchNoaa(url: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status < 500 || attempt === 1) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
  }
  const cause =
    lastError instanceof Error
      ? ((lastError.cause as { code?: string } | undefined)?.code ?? lastError.message)
      : "network error";
  throw new Error(`NOAA did not respond (${cause}). Please try again.`);
}

const MIN_OVERLAP_YEARS = 10;
const YEAR_MS = 365.25 * 24 * 3600 * 1000;

/**
 * Finds GHCN-Daily stations with precipitation records near a point, using
 * NCEI's token-free Access Search Service. Stations whose precipitation
 * record overlaps the requested years by at least MIN_OVERLAP_YEARS are
 * listed first, nearest first; the rest follow by overlap.
 */
export async function fetchNearbyStations(
  lat: number,
  lon: number,
  startYear: number,
  endYear: number,
  radiusDeg = 0.5,
  limit = 10
): Promise<Station[]> {
  const bbox = `${lat + radiusDeg},${lon - radiusDeg},${lat - radiusDeg},${lon + radiusDeg}`;
  const params = new URLSearchParams({
    dataset: "daily-summaries",
    bbox,
    dataTypes: "PRCP",
    limit: "1000",
  });

  const res = await fetchNoaa(`${SEARCH_URL}?${params.toString()}`, 30_000, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`NOAA station search failed (${res.status})`);
  }

  const data = (await res.json()) as { results?: SearchResult[] };
  const periodStart = Date.parse(`${startYear}-01-01`);
  const periodEnd = Date.parse(`${endYear}-12-31`);
  const stations: (Station & { overlapYears: number })[] = [];

  for (const r of data.results ?? []) {
    const station = r.stations?.[0];
    const prcp = station?.dataTypes?.find((d) => d.id === "PRCP");
    const coords = r.location?.coordinates;
    if (!station?.id || !prcp || !coords) continue;
    const [sLon, sLat] = coords;
    const mindate = (prcp.startDate ?? "").slice(0, 10);
    const maxdate = (prcp.endDate ?? "").slice(0, 10);
    const overlapMs =
      Math.min(Date.parse(maxdate), periodEnd) - Math.max(Date.parse(mindate), periodStart);
    const overlapYears = overlapMs > 0 ? overlapMs / YEAR_MS : 0;
    stations.push({
      id: station.id,
      name: station.name ?? station.id,
      latitude: sLat,
      longitude: sLon,
      mindate,
      maxdate,
      datacoverage: typeof prcp.coverage === "number" ? prcp.coverage / 100 : null,
      distanceMiles: haversineMiles(lat, lon, sLat, sLon),
      overlapYears,
    });
  }

  return stations
    .filter((s) => s.overlapYears > 0)
    .sort((a, b) => {
      const aGood = a.overlapYears >= MIN_OVERLAP_YEARS;
      const bGood = b.overlapYears >= MIN_OVERLAP_YEARS;
      if (aGood !== bGood) return aGood ? -1 : 1;
      return aGood ? a.distanceMiles - b.distanceMiles : b.overlapYears - a.overlapYears;
    })
    .slice(0, limit)
    .map((s) => ({ ...s, overlapYears: Math.round(s.overlapYears * 10) / 10 }));
}

/**
 * Fetches daily PRCP totals (inches) for a station over [startYear, endYear]
 * from NCEI's token-free Access Data Service in a single request.
 */
export async function fetchDailyPrecip(
  stationId: string,
  startYear: number,
  endYear: number
): Promise<DailyPrecip[]> {
  const params = new URLSearchParams({
    dataset: "daily-summaries",
    stations: stationId,
    dataTypes: "PRCP",
    startDate: `${startYear}-01-01`,
    endDate: `${endYear}-12-31`,
    units: "standard",
    format: "json",
  });

  const res = await fetchNoaa(`${DATA_URL}?${params.toString()}`, 45_000, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`NOAA precipitation request failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const text = await res.text();
  const rows = (text.trim() ? JSON.parse(text) : []) as { DATE?: string; PRCP?: string }[];
  const results: DailyPrecip[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const value = parseFloat(row.PRCP ?? "");
    if (!row.DATE || Number.isNaN(value)) continue;
    results.push({ date: row.DATE.slice(0, 10), precipIn: value });
  }
  return results;
}

/**
 * Fetches the NOAA Atlas 14 precipitation frequency estimate for the
 * 24-hour, 2-year design storm at the given location, used as a
 * reference value alongside the 95th percentile rainfall depth.
 */
export async function fetchAtlas14_24hr2yr(
  lat: number,
  lon: number
): Promise<Atlas14Result> {
  const url = `https://hdsc.nws.noaa.gov/cgi-bin/hdsc/new/fe_text_mean.csv?lat=${lat}&lon=${lon}&data=depth&units=english&series=pds`;

  const res = await fetchNoaa(url, 30_000, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) {
    throw new Error(`NOAA Atlas 14 request failed (${res.status})`);
  }
  const text = await res.text();

  const depthIn = parseAtlas14_24hr2yr(text);
  if (depthIn === null) {
    throw new Error("Could not parse NOAA Atlas 14 response");
  }

  return {
    depthIn,
    durationLabel: "24-hr",
    returnPeriodLabel: "2-yr",
    source: "NOAA Atlas 14 Point Precipitation Frequency Estimates (PDS)",
  };
}

/**
 * Parses the Atlas 14 PFDS "fe_text_mean.csv" table to extract the
 * 24-hour duration / 2-year return period depth. The table has a header
 * row of return periods (1, 2, 5, 10, 25, 50, 100, 200, 500, 1000-yr)
 * followed by rows for each duration, e.g. "24-hr:,1.23,1.45,...".
 */
export function parseAtlas14_24hr2yr(csvText: string): number | null {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim());

  let returnPeriodCols: number[] | null = null;

  for (const line of lines) {
    if (!returnPeriodCols) {
      const match = line.match(/^by duration for ARI \(years\):\s*(.+)$/i) ||
        line.match(/^ARI \(years\):\s*(.+)$/i);
      if (match) {
        returnPeriodCols = match[1]
          .split(",")
          .map((v) => parseFloat(v.trim()))
          .filter((v) => !Number.isNaN(v));
      }
      continue;
    }

    const rowMatch = line.match(/^24-hr:?,(.+)$/i) || line.match(/^24:00:?,(.+)$/i);
    if (rowMatch) {
      const values = rowMatch[1].split(",").map((v) => parseFloat(v.trim()));
      const twoYearIndex = returnPeriodCols.findIndex((p) => p === 2);
      if (twoYearIndex >= 0 && !Number.isNaN(values[twoYearIndex])) {
        return values[twoYearIndex];
      }
    }
  }

  return null;
}
