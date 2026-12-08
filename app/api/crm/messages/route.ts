import { NextRequest, NextResponse } from "next/server.js";
import {
  sendWhatsAppTextMessage,
  sendWhatsAppMediaMessage,
  sendWhatsAppPaymentQr,
  validateWhatsAppPhoneNumber,
  getWhatsAppIntegrationStatus,
  runPeriodicMetaWebhookAudit,
} from "../../../../backend/lib/whatsapp.server.ts";
import {
  db as pgDb,
  isPostgresConfigured,
  isPostgresAvailable,
  reportPostgresFailure,
  reportPostgresSuccess,
} from "../../../../backend/db.ts";
import { crmMessages } from "../../../../backend/schema/crm.ts";
import { desc, or, ilike, eq } from "drizzle-orm";
import { getDatabase } from "../../../../lib/mongodb.ts";
import {
  getStoredMessages,
  getStoredOrders,
  saveStoredMessage,
  markMessageSent,
  getDeletedContacts,
  recordDeletedContact,
  resurrectContact,
  isContactDeleted,
  getStoreUpdateTimestamp,
} from "../../../../backend/lib/crm-store.server.ts";
import {
  isOutboundDuplicate,
  recordOutboundDispatch,
  claimMessageForProcessing,
  markMessageReplySent,
  markMessageReplyFailed,
  isMessageAlreadyReplied,
} from "../../../../backend/lib/message-lock.server.ts";

export const dynamic = "force-dynamic";

// In-memory response cache to protect DB and reduce server CPU & RAM churn
interface MessagesCacheEntry {
  data: any;
  timestamp: number;
  storeUpdate: number;
}
const messagesCache = new Map<string, MessagesCacheEntry>();

function invalidateMessagesCache() {
  messagesCache.clear();
}

/**
 * GET /api/crm/messages
 * Retrieves live WhatsApp messages feed combining Persistent Disk Store, PostgreSQL & MongoDB.
 * Filters out deleted contacts and returns authoritative deleted lists for universal multi-device sync.
 */
