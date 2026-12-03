import { NextRequest, NextResponse } from "next/server";
import {
  getShoppingSession,
  updateShoppingSession,
  clean10DigitPhone,
  calculateCartSummary,
} from "../../../../../backend/lib/ai-shopping-assistant.server.ts";
import { getAiCrmConfig, updateAiCrmConfig } from "../../../../../backend/lib/ai-crm-intelligence.server.ts";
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
  const aiConfig = getAiCrmConfig();

  return NextResponse.json({
    success: true,
    data: {
      phone: cleanPhone,
      formattedPhone: session.formattedPhone,
      customerName: session.customerName || "Customer",
      aiEnabled: aiConfig.automatedRepliesEnabled && session.aiEnabled && !isAgentHandoff,
      handoffActive: isAgentHandoff,
      handoffReason: session.handoffReason || (isAgentHandoff ? "Human takeover active" : undefined),
      escalationReason: session.escalationReason,
      stage: session.stage,
      language: session.language,
      lastIntent: session.lastIntent,
      lastConfidence: session.lastConfidence,
      lastAction: session.lastAction,
      lastActionSucceeded: session.lastActionSucceeded,
      relatedOrderId: session.relatedOrderId,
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
      config: aiConfig,
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { phone, aiEnabled, handoffActive, config } = body || {};

    let updatedConfig = getAiCrmConfig();
    if (config && typeof config === "object") {
      updatedConfig = updateAiCrmConfig(config);
    }

    let updatedSession: any = null;
    if (phone) {
      const cleanPhone = clean10DigitPhone(String(phone));
      if (cleanPhone) {
        const updates: any = {};
        if (typeof aiEnabled === "boolean") updates.aiEnabled = aiEnabled;
        if (typeof handoffActive === "boolean") {
          updates.handoffActive = handoffActive;
          if (!handoffActive) updates.escalationReason = undefined;
        }
        updatedSession = updateShoppingSession(cleanPhone, updates);
      }
    }

    return NextResponse.json({
      success: true,
      config: updatedConfig,
      session: updatedSession
        ? {
            phone: updatedSession.phone,
            aiEnabled: updatedSession.aiEnabled,
            handoffActive: updatedSession.handoffActive,
            stage: updatedSession.stage,
          }
        : undefined,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Failed to update AI settings" }, { status: 400 });
  }
}
