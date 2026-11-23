import { NextRequest, NextResponse } from "next/server";
import {
  getShoppingSession,
  updateShoppingSession,
  clean10DigitPhone,
  calculateCartSummary,
} from "../../../../../backend/lib/ai-shopping-assistant.server.ts";
import {
  setHumanAgentHandoff,
  releaseHumanAgentHandoff,
} from "../../../../../backend/lib/smart-assistant.server.ts";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const phone = clean10DigitPhone(body.phone || "");
    const enabled = Boolean(body.enabled);
    const agentName = body.agentName || "Store Desk Agent";

    if (!phone) {
      return NextResponse.json({ error: "Missing or invalid phone" }, { status: 400 });
    }

    if (enabled) {
      // Resume AI automation
      releaseHumanAgentHandoff(phone);
      updateShoppingSession(phone, {
        aiEnabled: true,
        handoffActive: false,
        handoffReason: undefined,
        handoffAt: undefined,
      });
    } else {
      // Pause AI automation and activate human handover
      setHumanAgentHandoff(phone, agentName);
      updateShoppingSession(phone, {
        aiEnabled: false,
        handoffActive: true,
        handoffReason: `Manual takeover by ${agentName}`,
        handoffAt: Date.now(),
      });
    }

    const session = getShoppingSession(phone);
    const cartSummary = calculateCartSummary(session.pendingCart || []);

    return NextResponse.json({
      success: true,
      message: enabled
        ? "AI Shopping Assistant resumed for this customer."
        : "AI Shopping Assistant paused. Human agent takeover active.",
      data: {
        phone,
        aiEnabled: session.aiEnabled && !session.handoffActive,
        handoffActive: session.handoffActive,
        stage: session.stage,
        pendingCart: session.pendingCart,
        cartCount: session.pendingCart.length,
        totalAmount: cartSummary.totalAmount,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Failed to toggle AI assistant" }, { status: 500 });
  }
}
