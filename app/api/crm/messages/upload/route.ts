import { NextRequest, NextResponse } from "next/server";
import { uploadWhatsAppMedia, sendWhatsAppMediaMessage, validateWhatsAppPhoneNumber, validateWhatsAppMediaFile } from "../../../../../backend/lib/whatsapp.server.ts";
import { saveStoredMessage } from "../../../../../backend/lib/crm-store.server.ts";
import { getDatabase } from "../../../../../lib/mongodb.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/messages/upload
 * Handles direct file upload (image, video, document, audio) from CRM UI,
 * uploads to Meta Cloud API, and sends it directly to the customer on WhatsApp.
 */
export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const to = (formData.get("to") as string | null) || "";
    const caption = (formData.get("caption") as string | null) || "";
    const customerId = (formData.get("customerId") as string | null) || "";
    const orderNumber = (formData.get("orderNumber") as string | null) || "";

    if (!to) {
      return NextResponse.json({ error: "Recipient phone number ('to') is required" }, { status: 400 });
    }
    const phoneCheck = validateWhatsAppPhoneNumber(to);
    if (!phoneCheck.valid) {
      return NextResponse.json(
        { success: false, invalidPhone: true, error: phoneCheck.error || `Invalid phone number "${to}". Media was NOT sent.` },
        { status: 400 }
      );
    }
    if (!file) {
      return NextResponse.json({ error: "File attachment is required" }, { status: 400 });
    }

    // Determine & validate WhatsApp media type and size against Meta Cloud API limits
    const mimeType = file.type || "application/octet-stream";
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const mediaValidation = validateWhatsAppMediaFile({
      mimeType,
      sizeBytes: buffer.byteLength,
      filename: file.name,
    });
    if (!mediaValidation.valid || !mediaValidation.mediaType) {
      return NextResponse.json(
        { success: false, error: mediaValidation.error || "Unsupported file type or size for WhatsApp." },
        { status: 400 }
      );
    }
    const mediaType = mediaValidation.mediaType;

    // 1. Upload to Meta Cloud API media storage
    const uploadRes = await uploadWhatsAppMedia({
      buffer,
      filename: file.name || `attachment-${Date.now()}`,
      mimeType,
    });

    if (!uploadRes.success || !uploadRes.mediaId) {
      if (!process.env.WHATSAPP_ACCESS_TOKEN) {
        uploadRes.success = true;
        uploadRes.mediaId = `media_sim_${Date.now()}`;
      } else {
        console.error("[CRM Media Upload] Failed to upload to Meta:", uploadRes.error);
        return NextResponse.json({ error: uploadRes.error || "Failed to upload file to WhatsApp" }, { status: 502 });
      }
    }

    // 2. Dispatch media message to customer
    const sendRes = await sendWhatsAppMediaMessage({
      to,
      type: mediaType,
      mediaId: uploadRes.mediaId,
      filename: file.name,
      caption,
    });

    // 3. Construct CRM message record
    const cleanTo = to.replace(/\D/g, "");
    const messageRecord = {
      id: sendRes.messageId || `msg_${Date.now()}`,
      direction: "outbound",
      sender: "business",
      from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
      to: sendRes.recipientPhone || cleanTo,
      text: caption || `[${mediaType.toUpperCase()} Attachment: ${file.name}]`,
      type: mediaType,
      mediaId: uploadRes.mediaId,
      mimeType,
      filename: file.name,
      fileSize: buffer.byteLength,
      timestamp: new Date().toISOString(),
      status: sendRes.success ? "sent" : "failed",
      error: sendRes.success ? undefined : sendRes.error || "WhatsApp media delivery failed",
      customerId,
      orderNumber,
      mode: sendRes.mode,
      whatsappUrl: sendRes.whatsappUrl || null,
      createdAt: new Date(),
    };

    if (!globalThis.__globalWhatsAppFeed) {
      globalThis.__globalWhatsAppFeed = [];
    }
    globalThis.__globalWhatsAppFeed.unshift(messageRecord);
    saveStoredMessage(messageRecord);

    // 4. Persist to PostgreSQL (Primary)
    try {
      const { db: pgDb } = await import("../../../../../backend/db.ts");
      const { crmMessages } = await import("../../../../../backend/schema/crm.ts");
      await pgDb
        .insert(crmMessages)
        .values({
          id: messageRecord.id,
          direction: "outbound",
          sender: "business",
          from: messageRecord.from,
          to: messageRecord.to,
          text: messageRecord.text,
          type: messageRecord.type,
          mediaId: messageRecord.mediaId,
          mimeType: messageRecord.mimeType,
          status: sendRes.success ? "sent" : "failed",
          customerId: customerId || null,
          orderNumber: orderNumber || null,
          mode: sendRes.mode,
          whatsappUrl: sendRes.whatsappUrl || null,
          createdAt: messageRecord.createdAt,
        })
        .onConflictDoNothing();
    } catch (pgErr) {
      console.warn("[CRM Media Upload] PostgreSQL write warning:", pgErr);
    }

    // 5. Persist to MongoDB (Fallback)
    try {
      const db = await getDatabase();
      if (db) {
        await db.collection("crm_messages").insertOne(messageRecord);

        const to10 = cleanTo.slice(-10);
        if (to10) {
          const formattedPhone = to10.length === 10 ? `+91 ${to10.slice(0, 5)} ${to10.slice(5)}` : `+${to10}`;
          await db.collection("crm_conversations").updateOne(
            { phone: to10 },
            {
              $set: {
                id: `conv_${to10}`,
                customerPhone: formattedPhone,
                lastMessageText: caption || `📷 ${file.name}`,
                lastMessageTime: messageRecord.timestamp,
                unreadCount: 0,
                updatedAt: new Date(),
              },
            },
            { upsert: true }
          );
        }
      }
    } catch (dbErr) {
      console.warn("[CRM Media Upload] MongoDB write warning:", dbErr);
    }

    if (!sendRes.success) {
      return NextResponse.json(
        {
          success: false,
          error: sendRes.error || "WhatsApp Cloud API failed to send the attachment.",
          messageRecord,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      result: {
        ...sendRes,
        success: true,
        messageId: sendRes.messageId || messageRecord.id,
      },
      messageRecord,
    });
  } catch (err: any) {
    console.error("[CRM Media Upload] Exception:", err);
    return NextResponse.json({ error: err?.message || "Failed to process media upload" }, { status: 500 });
  }
}