export async function GET(req: NextRequest) {
  // Continuous self-healing watchdog: Audit Meta WABA webhook subscription every 5 minutes in background
  runPeriodicMetaWebhookAudit().catch(() => {});

  const { searchParams } = new URL(req.url);
  const phone = searchParams.get("phone");
  const cacheKey = phone ? phone.replace(/\D/g, "").slice(-10) : "all";

  // 1. Serve from in-memory cache if fresh (2.5 second TTL) and store hasn't been updated
  const cached = messagesCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 2500 && cached.storeUpdate >= getStoreUpdateTimestamp()) {
    return NextResponse.json(cached.data);
  }

  const health = getWhatsAppIntegrationStatus();
  const deletedInfo = getDeletedContacts();
  const deletedPhoneSet = new Set(deletedInfo.phones.map((p) => p.replace(/\D/g, "").slice(-10)));
  const deletedCustIdSet = new Set(deletedInfo.customerIds);

  try {
    const cleanPhone = phone ? phone.replace(/\D/g, "").slice(-10) : "";
    let pgMessages: any[] = [];

    // 2. Primary relational storage: PostgreSQL via Drizzle ORM (when configured & available)
    if (isPostgresAvailable()) {
      try {
        if (cleanPhone) {
          pgMessages = await pgDb
            .select()
            .from(crmMessages)
            .where(or(ilike(crmMessages.from, `%${cleanPhone}%`), ilike(crmMessages.to, `%${cleanPhone}%`)))
            .orderBy(desc(crmMessages.createdAt))
            .limit(400);
        } else {
          pgMessages = await pgDb
            .select()
            .from(crmMessages)
            .orderBy(desc(crmMessages.createdAt))
            .limit(400);
        }
        reportPostgresSuccess();
      } catch (pgErr: any) {
        reportPostgresFailure(pgErr);
        console.warn("[PostgreSQL] Messages query note:", pgErr?.message || pgErr);
      }
    }

    // 3. Secondary fallback storage: MongoDB Atlas
    let dbMessages: any[] = [];
    try {
      const mongoDb = await getDatabase();
      if (mongoDb) {
        const query = cleanPhone
          ? {
              $or: [
                { to: { $regex: cleanPhone } },
                { from: { $regex: cleanPhone } },
              ],
            }
          : {};

        dbMessages = await mongoDb
          .collection("crm_messages")
          .find(query)
          .sort({ createdAt: -1, timestamp: -1 })
          .limit(400)
          .toArray();

        // Self-healing: Ensure sent order confirmations from crm_orders (e.g. WhatsApp Order)
        // always appear in CRM Inbox even if crm_messages insert was missed on an older deploy
        try {
          const ordQuery: any = { "whatsappConfirmation.sent": true };
          if (cleanPhone) {
            ordQuery.customerPhone = { $regex: cleanPhone };
          }
          const confirmedOrders = await mongoDb
            .collection("crm_orders")
            .find(ordQuery)
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray();

          const existingMsgIds = new Set(dbMessages.map((m: any) => m.id).filter(Boolean));
          for (const ord of confirmedOrders) {
            const wc = ord.whatsappConfirmation;
            if (!wc?.messageId || existingMsgIds.has(wc.messageId)) continue;
            let decodedText = "";
            if (wc.whatsappUrl) {
              try {
                const u = new URL(wc.whatsappUrl);
                decodedText = u.searchParams.get("text") || "";
              } catch {}
            }
            if (!decodedText) {
              decodedText = `Namaste ${ord.customerName || "Customer"} ji! 🙏 Your Prajnaa Market order #${ord.orderNumber || ord.id} has been received.`;
            }
            const reconstructed = {
              id: wc.messageId,
              direction: "outbound",
              sender: "business",
              from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
              to: wc.recipient || (ord.customerPhone || "").replace(/\D/g, ""),
              customerName: ord.customerName || "Customer",
              text: decodedText,
              timestamp: wc.sentAt || ord.createdAt || new Date().toISOString(),
              status: "sent",
              orderNumber: ord.orderNumber || ord.id,
              type: "order_confirmation",
              mode: wc.mode || "cloud_api",
              whatsappUrl: wc.whatsappUrl || null,
              createdAt: wc.sentAt || ord.createdAt || new Date().toISOString(),
            };
            dbMessages.push(reconstructed);
            existingMsgIds.add(wc.messageId);
          }
        } catch {}
      }
    } catch (mongoErr) {
      // In PostgreSQL-first or file-first deployments, MongoDB timeout/skip is handled gracefully
    }

    // 3.5. Universal Cloud Sync: When running in local dev / hybrid mode,
    // seamlessly pull live inbound WhatsApp messages received by public webhook (crm.prajnaa.in)
    let prodMessages: any[] = [];
    const hostHeader = req.headers.get("host") || "";
    const isLocalEnv = !hostHeader || hostHeader.includes("localhost") || hostHeader.includes("127.0.0.1");
    if (isLocalEnv && req.headers.get("x-crm-source") !== "local-sync") {
      try {
        const prodUrl = cleanPhone
          ? `https://crm.prajnaa.in/api/crm/messages?phone=${cleanPhone}`
          : "https://crm.prajnaa.in/api/crm/messages";
        const controller = new AbortController();
        const fetchTimer = setTimeout(() => controller.abort(), 2500);
        const prodRes = await fetch(prodUrl, {
          signal: controller.signal,
          headers: { "x-crm-source": "local-sync" },
        });
        clearTimeout(fetchTimer);
        if (prodRes.ok) {
          const prodData = await prodRes.json();
          if (Array.isArray(prodData.messages)) {
            prodMessages = prodData.messages;
            prodMessages.forEach((pm: any) => {
              if (pm && pm.id) {
                saveStoredMessage(pm);
                const fromP = (pm.from || "").replace(/\D/g, "").slice(-10);
                const toP = (pm.to || "").replace(/\D/g, "").slice(-10);
                if (fromP) resurrectContact(fromP);
                if (toP) resurrectContact(toP);
              }
            });
          }
        }
      } catch (syncErr) {
        // Silently continue if network is unavailable
      }
    }

    // 4. Base persistent store (disk-backed, survives server restarts and multi-device access)
    const storedBase = getStoredMessages();

    // Fast O(N) deduplication using Hash Sets
    const seenIds = new Set<string>();
    const seenSignatures = new Set<string>();
    const uniqueMsgs: any[] = [];

    const allMsgs = [...storedBase, ...(prodMessages || []), ...(pgMessages || []), ...(dbMessages || [])].sort(
      (a: any, b: any) =>
        new Date(b?.timestamp || b?.createdAt || 0).getTime() -
        new Date(a?.timestamp || a?.createdAt || 0).getTime()
    );

    for (const m of allMsgs) {
      if (!m) continue;
      if (m.id && seenIds.has(m.id)) continue;

      const mFrom = (m.from || "").replace(/\D/g, "").slice(-10);
      const mTo = (m.to || "").replace(/\D/g, "").slice(-10);

      // Exclude messages belonging to deleted contacts
      if (mFrom && deletedPhoneSet.has(mFrom)) continue;
      if (mTo && deletedPhoneSet.has(mTo)) continue;
      if (m.customerId && deletedCustIdSet.has(m.customerId)) continue;

      // Filter by phone if specified
      if (cleanPhone && mFrom !== cleanPhone && mTo !== cleanPhone) continue;

      const textTrim = (m.text || "").trim();
      const timeMs = Math.floor(new Date(m.timestamp || m.createdAt || 0).getTime() / 4000); // 4-sec bucket
      const sig = `${mFrom}_${mTo}_${textTrim}_${timeMs}`;

      if (seenSignatures.has(sig)) continue;

      if (m.id) seenIds.add(m.id);
      seenSignatures.add(sig);
      uniqueMsgs.push(m);
      if (uniqueMsgs.length >= 500) break;
    }

    // Sanitize any malformed duplicate origin URLs
    const cleanOrigin = isLocalEnv ? `http://${hostHeader || "127.0.0.1:3000"}` : `https://${hostHeader || "crm.prajnaa.in"}`;

    const cleanedMsgs = uniqueMsgs.map((m: any) => {
      if (typeof m.text === "string" && (m.text.includes("/catalogue") || m.text.includes("/customer") || m.text.includes("/catalog"))) {
        const cleanedText = m.text
          .replace(/https?:\/\/[^\s]+https?:\/\/[^\s]*\/(?:catalogue|customer|catalog)([^\s]*)/gi, `${cleanOrigin}/catalogue$1`)
          .replace(/https?:\/\/[^\s]+http\/[^\s]*\/(?:catalogue|customer|catalog)([^\s]*)/gi, `${cleanOrigin}/catalogue$1`);
        return { ...m, text: cleanedText };
      }
      return m;
    });

    const responsePayload = {
      success: true,
      messages: cleanedMsgs,
      deletedPhones: deletedInfo.phones,
      deletedCustomerIds: deletedInfo.customerIds,
      health,
      storage: "persistent_hybrid",
    };

    // Cache the compiled payload for 2.5s
    messagesCache.set(cacheKey, { data: responsePayload, timestamp: Date.now(), storeUpdate: getStoreUpdateTimestamp() });

    return NextResponse.json(responsePayload);
  } catch (err: any) {
    console.error("[CRM Messages GET] Error:", err?.message || err);
    const feed = getStoredMessages();
    return NextResponse.json({
      success: true,
      messages: feed,
      deletedPhones: deletedInfo.phones,
      deletedCustomerIds: deletedInfo.customerIds,
      health,
      storage: "persistent_fallback",
    });
  }
}

