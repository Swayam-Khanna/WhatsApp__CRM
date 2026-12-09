import { NextRequest, NextResponse } from "next/server";
import {
  getNotificationEmitter,
  getUserNotificationPreferences,
  filterNotificationsForUser,
  inferNotificationCategory,
} from "../../../../../backend/lib/notifications.server.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/crm/notifications/stream?userId=...&role=...
 * Real-time Server-Sent Events (SSE) stream for CRM desktop & in-app notifications.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const userId = String(searchParams.get("userId") || "").trim();
  const role = String(searchParams.get("role") || "Admin").trim();

  if (!userId) {
    return NextResponse.json({ error: "Authenticated userId is required" }, { status: 401 });
  }

  const encoder = new TextEncoder();
  const emitter = getNotificationEmitter();

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ type: "connected", userId, timestamp: new Date().toISOString() })}\n\n`
        )
      );

      const onNotification = async (notif: any) => {
        try {
          const prefs = await getUserNotificationPreferences(userId, role);
          const category = inferNotificationCategory(notif);
          if (prefs.categories && prefs.categories[category] === false) {
            return;
          }
          const visible = filterNotificationsForUser([notif], {
            userId,
            role,
            scope: prefs.scope,
          });
          if (visible.length === 0) return;

          const sseData = `data: ${JSON.stringify({ type: "notification", notification: visible[0] })}\n\n`;
          controller.enqueue(encoder.encode(sseData));
        } catch (err) {
          console.warn("[Notification SSE] Enqueue note:", err);
        }
      };

      emitter.on("notification", onNotification);

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(`: heartbeat\n\n`));
        } catch {
          clearInterval(heartbeat);
        }
      }, 15000);

      req.signal.addEventListener("abort", () => {
        clearInterval(heartbeat);
        emitter.off("notification", onNotification);
        try {
          controller.close();
        } catch {}
      });
    },
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Encoding": "none",
    },
  });
}
