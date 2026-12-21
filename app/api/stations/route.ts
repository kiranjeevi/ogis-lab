import { NextRequest, NextResponse } from "next/server";
import { fetchNearbyStations } from "@/lib/noaa";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const lat = parseFloat(searchParams.get("lat") ?? "");
  const lon = parseFloat(searchParams.get("lon") ?? "");
  const startYear = parseInt(searchParams.get("startYear") ?? "", 10);
  const endYear = parseInt(searchParams.get("endYear") ?? "", 10);

  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return NextResponse.json(
      { error: "lat and lon query parameters are required" },
      { status: 400 }
    );
  }
  if (Number.isNaN(startYear) || Number.isNaN(endYear) || startYear > endYear) {
    return NextResponse.json(
      { error: "Valid startYear and endYear query parameters are required" },
      { status: 400 }
    );
  }

  try {
    const stations = await fetchNearbyStations(lat, lon, startYear, endYear);
    return NextResponse.json({ stations });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 502 }
    );
  }
}
