import { EventEmitter } from "events";
import fs from "fs";
import path from "path";
import { getDatabase } from "../../lib/mongodb.ts";
import { saveStoredNotification, getStoredNotifications } from "./crm-store.server.ts";

export type CrmNotificationCategory =
  | "messages"
  | "orders"
  | "payments"
  | "shipping"
  | "leads"
  | "system";

export type CrmNotificationEventType =
  | "wa_message_received"
  | "wa_new_conversation"
  | "wa_attachment_received"
  | "wa_human_handover"
  | "wa_conversation_assigned"
  | "wa_delivery_failed"
  | "order_new"
  | "order_confirmed"
  | "order_cancelled"
  | "order_status_changed"
  | "order_attention_required"
  | "payment_verified"
  | "payment_failed"
  | "payment_pending_threshold"
  | "payment_manual_review"
  | "shipment_created"
  | "shipment_status_updated"
  | "shipment_tracking_received"
  | "shipment_delivery_failed"
  | "shipment_delivered"
  | "lead_created"
  | "customer_registered"
  | "lead_assigned"
  | "lead_followup_required"
  | "ai_processing_failed"
  | "ai_unclear_intent"
  | "automation_failed"
  | "webhook_error";

export interface CrmNotificationRecord {
  id: string;
  eventKey: string;
  type: CrmNotificationEventType | string;
  category: CrmNotificationCategory;
  title: string;
  message: string;
  actionLabel?: string;
  targetTab: "inbox" | "orders" | "order_details" | "shipments" | "leads" | "customers" | "settings" | "dashboard";
  customerName?: string;
  customerPhone?: string; // Masked or 10-digit lookup key for inbox routing (never shown raw on desktop lock screen)
  orderNumber?: string;
  leadId?: string;
  assignedToUserId?: string;
  amount?: number;
  read: boolean;
  readBy?: string[];
  clearedBy?: string[];
  createdAt: string;
}

export interface UserNotificationPreferences {
  userId: string;
  desktopEnabled: boolean;
  soundEnabled: boolean;
  scope: "all" | "assigned_only";
  categories: Record<CrmNotificationCategory, boolean>;
  updatedAt: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __crmNotificationEmitter: EventEmitter | undefined;
  // eslint-disable-next-line no-var
  var __crmNotificationPrefs: Record<string, UserNotificationPreferences> | undefined;
}

export function getNotificationEmitter(): EventEmitter {
  if (!globalThis.__crmNotificationEmitter) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(100);
    globalThis.__crmNotificationEmitter = emitter;
  }
  return globalThis.__crmNotificationEmitter;
}

const PREFS_FILE = path.join(process.cwd(), ".crm_data", "notification_preferences.json");

export function getDefaultNotificationPreferences(userId: string, role?: string): UserNotificationPreferences {
  const isRestrictedRole = String(role || "").toLowerCase() === "agent";
  return {
    userId,
    desktopEnabled: false,
    soundEnabled: true,
    scope: isRestrictedRole ? "assigned_only" : "all",
    categories: {
      messages: true,
      orders: true,
      payments: true,
      shipping: true,
      leads: true,
      system: true,
    },
    updatedAt: new Date().toISOString(),
  };
}

function loadPrefsMap(): Record<string, UserNotificationPreferences> {
  if (!globalThis.__crmNotificationPrefs) {
    try {
      if (fs.existsSync(PREFS_FILE)) {
        globalThis.__crmNotificationPrefs = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8")) || {};
      } else {
        globalThis.__crmNotificationPrefs = {};
      }
    } catch {
      globalThis.__crmNotificationPrefs = {};
    }
  }
  return globalThis.__crmNotificationPrefs!;
}

export async function getUserNotificationPreferences(userId: string, role?: string): Promise<UserNotificationPreferences> {
  const cleanId = String(userId || "").trim();
  if (!cleanId) return getDefaultNotificationPreferences("anonymous", role);

  const map = loadPrefsMap();
  if (map[cleanId]) return map[cleanId];

  try {
    const db = await getDatabase();
    if (db) {
      const doc = await db.collection("crm_notification_preferences").findOne({ userId: cleanId });
      if (doc) {
        const merged: UserNotificationPreferences = {
          ...getDefaultNotificationPreferences(cleanId, role),
          ...(doc as any),
          userId: cleanId,
          categories: {
            ...getDefaultNotificationPreferences(cleanId, role).categories,
            ...((doc as any).categories || {}),
          },
        };
        map[cleanId] = merged;
        return merged;
      }
    }
  } catch {}

  return getDefaultNotificationPreferences(cleanId, role);
}

