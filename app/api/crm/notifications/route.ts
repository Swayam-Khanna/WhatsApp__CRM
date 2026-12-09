import { NextRequest, NextResponse } from "next/server";
import { getDatabase } from "../../../../lib/mongodb.ts";
import {
  getStoredNotifications,
  saveStoredNotification,
  markStoredNotificationRead,
  markAllStoredNotificationsRead,
} from "../../../../backend/lib/crm-store.server.ts";
import {
  emitCrmNotification,
  filterNotificationsForUser,
  getUserNotificationPreferences,
  inferNotificationCategory,
} from "../../../../backend/lib/notifications.server.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/notifications?userId=...&role=...&category=...
 * Retrieves CRM notifications filtered by user role, preferences, and category.
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const userId = String(searchParams.get("userId") || "").trim();
    const role = String(searchParams.get("role") || "Admin").trim();
    const category = String(searchParams.get("category") || "all").trim();

    const memoryNotifications = getStoredNotifications();
    let mongoNotifications: any[] = [];

    try {
      const db = await getDatabase();
      if (db) {
        mongoNotifications = await db
          .collection("crm_notifications")
          .find({})
          .sort({ createdAt: -1 })
          .limit(150)
          .toArray();
      }
    } catch (dbErr) {
      console.warn("[CRM Notifications] MongoDB fetch note:", dbErr);
    }

    const notifMap = new Map<string, any>();
    [...memoryNotifications, ...mongoNotifications].forEach((n) => {
      if (!n) return;
      const key = n.eventKey || n.id || (n.orderNumber ? `${n.type || "notif"}:${n.orderNumber}` : "");
      if (key && !notifMap.has(key)) {
        notifMap.set(key, n);
      }
    });

    const merged = Array.from(notifMap.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );

    const prefs = userId ? await getUserNotificationPreferences(userId, role) : null;
    const allForUser = filterNotificationsForUser(merged, {
      userId,
      role,
      scope: prefs?.scope,
      category: "all",
    });

    const filtered = category === "all" ? allForUser : allForUser.filter((n) => inferNotificationCategory(n) === category);
    const unreadCount = allForUser.filter((n) => !n.read).length;

    const categoryCounts: Record<string, number> = {
      all: allForUser.length,
      messages: 0,
      orders: 0,
      payments: 0,
      shipping: 0,
      leads: 0,
      system: 0,
    };
    allForUser.forEach((n) => {
      const cat = inferNotificationCategory(n);
      categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
    });

    return NextResponse.json({
      success: true,
      notifications: filtered,
      unreadCount,
      categoryCounts,
    });
  } catch (error: any) {
    console.error("[CRM Notifications] GET error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to fetch notifications" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/crm/notifications
 * Handles mark_read, mark_all_read, clear_history, and idempotent notification creation.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const userId = String(body.userId || "").trim();

    if (body.action === "mark_read" && body.notificationId) {
      const targetId = String(body.notificationId);
      if (userId) {
        const current = getStoredNotifications();
        const match = current.find(
          (n) => n.id === targetId || n.eventKey === targetId || n.orderId === targetId || n.orderNumber === targetId
        );
        if (match) {
          const readBy = Array.isArray(match.readBy) ? Array.from(new Set([...match.readBy, userId])) : [userId];
          saveStoredNotification({ ...match, read: true, readBy });
        }
      } else {
        markStoredNotificationRead(targetId);
      }

      try {
        const db = await getDatabase();
        if (db) {
          const updateOp: any = { $set: { read: true, updatedAt: new Date() } };
          if (userId) updateOp.$addToSet = { readBy: userId };
          await db.collection("crm_notifications").updateOne(
            { $or: [{ id: targetId }, { eventKey: targetId }, { orderNumber: targetId }, { orderId: targetId }] },
            updateOp
          );
        }
      } catch {}
      return NextResponse.json({ success: true, message: "Marked as read" });
    }

    if (body.action === "mark_all_read") {
      if (userId) {
        const current = getStoredNotifications();
        current.forEach((n) => {
          const readBy = Array.isArray(n.readBy) ? Array.from(new Set([...n.readBy, userId])) : [userId];
          saveStoredNotification({ ...n, read: true, readBy });
        });
      } else {
        markAllStoredNotificationsRead();
      }
      try {
        const db = await getDatabase();
        if (db) {
          const updateOp: any = { $set: { read: true, updatedAt: new Date() } };
          if (userId) updateOp.$addToSet = { readBy: userId };
          await db.collection("crm_notifications").updateMany({}, updateOp);
        }
      } catch {}
      return NextResponse.json({ success: true, message: "All marked as read" });
    }

    if (body.action === "clear_history") {
      if (!userId) {
        return NextResponse.json({ error: "userId is required to clear history" }, { status: 400 });
      }
      const current = getStoredNotifications();
      current.forEach((n) => {
        const clearedBy = Array.isArray(n.clearedBy) ? Array.from(new Set([...n.clearedBy, userId])) : [userId];
        saveStoredNotification({ ...n, clearedBy });
      });
      try {
        const db = await getDatabase();
        if (db) {
          await db.collection("crm_notifications").updateMany(
            {},
            { $addToSet: { clearedBy: userId } }
          );
        }
      } catch {}
      return NextResponse.json({ success: true, message: "Notification history cleared" });
    }

    // Create new idempotent notification
    const saved = body.eventKey
      ? emitCrmNotification({
          eventKey: body.eventKey,
          type: body.type || "system_alert",
          category: body.category || inferNotificationCategory(body),
          title: body.title || "CRM Notification",
          message: body.message || "",
          actionLabel: body.actionLabel,
          targetTab: body.targetTab || "dashboard",
          customerName: body.customerName,
          customerPhone: body.customerPhone,
          orderNumber: body.orderNumber,
          leadId: body.leadId,
          assignedToUserId: body.assignedToUserId,
          amount: body.amount,
        })
      : saveStoredNotification(body);

    return NextResponse.json({ success: true, notification: saved });
  } catch (error: any) {
    console.error("[CRM Notifications] POST error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to process notification" },
      { status: 500 }
    );
  }
}
