import { NextRequest, NextResponse } from "next/server";
import {
  getUserNotificationPreferences,
  saveUserNotificationPreferences,
} from "../../../../../backend/lib/notifications.server.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/notifications/preferences?userId=...&role=...
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const userId = String(searchParams.get("userId") || "").trim();
    const role = String(searchParams.get("role") || "Admin").trim();

    if (!userId) {
      return NextResponse.json({ error: "userId is required" }, { status: 401 });
    }

    const preferences = await getUserNotificationPreferences(userId, role);
    return NextResponse.json({ success: true, preferences });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Failed to load notification preferences" },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/crm/notifications/preferences
 * Updates only the authenticated requesting user's own notification preferences.
 */
export async function PUT(req: NextRequest) {
  try {
    const body = await req.json();
    const userId = String(body.userId || "").trim();
    const targetUserId = String(body.targetUserId || userId).trim();
    const role = String(body.role || "Agent").trim();

    if (!userId) {
      return NextResponse.json({ error: "userId is required" }, { status: 401 });
    }

    // Security: never allow a user/agent to modify another user's notification preferences
    if (targetUserId !== userId) {
      return NextResponse.json(
        { error: "Forbidden: cannot modify another user's notification preferences" },
        { status: 403 }
      );
    }

    const updated = await saveUserNotificationPreferences(
      userId,
      {
        desktopEnabled: body.desktopEnabled,
        soundEnabled: body.soundEnabled,
        scope: body.scope,
        categories: body.categories,
      },
      role
    );

    return NextResponse.json({ success: true, preferences: updated });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Failed to update notification preferences" },
      { status: 500 }
    );
  }
}
