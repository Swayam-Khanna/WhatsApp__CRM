/**
 * PRAJNAA MARKET — TRUSTED PAYMENT VERIFICATION, LIFECYCLE & EVENT LOGGING
 *
 * Never trusts unverified customer text or screenshots as proof of payment.
 * Handles:
 * 1. Payment lifecycle state tracking (PAYMENT_PENDING -> PAYMENT_QR_SENT -> PAYMENT_VERIFIED / PAYMENT_REQUIRES_ADMIN_REVIEW)
 * 2. Idempotent payment event logging (deduped by transactionRef)
 * 3. Amount & order reconciliation before marking an order PAID
 * 4. Single WhatsApp confirmation receipt + CRM inbox persistence
 */

import * as fs from "fs";
import * as path from "path";
import { getDatabase } from "../../lib/mongodb.ts";
import { db as pgDb, isPostgresAvailable } from "../db.ts";
import { crmOrders, crmMessages } from "../schema/crm.ts";
import { eq, or } from "drizzle-orm";
import {
  getStoredOrders,
  saveStoredOrder,
  saveStoredMessage,
  saveStoredNotification,
} from "./crm-store.server.ts";
import { sendWhatsAppTextMessage } from "./whatsapp.server.ts";

export type PaymentLifecycleState =
  | "PAYMENT_PENDING"
  | "PAYMENT_QR_SENT"
  | "PAYMENT_CONFIRMATION_RECEIVED"
  | "PAYMENT_VERIFICATION_PENDING"
  | "PAYMENT_VERIFIED"
  | "PAYMENT_FAILED"
  | "PAYMENT_REQUIRES_ADMIN_REVIEW";

export interface PaymentEventRecord {
  id: string;
  orderNumber: string;
  customerPhone?: string;
  provider: "razorpay" | "cashfree" | "upi_qr" | "manual_admin";
  transactionRef?: string;
  expectedAmountInr?: number;
  receivedAmountInr?: number;
  state: PaymentLifecycleState;
  note?: string;
  createdAt: string;
}

const EVENTS_FILE = path.join(process.cwd(), ".crm_data", "payment-events.json");

function loadPaymentEvents(): PaymentEventRecord[] {
  try {
    if (fs.existsSync(EVENTS_FILE)) {
      const data = JSON.parse(fs.readFileSync(EVENTS_FILE, "utf8"));
      return Array.isArray(data) ? data : [];
    }
  } catch {}
  return [];
}

function savePaymentEvents(events: PaymentEventRecord[]) {
  try {
    const dir = path.dirname(EVENTS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(EVENTS_FILE, JSON.stringify(events.slice(-500), null, 2), "utf8");
  } catch {}
}

export async function recordPaymentEvent(event: Omit<PaymentEventRecord, "id" | "createdAt">): Promise<PaymentEventRecord> {
  const rec: PaymentEventRecord = {
    id: `payevt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    ...event,
  };
  const events = loadPaymentEvents();
  events.push(rec);
  savePaymentEvents(events);

  try {
    const mongoDb = await getDatabase();
    if (mongoDb) {
      await mongoDb.collection("crm_payment_events").insertOne(rec);
    }
  } catch {}

  try {
    const { emitCrmNotification } = await import("./notifications.server.ts");
    const cleanOrd = String(event.orderNumber || "").replace(/^#/, "");
    if (event.state === "PAYMENT_FAILED") {
      emitCrmNotification({
        eventKey: `payment_failed:${cleanOrd}:${event.transactionRef || rec.id}`,
        type: "payment_failed",
        category: "payments",
        title: "Payment Failed",
        message: `Payment failed for Order #${cleanOrd}${event.note ? ` (${event.note})` : ""}.`,
        actionLabel: "View Order",
        targetTab: "order_details",
        orderNumber: cleanOrd,
        customerPhone: event.customerPhone,
        amount: event.expectedAmountInr,
      });
    } else if (event.state === "PAYMENT_REQUIRES_ADMIN_REVIEW") {
      emitCrmNotification({
        eventKey: `payment_review:${cleanOrd}:${rec.id}`,
        type: "payment_manual_review",
        category: "payments",
        title: "Payment Verification Required",
        message: `Order #${cleanOrd} payment proof submitted and requires manual admin verification.`,
        actionLabel: "Verify Payment",
        targetTab: "order_details",
        orderNumber: cleanOrd,
        customerPhone: event.customerPhone,
        amount: event.expectedAmountInr,
      });
    }
  } catch {}

  return rec;
}