/**
 * POST /api/crm/messages
 * Sends a WhatsApp message.
 * If sender === "customer", records inbound message and immediately fires an automated reply.
 * Persists universally to disk, PostgreSQL, and MongoDB so every device gets the exact same state.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      to,
      text = "",
      customerId,
      orderNumber,
      customerName,
      sender = "business",
      type = "text",
      mediaUrl,
      mediaId,
      mimeType,
      filename,
      template,
    } = body;

    if (!to || (!text && !mediaUrl && !mediaId && !template && type !== "payment_qr")) {
      return NextResponse.json({ error: "Recipient phone 'to' and message content are required" }, { status: 400 });
    }

    let mongoDb: any = null;
    try {
      mongoDb = await getDatabase();
    } catch (dbErr) {
      console.warn("[MongoDB] Operating in persistent disk fallback:", dbErr);
    }

    // SCENARIO A: Inbound Customer Message (Triggers Instant Automated Reply)
    if (sender === "customer") {
      const adminPhone = (process.env.ADMIN_WHATSAPP_NUMBER || "918091265690").replace(/\D/g, "").slice(-10);
      let customerPhoneTarget = to;
      const fromNum = (body.from || "").replace(/\D/g, "");
      const toNum = (to || "").replace(/\D/g, "");

      if (fromNum && fromNum.length >= 10 && fromNum.slice(-10) !== adminPhone) {
        customerPhoneTarget = body.from;
      } else if (toNum && toNum.length >= 10 && toNum.slice(-10) !== adminPhone) {
        customerPhoneTarget = to;
      } else if (body.phone || body.customerPhone) {
        customerPhoneTarget = body.phone || body.customerPhone;
      }

      const fromClean = (customerPhoneTarget || "").replace(/\D/g, "").slice(-10);
      const host = req.headers.get("host") || undefined;
      const msgId = body.id || `msg_cust_${Date.now()}`;

      // Resurrect contact if customer contacts again
      if (fromClean) {
        resurrectContact(fromClean, customerId);
      }

      let botResult: any = null;
      try {
        const { processAiShoppingAssistantMessage } = await import("../../../../backend/lib/ai-shopping-assistant.server.ts");
        const aiResult = await processAiShoppingAssistantMessage({
          customerPhone: customerPhoneTarget,
          customerText: text,
          customerName,
          messageId: msgId,
          reqHost: host,
        });
        if (aiResult.shouldSend && aiResult.replyText) {
          botResult = {
            replyText: aiResult.replyText,
            shouldSend: true,
            updatedCustomerName: customerName,
            sendPaymentQr: aiResult.sendPaymentQr,
          };
        }
      } catch (aiErr) {
        console.warn("[CRM Messages POST] AI Assistant fallback note:", aiErr);
        const { processSmartCustomerReply } = await import("../../../../backend/lib/smart-assistant.server.ts");
        botResult = await processSmartCustomerReply({
          customerPhone: customerPhoneTarget,
          customerText: text,
          customerName,
          reqHost: host,
        });
      }

      const claim = await claimMessageForProcessing(msgId, { fromPhone: customerPhoneTarget, text });

      const resolvedName = (botResult as any)?.updatedCustomerName || customerName || "Customer";

      const customerMsgRecord = {
        id: msgId,
        direction: "inbound",
        sender: "customer",
        from: customerPhoneTarget,
        to: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
        customerName: resolvedName,
        text,
        timestamp: new Date().toISOString(),
        status: "delivered",
        customerId,
        orderNumber,
        createdAt: new Date().toISOString(),
      };

      // 1. Persist to shared disk store
      saveStoredMessage(customerMsgRecord);

      // 2. Persist to PostgreSQL if configured & available
      if (isPostgresAvailable()) {
        try {
          await pgDb
            .insert(crmMessages)
            .values({
              id: customerMsgRecord.id,
              direction: "inbound",
              sender: "customer",
              from: customerMsgRecord.from,
              to: customerMsgRecord.to,
              customerName: resolvedName,
              text: customerMsgRecord.text,
              type: "text",
              timestamp: new Date(customerMsgRecord.timestamp),
              status: "delivered",
              customerId: customerId || null,
              orderNumber: orderNumber || null,
              createdAt: new Date(),
            })
            .onConflictDoNothing();
          reportPostgresSuccess();
        } catch (pgErr) {
          reportPostgresFailure(pgErr);
          console.warn("[PostgreSQL] Inbound persist note:", pgErr);
        }
      }

      // 3. Persist to MongoDB if available
      if (mongoDb) {
        try {
          await mongoDb.collection("crm_messages").insertOne(customerMsgRecord);
        } catch (e) {
          console.warn("[MongoDB] Note: Failed to persist customer msg:", e);
        }
      }

      let autoReplyRecord: any = null;
      if (claim.claimed && botResult && botResult.shouldSend && botResult.replyText) {
        const autoReplyText = botResult.replyText;
        const replyResult = botResult.sendPaymentQr
          ? await sendWhatsAppPaymentQr({
              to: customerPhoneTarget,
              customerName: resolvedName,
              orderNumber: botResult.sendPaymentQr.orderNumber || orderNumber,
              amountInr: botResult.sendPaymentQr.amountInr,
              customCaption: autoReplyText,
            })
          : await sendWhatsAppTextMessage({ to: customerPhoneTarget, text: autoReplyText });

        if (replyResult.success) {
          await markMessageReplySent(msgId, {
            replyMessageId: replyResult.messageId,
            replyText: autoReplyText,
            mode: replyResult.mode,
          });
        } else {
          await markMessageReplyFailed(msgId, replyResult.error || "Failed to dispatch auto reply");
        }

        const replyDate = new Date(Math.max(Date.now(), new Date(customerMsgRecord.timestamp).getTime() + 1));
        autoReplyRecord = {
          id: replyResult.messageId || `msg_auto_${Date.now()}`,
          direction: "outbound",
          sender: "business",
          from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
          to: customerPhoneTarget,
          customerName: resolvedName,
          text: autoReplyText,
          timestamp: replyDate.toISOString(),
          status: replyResult.success ? "sent" : "failed",
          error: replyResult.error || undefined,
          isAutomated: true,
          customerId,
          orderNumber,
          mode: replyResult.mode,
          whatsappUrl: replyResult.whatsappUrl || null,
          createdAt: new Date().toISOString(),
        };

        // Persist auto-reply universally
        saveStoredMessage(autoReplyRecord);

        if (isPostgresAvailable()) {
          try {
            await pgDb
              .insert(crmMessages)
              .values({
                id: autoReplyRecord.id,
                direction: "outbound",
                sender: "business",
                from: autoReplyRecord.from,
                to: autoReplyRecord.to,
                customerName: resolvedName,
                text: autoReplyRecord.text,
                type: "text",
                timestamp: new Date(autoReplyRecord.timestamp),
                status: "sent",
                customerId: customerId || null,
                orderNumber: orderNumber || null,
                mode: replyResult.mode,
                whatsappUrl: replyResult.whatsappUrl || null,
                createdAt: new Date(),
              })
              .onConflictDoNothing();
            reportPostgresSuccess();
          } catch (pgErr) {
            reportPostgresFailure(pgErr);
            console.warn("[PostgreSQL] Auto-reply persist note:", pgErr);
          }
        }

        if (mongoDb) {
          try {
            await mongoDb.collection("crm_messages").insertOne(autoReplyRecord);
          } catch (e) {
            console.warn("[MongoDB] Note: Failed to persist auto reply msg:", e);
          }
        }
      }

      invalidateMessagesCache();

      return NextResponse.json({
        success: true,
        inboundMessage: customerMsgRecord,
        autoReply: autoReplyRecord,
        storage: "persistent_universal",
      });
    }

    // SCENARIO B: Outbound Staff / Business Message
    const phoneCheck = validateWhatsAppPhoneNumber(to);
    if (!phoneCheck.valid) {
      return NextResponse.json(
        {
          success: false,
          invalidPhone: true,
          error: phoneCheck.error || `Invalid phone number "${to}". Message was NOT sent.`,
        },
        { status: 400 }
      );
    }

    const cleanTo = phoneCheck.normalized;

    // Resurrect contact if staff sends an outbound message
    if (cleanTo) {
      resurrectContact(cleanTo, customerId);
    }

    // Human takeover safeguard: pause conflicting automated bot replies for this customer
    try {
      const { setHumanAgentHandoff } = await import("../../../../backend/lib/smart-assistant.server.ts");
      setHumanAgentHandoff(cleanTo, "CRM Staff Desk");
    } catch {}

    // Debounce duplicate outbound messages within 5 seconds
    if (isOutboundDuplicate(cleanTo, text, 5000)) {
      console.log(`[CRM Messages] Debounce: Outbound message to ${cleanTo} already dispatched within 5s. Skipping duplicate.`);
      const storedMsgs = getStoredMessages();
      const recent = storedMsgs.find(
        (m: any) =>
          m.direction === "outbound" &&
          (m.to || "").replace(/\D/g, "") === cleanTo
      );
      return NextResponse.json({
        success: true,
        result: { success: true, messageId: recent?.id, mode: "deduped" },
        messageRecord: recent,
        storage: "deduped",
      });
    }

    const storedMsgs = getStoredMessages();
    const clientMsgId = typeof body.clientMessageId === "string" && body.clientMessageId.trim() ? body.clientMessageId.trim() : undefined;
    const recentDuplicate = storedMsgs.find(
      (m: any) =>
        m.direction === "outbound" &&
        ((clientMsgId && m.clientMessageId === clientMsgId && m.status !== "failed") ||
          ((m.to || "").replace(/\D/g, "") === cleanTo &&
            (m.text || "").trim() === text.trim() &&
            m.status !== "failed" &&
            Date.now() - new Date(m.createdAt || m.timestamp || 0).getTime() < 5000))
    );
    if (recentDuplicate) {
      return NextResponse.json({
        success: true,
        result: { success: true, messageId: recentDuplicate.id, mode: recentDuplicate.mode },
        messageRecord: recentDuplicate,
        storage: "deduped",
      });
    }

    let result: any;
    const isMedia = type && type !== "text" && type !== "payment_qr" && (mediaUrl || mediaId);
    if (type === "payment_qr") {
      result = await sendWhatsAppPaymentQr({
        to: cleanTo,
        customerName: customerName || undefined,
        orderNumber: orderNumber || undefined,
        amountInr: Number(body.amountInr || 0) || undefined,
        customCaption: text || undefined,
      });
    } else if (isMedia) {
      result = await sendWhatsAppMediaMessage({
        to: cleanTo,
        type: type as any,
        mediaId,
        mediaUrl,
        filename,
        caption: text,
      });
    } else {
      result = await sendWhatsAppTextMessage({ to: cleanTo, text, template });
    }

    if (!result.success && result.invalidPhone) {
      return NextResponse.json(
        {
          success: false,
          invalidPhone: true,
          error: result.error || `Invalid or undeliverable phone number "${to}". Message was NOT sent.`,
          result,
        },
        { status: 400 }
      );
    }

    if (result.success) {
      recordOutboundDispatch(cleanTo, text || (template ? template.name : ""), result.messageId);
    }

    if (type === "payment_qr" && result.success && orderNumber) {
      try {
        const { recordPaymentEvent } = await import("../../../../backend/lib/payment-verification.server.ts");
        await recordPaymentEvent({
          orderNumber,
          customerPhone: cleanTo,
          provider: "upi_qr",
          expectedAmountInr: Number(body.amountInr || 0) || undefined,
          state: "PAYMENT_QR_SENT",
          note: "Payment QR sent manually from CRM",
        });
      } catch {}
    }

    const messageRecord = {
      id: result.messageId || `msg_${Date.now()}`,
      clientMessageId: clientMsgId,
      direction: "outbound",
      sender: "business",
      from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
      to: result.recipientPhone || cleanTo,
      customerName: customerName || null,
      text: text || result.caption || (template ? `[Template: ${template.name}]` : ""),
      type: type === "payment_qr" ? (result.mediaId ? "image" : "payment_qr") : (type || (template ? "template" : "text")),
      isQr: type === "payment_qr" ? true : undefined,
      qrAmount: type === "payment_qr" ? (Number(body.amountInr || 0) || 0) : undefined,
      mediaId: result.mediaId || mediaId || null,
      mediaUrl: mediaUrl || null,
      mimeType: mimeType || null,
      filename: filename || null,
      timestamp: new Date().toISOString(),
      status: result.success ? "sent" : "failed",
      error: result.error || undefined,
      customerId,
      orderNumber,
      mode: result.mode || "cloud_api",
      whatsappUrl: result.whatsappUrl || null,
      createdAt: new Date().toISOString(),
    };

    // If retrying a previous failed message, mark the original record as sent only when retry succeeded
    if (body.originalFailedId && result.success) {
      markMessageSent(body.originalFailedId, result.messageId);
      if (isPostgresAvailable()) {
        try {
          await pgDb.update(crmMessages).set({ status: "sent" }).where(eq(crmMessages.id, body.originalFailedId));
        } catch {}
      }
      if (mongoDb) {
        try {
          await mongoDb.collection("crm_messages").updateOne(
            { id: body.originalFailedId },
            { $set: { status: "sent", updatedAt: new Date() }, $unset: { error: "" } }
          );
        } catch {}
      }
    }

    // 1. Save to persistent disk store (Primary shared resilience)
    saveStoredMessage(messageRecord);

    // 2. Save permanently to PostgreSQL (when configured & available)
    if (isPostgresAvailable()) {
      try {
        await pgDb
          .insert(crmMessages)
          .values({
            id: messageRecord.id,
            direction: "outbound",
            sender: "business",
            from: messageRecord.from,
            to: messageRecord.to,
            customerName: customerName || null,
            text: messageRecord.text,
            type: messageRecord.type || "text",
            mediaId: messageRecord.mediaId || null,
            mimeType: messageRecord.mimeType || null,
            timestamp: new Date(messageRecord.timestamp),
            status: messageRecord.status,
            customerId: customerId || null,
            orderNumber: orderNumber || null,
            mode: result.mode,
            whatsappUrl: result.whatsappUrl || null,
            createdAt: new Date(),
          })
          .onConflictDoNothing();
        reportPostgresSuccess();
      } catch (pgErr: any) {
        reportPostgresFailure(pgErr);
        console.warn("[PostgreSQL] Outbound message note:", pgErr?.message || pgErr);
      }
    }

    // 3. Save permanently to MongoDB Atlas (when available)
    if (mongoDb) {
      try {
        await mongoDb.collection("crm_messages").insertOne(messageRecord);

        const to10 = cleanTo.slice(-10);
        if (to10) {
          const formattedPhone = to10.length === 10 ? `+91 ${to10.slice(0, 5)} ${to10.slice(5)}` : `+${to10}`;
          await mongoDb.collection("crm_conversations").updateOne(
            { phone: to10 },
            {
              $set: {
                id: `conv_${to10}`,
                customerPhone: formattedPhone,
                lastMessageText: text,
                lastMessageTime: messageRecord.timestamp,
                unreadCount: 0,
                updatedAt: new Date(),
              },
              $setOnInsert: {
                createdAt: new Date(),
                status: "active",
                customerName: customerName || `Patron (${formattedPhone})`,
              },
            },
            { upsert: true }
          );
        }
      } catch (dbErr) {
        console.warn("[MongoDB] Note: Failed to persist outbound message to Atlas:", dbErr);
      }
    }

    invalidateMessagesCache();

    return NextResponse.json(
      {
        success: Boolean(result.success),
        error: result.error || undefined,
        errorCode: result.errorCode || undefined,
        requiresTemplate: result.requiresTemplate || undefined,
        result: {
          ...result,
          messageId: result.messageId || messageRecord.id,
        },
        messageRecord,
        storage: "persistent_universal",
      },
      { status: result.success ? 200 : 502 }
    );
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Failed to send WhatsApp message" }, { status: 500 });
  }
}

/**
 * DELETE /api/crm/messages
 * Permanently deletes a customer contact and all of their messages from disk store, MongoDB Atlas, and PostgreSQL.
 * Synchronizes the deletion across all devices so no device displays ghost chats.
 */
