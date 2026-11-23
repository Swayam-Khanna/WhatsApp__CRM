import { NextRequest, NextResponse } from "next/server";
import {
  getShoppingSession,
  clean10DigitPhone,
  calculateCartSummary,
} from "../../../../../backend/lib/ai-shopping-assistant.server.ts";
import { isHumanAgentActive } from "../../../../../backend/lib/smart-assistant.server.ts";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const phone = searchParams.get("phone") || "";
  const cleanPhone = clean10DigitPhone(phone);

  if (!cleanPhone) {
    return NextResponse.json({ error: "Missing or invalid phone parameter" }, { status: 400 });
  }

  const session = getShoppingSession(cleanPhone);
  const isAgentHandoff = isHumanAgentActive(cleanPhone) || session.handoffActive;
  const cartSummary = calculateCartSummary(session.pendingCart || []);

  return NextResponse.json({
    success: true,
    data: {
      phone: cleanPhone,
      formattedPhone: session.formattedPhone,
      customerName: session.customerName || "Customer",
      aiEnabled: session.aiEnabled && !isAgentHandoff,
      handoffActive: isAgentHandoff,
      handoffReason: session.handoffReason || (isAgentHandoff ? "Human takeover active" : undefined),
      stage: session.stage,
      language: session.language,
      pendingCart: session.pendingCart || [],
      cartCount: session.pendingCart?.length || 0,
      subtotal: cartSummary.subtotal,
      deliveryCharge: cartSummary.deliveryCharge,
      totalAmount: cartSummary.totalAmount,
      freeDeliveryUnlocked: cartSummary.freeDeliveryUnlocked,
      lastDiscussedProduct: session.lastDiscussedProduct,
      deliveryAddress: session.deliveryAddress,
      messageCount: session.messageCount,
      lastInteractionTime: session.lastInteractionTime,
    },
  });
}