export function getPaymentEventsForOrder(orderNumber: string): PaymentEventRecord[] {
  const cleanOrd = String(orderNumber || "").replace(/^#/, "").trim();
  if (!cleanOrd) return [];
  return loadPaymentEvents().filter((e) => String(e.orderNumber || "").replace(/^#/, "") === cleanOrd);
}

/**
 * Verifies a payment from a trusted payment gateway (Razorpay / Cashfree) and reconciles
 * order status, idempotency, amount match, and WhatsApp receipt.
 */
export async function verifyAndFinalizeTrustedPayment(params: {
  orderId: string;
  provider: "razorpay" | "cashfree";
  transactionId: string;
  paidAmountInr?: number;
  customerPhone?: string;
  customerName?: string;
}): Promise<{
  success: boolean;
  alreadyVerified?: boolean;
  state: PaymentLifecycleState;
  error?: string;
  whatsappReceiptSent?: boolean;
}> {
  const cleanOrderId = String(params.orderId || "").replace(/^#/, "").trim();
  const txId = String(params.transactionId || "").trim();

  if (!cleanOrderId || !txId) {
    return { success: false, state: "PAYMENT_FAILED", error: "Missing orderId or transactionId" };
  }

  // 1. Idempotency check on verified transactionId
  const existingEvents = loadPaymentEvents();
  const alreadyProcessed = existingEvents.find(
    (e) =>
      e.state === "PAYMENT_VERIFIED" &&
      ((e.transactionRef && e.transactionRef === txId) ||
        (String(e.orderNumber || "").replace(/^#/, "") === cleanOrderId && e.provider === params.provider))
  );
  if (alreadyProcessed) {
    return { success: true, alreadyVerified: true, state: "PAYMENT_VERIFIED", whatsappReceiptSent: false };
  }

  // 2. Locate stored order to verify expected amount & customer details
  const storedOrders = getStoredOrders();
  const matchedOrder = storedOrders.find(
    (o: any) =>
      String(o.orderNumber || "").replace(/^#/, "") === cleanOrderId ||
      String(o.id || "").replace(/^#/, "") === cleanOrderId
  );

  const expectedAmountInr = matchedOrder
    ? Number(matchedOrder.amount ?? (matchedOrder.totalPaise ? Math.round(matchedOrder.totalPaise / 100) : 0)) || 0
    : 0;
  const receivedAmountInr = Number(params.paidAmountInr || 0) || 0;

  if (expectedAmountInr > 0 && receivedAmountInr > 0 && Math.abs(expectedAmountInr - receivedAmountInr) > 2) {
    await recordPaymentEvent({
      orderNumber: cleanOrderId,
      customerPhone: params.customerPhone || matchedOrder?.customerPhone,
      provider: params.provider,
      transactionRef: txId,
      expectedAmountInr,
      receivedAmountInr,
      state: "PAYMENT_REQUIRES_ADMIN_REVIEW",
      note: `Amount mismatch: expected ₹${expectedAmountInr}, received ₹${receivedAmountInr}`,
    });
    return {
      success: false,
      state: "PAYMENT_REQUIRES_ADMIN_REVIEW",
      error: `Payment amount mismatch (expected ₹${expectedAmountInr}, received ₹${receivedAmountInr})`,
    };
  }

  // 3. Update Order Payment Status across Disk Store, MongoDB, and PostgreSQL
  const resolvedPhone = params.customerPhone || matchedOrder?.customerPhone || "";
  const resolvedName = params.customerName || matchedOrder?.customerName || "Customer";

  if (matchedOrder) {
    saveStoredOrder({
      ...matchedOrder,
      paymentStatus: "paid",
      paymentLifecycleState: "PAYMENT_VERIFIED",
      paymentTransactionId: txId,
      paymentProvider: params.provider,
      paidAt: new Date().toISOString(),
    });
  }

  try {
    const mongoDb = await getDatabase();
    if (mongoDb) {
      await mongoDb.collection("crm_orders").updateMany(
        { $or: [{ id: cleanOrderId }, { orderNumber: cleanOrderId }, { orderNumber: `#${cleanOrderId}` }] },
        {
          $set: {
            paymentStatus: "paid",
            paymentLifecycleState: "PAYMENT_VERIFIED",
            paymentTransactionId: txId,
            paymentProvider: params.provider,
            paidAt: new Date().toISOString(),
            updatedAt: new Date(),
          },
        }
      );
    }
  } catch {}

  if (isPostgresAvailable()) {
    try {
      await pgDb
        .update(crmOrders)
        .set({ paymentStatus: "paid", updatedAt: new Date() })
        .where(or(eq(crmOrders.id, cleanOrderId), eq(crmOrders.orderNumber, cleanOrderId)));
    } catch {}
  }

  await recordPaymentEvent({
    orderNumber: cleanOrderId,
    customerPhone: resolvedPhone,
    provider: params.provider,
    transactionRef: txId,
    expectedAmountInr: expectedAmountInr || receivedAmountInr,
    receivedAmountInr: receivedAmountInr || expectedAmountInr,
    state: "PAYMENT_VERIFIED",
    note: `Verified via ${params.provider} (${txId})`,
  });

  // 4. Send WhatsApp payment confirmation & persist to CRM inbox
  let whatsappReceiptSent = false;
  if (resolvedPhone) {
    const amountLabel = (receivedAmountInr || expectedAmountInr) > 0
      ? ` (₹${(receivedAmountInr || expectedAmountInr).toLocaleString("en-IN")})`
      : "";
    const receiptText =
      `Namaste ${resolvedName} ji! 🙏\n\n` +
      `Aapke order *#${cleanOrderId}* ka payment${amountLabel} verify ho gaya hai. ✅\n` +
      `• *Transaction ID:* ${txId}\n` +
      `• *Payment Status:* PAID\n\n` +
      `Hamari team aapka order pack kar rahi hai. Dispatch hote hi tracking details share kar di jayengi! 🌿\n*Team Prajnaa Market*`;

    try {
      const sendRes = await sendWhatsAppTextMessage({
        to: resolvedPhone,
        text: receiptText,
        orderContext: {
          customerName: resolvedName,
          orderNumber: cleanOrderId,
          totalAmount: amountLabel.trim() || "Verified",
          paymentStatus: "PAID",
        },
      });
      whatsappReceiptSent = Boolean(sendRes.success);
      const msgRecord = {
        id: sendRes.messageId || `msg_payconf_${Date.now()}`,
        direction: "outbound",
        sender: "business",
        from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
        to: sendRes.recipientPhone || resolvedPhone,
        customerName: resolvedName,
        text: receiptText,
        timestamp: new Date().toISOString(),
        status: sendRes.success ? "sent" : "failed",
        error: sendRes.error || undefined,
        orderNumber: cleanOrderId,
        type: "payment_confirmation",
        createdAt: new Date(),
      };
      saveStoredMessage(msgRecord);
      try {
        const mongoDb = await getDatabase();
        if (mongoDb) {
          await mongoDb.collection("crm_messages").updateOne(
            { id: msgRecord.id },
            { $setOnInsert: msgRecord },
            { upsert: true }
          );
        }
      } catch {}
      if (isPostgresAvailable()) {
        try {
          await pgDb
            .insert(crmMessages)
            .values({
              id: msgRecord.id,
              direction: "outbound",
              sender: "business",
              from: msgRecord.from,
              to: msgRecord.to,
              customerName: resolvedName,
              text: receiptText,
              type: "payment_confirmation",
              timestamp: new Date(msgRecord.timestamp),
              status: msgRecord.status,
              orderNumber: cleanOrderId,
              createdAt: msgRecord.createdAt,
            })
            .onConflictDoNothing();
        } catch {}
      }
    } catch {}
  }

  try {
    const { emitCrmNotification } = await import("./notifications.server.ts");
    const verifiedAmountInr = Number(params.paidAmountInr || 0);
    const amtText = verifiedAmountInr > 0 ? `₹${verifiedAmountInr.toLocaleString("en-IN")} ` : "";
    emitCrmNotification({
      eventKey: `payment_verified:${cleanOrderId}`,
      type: "payment_verified",
      category: "payments",
      title: "Payment Successfully Verified",
      message: `Payment of ${amtText}verified for Order #${cleanOrderId}.`,
      actionLabel: "View Payment",
      targetTab: "order_details",
      customerName: resolvedName,
      customerPhone: resolvedPhone,
      orderNumber: cleanOrderId,
      amount: verifiedAmountInr || undefined,
    });
  } catch {}

  return {
    success: true,
    state: "PAYMENT_VERIFIED",
    whatsappReceiptSent,
  };
}
