import { NextRequest, NextResponse } from "next/server";
import { getCohortReport } from "@/lib/cohort";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    // ?type=<unit type key> limits the cohort tables to that unit type.
    return NextResponse.json(await getCohortReport(request.nextUrl.searchParams.get("type")));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