export async function DELETE(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const phone = searchParams.get("phone");
    const customerId = searchParams.get("customerId");

    if (!phone && !customerId) {
      return NextResponse.json({ error: "phone or customerId required" }, { status: 400 });
    }

    const cleanPhone = (phone || "").replace(/\D/g, "").slice(-10);

    // 1. Mark permanently deleted in persistent store & purge messages/inquiries
    recordDeletedContact(cleanPhone, customerId);

    // 2. Clear active conversation session
    if (cleanPhone && globalThis.__crmChatSessions) {
      globalThis.__crmChatSessions.delete(cleanPhone);
    }

    // 3. Delete from MongoDB Atlas if available
    let deletedCount = 0;
    try {
      const mongoDb = await getDatabase();
      if (mongoDb) {
        const orClauses: any[] = [];
        if (cleanPhone) {
          orClauses.push({ from: { $regex: cleanPhone } });
          orClauses.push({ to: { $regex: cleanPhone } });
        }
        if (customerId) {
          orClauses.push({ customerId });
        }

        if (orClauses.length > 0) {
          const res = await mongoDb.collection("crm_messages").deleteMany({ $or: orClauses });
          deletedCount = res.deletedCount;
          if (cleanPhone) {
            await mongoDb.collection("crm_conversations").deleteMany({ phone: cleanPhone });
            await mongoDb.collection("crm_orders").deleteMany({
              $and: [
                { customerPhone: { $regex: cleanPhone } },
                { $or: [{ orderNumber: /INQUIRY/i }, { id: /inq_/i }, { totalPaise: 0 }] },
              ],
            });
            await mongoDb.collection("crm_deleted_contacts").updateOne(
              { phone: cleanPhone },
              { $set: { phone: cleanPhone, customerId: customerId || null, deletedAt: new Date() } },
              { upsert: true }
            );
          }
        }
      }
    } catch (dbErr) {
      console.warn("[MongoDB] Delete note:", dbErr);
    }

    // 4. Delete permanently from PostgreSQL if available
    if (isPostgresConfigured) {
      try {
        if (cleanPhone && customerId) {
          await pgDb
            .delete(crmMessages)
            .where(
              or(
                ilike(crmMessages.from, `%${cleanPhone}%`),
                ilike(crmMessages.to, `%${cleanPhone}%`),
                eq(crmMessages.customerId, customerId)
              )
            );
        } else if (cleanPhone) {
          await pgDb
            .delete(crmMessages)
            .where(
              or(ilike(crmMessages.from, `%${cleanPhone}%`), ilike(crmMessages.to, `%${cleanPhone}%`))
            );
        } else if (customerId) {
          await pgDb.delete(crmMessages).where(eq(crmMessages.customerId, customerId));
        }
      } catch (pgErr) {}
    }

    invalidateMessagesCache();

    return NextResponse.json({
      success: true,
      message: "Contact and all messages deleted permanently across all devices",
      deletedCount,
      deletedPhones: getDeletedContacts().phones,
      deletedCustomerIds: getDeletedContacts().customerIds,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Failed to delete contact messages" }, { status: 500 });
  }
}

/**
 * PATCH /api/crm/messages
 * Auto-heals or updates message delivery status by ID across persistent disk and databases.
 */
export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const { id, status = "sent" } = body;
    if (!id) {
      return NextResponse.json({ error: "Message id required" }, { status: 400 });
    }

    markMessageSent(id);

    try {
      if (isPostgresAvailable()) {
        await pgDb.update(crmMessages).set({ status }).where(eq(crmMessages.id, id));
      }
    } catch {}

    try {
      const mongoDb = await getDatabase();
      if (mongoDb) {
        await mongoDb.collection("crm_messages").updateOne(
          { id },
          { $set: { status, updatedAt: new Date() }, $unset: { error: "" } }
        );
      }
    } catch {}

    invalidateMessagesCache();
    return NextResponse.json({ success: true, id, status });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Failed to update message" }, { status: 500 });
  }
}