export async function saveUserNotificationPreferences(
  userId: string,
  updates: Partial<Omit<UserNotificationPreferences, "userId">>,
  role?: string
): Promise<UserNotificationPreferences> {
  const cleanId = String(userId || "").trim();
  const current = await getUserNotificationPreferences(cleanId, role);
  const next: UserNotificationPreferences = {
    ...current,
    desktopEnabled: typeof updates.desktopEnabled === "boolean" ? updates.desktopEnabled : current.desktopEnabled,
    soundEnabled: typeof updates.soundEnabled === "boolean" ? updates.soundEnabled : current.soundEnabled,
    scope: updates.scope === "assigned_only" || updates.scope === "all" ? updates.scope : current.scope,
    categories: {
      ...current.categories,
      ...(updates.categories || {}),
    },
    userId: cleanId,
    updatedAt: new Date().toISOString(),
  };

  const map = loadPrefsMap();
  map[cleanId] = next;
  try {
    fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true });
    fs.writeFileSync(PREFS_FILE, JSON.stringify(map, null, 2));
  } catch {}

  try {
    const db = await getDatabase();
    if (db) {
      await db.collection("crm_notification_preferences").updateOne(
        { userId: cleanId },
        { $set: next },
        { upsert: true }
      );
    }
  } catch {}

  return next;
}

export function inferNotificationCategory(notif: any): CrmNotificationCategory {
  if (notif?.category && ["messages", "orders", "payments", "shipping", "leads", "system"].includes(notif.category)) {
    return notif.category;
  }
  const t = String(notif?.type || "").toLowerCase();
  if (t.includes("payment") || t.includes("screenshot")) return "payments";
  if (t.includes("ship") || t.includes("deliver") || t.includes("track")) return "shipping";
  if (t.includes("order")) return "orders";
  if (t.includes("lead") || t.includes("customer_registered")) return "leads";
  if (t.includes("wa_") || t.includes("message") || t.includes("handover") || t.includes("chat")) return "messages";
  return "system";
}

export function filterNotificationsForUser(
  notifications: any[],
  opts: { userId?: string; role?: string; scope?: "all" | "assigned_only"; category?: string }
): any[] {
  const userId = String(opts.userId || "").trim();
  const roleLower = String(opts.role || "admin").toLowerCase();
  const isAdmin = roleLower === "admin" || roleLower === "manager" || roleLower === "store admin";
  const scope = opts.scope || (isAdmin ? "all" : "assigned_only");

  return (notifications || [])
    .filter((n) => {
      if (!n) return false;
      if (userId && Array.isArray(n.clearedBy) && n.clearedBy.includes(userId)) {
        return false;
      }
      if (scope === "assigned_only" && userId) {
        if (n.assignedToUserId && n.assignedToUserId !== userId) return false;
        // System alerts still visible to admins, but for assigned_only agents require assignment unless unassigned handover
        if (!n.assignedToUserId && !isAdmin && inferNotificationCategory(n) === "system") return false;
      }
      if (opts.category && opts.category !== "all") {
        if (inferNotificationCategory(n) !== opts.category) return false;
      }
      return true;
    })
    .map((n) => ({
      ...n,
      category: inferNotificationCategory(n),
      read: Boolean(n.read || (userId && Array.isArray(n.readBy) && n.readBy.includes(userId))),
    }));
}

/**
 * Emits a real, idempotent CRM notification:
 * 1. Deduplicates by eventKey so duplicate webhooks never produce duplicate alerts.
 * 2. Persists to disk store & MongoDB (non-blocking).
 * 3. Broadcasts over the real-time SSE emitter immediately.
 */
export function emitCrmNotification(params: {
  eventKey: string;
  type: CrmNotificationEventType | string;
  category: CrmNotificationCategory;
  title: string;
  message: string;
  actionLabel?: string;
  targetTab?: CrmNotificationRecord["targetTab"];
  customerName?: string;
  customerPhone?: string;
  orderNumber?: string;
  leadId?: string;
  assignedToUserId?: string;
  amount?: number;
}): CrmNotificationRecord | null {
  if (!params.eventKey || !params.title || !params.message) return null;

  // Ensure emitter is initialized before saveStoredNotification broadcasts
  getNotificationEmitter();

  // Check if already exists by eventKey so we don't re-emit duplicate webhooks
  const existing = getStoredNotifications().find((n) => n.eventKey === params.eventKey);
  if (existing) {
    return existing as CrmNotificationRecord;
  }

  const record: CrmNotificationRecord = {
    id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    eventKey: params.eventKey,
    type: params.type,
    category: params.category,
    title: params.title,
    message: params.message,
    actionLabel: params.actionLabel,
    targetTab: params.targetTab || "dashboard",
    customerName: params.customerName,
    customerPhone: params.customerPhone,
    orderNumber: params.orderNumber,
    leadId: params.leadId,
    assignedToUserId: params.assignedToUserId,
    amount: params.amount,
    read: false,
    readBy: [],
    clearedBy: [],
    createdAt: new Date().toISOString(),
  };

  const saved = saveStoredNotification(record);

  // Non-blocking MongoDB persistence
  getDatabase()
    .then((db) => {
      if (db && saved) {
        return db.collection("crm_notifications").updateOne(
          { eventKey: saved.eventKey },
          { $setOnInsert: saved },
          { upsert: true }
        );
      }
    })
    .catch(() => {});

  return saved as CrmNotificationRecord;
}
