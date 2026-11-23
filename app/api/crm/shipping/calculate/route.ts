import { NextRequest, NextResponse } from "next/server";
import { calculateAccurateShipping } from "../../../../../backend/lib/shipping-calculator.server.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/shipping/calculate
 * Centralized server-side shipping calculator for Storefront, CRM Orders & Invoices
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      items = [],
      service = "india_post",
      destinationPincode = "",
      originPincode,
      packagingWeightGm,
      manualOverrideRate,
    } = body;

    const result = calculateAccurateShipping({
      items,
      service,
      destinationPincode,
      originPincode,
      packagingWeightGm,
      manualOverrideRate,
    });

    return NextResponse.json({
      success: true,
      calculation: result,
    });
  } catch (err: any) {
    console.error("[Shipping Calculate API] Error:", err?.message || err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "Failed to calculate delivery charges",
      },
      { status: 400 }
    );
  }
}

/**
 * GET /api/crm/shipping/calculate?service=...&pincode=...&weight=...
 * Quick tariff lookup
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const service = (searchParams.get("service") || "india_post") as any;
    const destinationPincode = searchParams.get("pincode") || searchParams.get("destinationPincode") || "";
    const weightGm = parseInt(searchParams.get("weight") || searchParams.get("weightGm") || "500", 10);
    const originPincode = searchParams.get("originPincode") || undefined;

    const result = calculateAccurateShipping({
      items: [{ qty: 1, weightGm: isNaN(weightGm) ? 500 : weightGm }],
      service,
      destinationPincode,
      originPincode,
    });

    return NextResponse.json({
      success: true,
      calculation: result,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed to calculate shipping" },
      { status: 400 }
    );
  }
}
