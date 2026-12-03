import {
  db as pgDb,
  isPostgresConfigured,
  isPostgresAvailable,
  reportPostgresFailure,
  reportPostgresSuccess,
} from "../../../../backend/db.ts";
import { crmOrders } from "../../../../backend/schema/crm.ts";
import { desc } from "drizzle-orm";
import { getDatabase } from "../../../../lib/mongodb.ts";
import {
  sendWhatsAppTextMessage,
  buildItemizedCrmOrderConfirmationMessage,
} from "../../../../backend/lib/whatsapp.server.ts";
import {
  getStoredOrders,
  saveStoredOrder,
  saveStoredMessage,
  saveStoredNotification,
  saveStoredCustomerMeta,
  resurrectContact,
} from "../../../../backend/lib/crm-store.server.ts";
import { safeCompare } from "../../../../backend/lib/crypto.ts";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-crm-api-key, x-crm-integration-secret, Authorization",
  "Access-Control-Max-Age": "86400",
};

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

let cachedOrders: { data: any; timestamp: number } | null = null;

function invalidateOrdersCache() {
  cachedOrders = null;
}

/**
 * GET /api/crm/orders
 * Returns authoritative CRM orders combining PostgreSQL, MongoDB, and Persistent Disk Store.
 * Guarantees every device sees identical orders.
 */
export async function GET() {
  // 1. Return from in-memory cache if fresh (2.5 second TTL)
  if (cachedOrders && Date.now() - cachedOrders.timestamp < 2500) {
    return Response.json(cachedOrders.data);
  }

  const storedOrders = getStoredOrders();
  let pgOrders: any[] = [];
  let mongoOrders: any[] = [];

  // 2. Primary relational storage: PostgreSQL (when configured & available)
  if (isPostgresAvailable()) {
    try {
      pgOrders = await pgDb
        .select()
        .from(crmOrders)
        .orderBy(desc(crmOrders.createdAt))
        .limit(100);
      reportPostgresSuccess();
    } catch (err: any) {
      reportPostgresFailure(err);
      console.warn("[PostgreSQL] CRM orders query note:", err?.message || err);
    }
  }

  // 3. Fallback database: MongoDB Atlas
  try {
    const mongoDb = await getDatabase();
    if (mongoDb) {
      mongoOrders = await mongoDb
        .collection("crm_orders")
        .find({})
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
    }
  } catch (err) {
    console.warn("[MongoDB] Orders query note:", err);
  }

  // 3.5. Universal Cloud Sync: When running in local dev / hybrid mode,
  // pull live orders from production (crm.prajnaa.in)
  let prodOrders: any[] = [];
  try {
    const isLocal = process.env.NEXT_PUBLIC_APP_URL?.includes("localhost") || !process.env.VERCEL;
    if (isLocal) {
      const controller = new AbortController();
      const fetchTimer = setTimeout(() => controller.abort(), 2500);
      const prodRes = await fetch("https://crm.prajnaa.in/api/crm/orders", {
        signal: controller.signal,
        headers: { "x-crm-source": "local-sync" },
      });
      clearTimeout(fetchTimer);
      if (prodRes.ok) {
        const prodData = await prodRes.json();
        if (Array.isArray(prodData.orders)) {
          prodOrders = prodData.orders;
          prodOrders.forEach((ro: any) => {
            if (ro && (ro.orderNumber || ro.id)) {
              saveStoredOrder(ro);
            }
          });
        }
      }
    }
  } catch (err) {
    // Silently continue if offline
  }

  // Deduplicate orders by orderNumber / id
  const orderMap = new Map<string, any>();

  // Order of precedence: PostgreSQL > MongoDB > Production Cloud > Persistent Disk Store
  storedOrders.forEach((o) => {
    const num = (o.orderNumber || o.id || "").toString().trim();
    if (num) orderMap.set(num, o);
  });

  prodOrders.forEach((o) => {
    const num = (o.orderNumber || o.id || "").toString().trim();
    if (num) orderMap.set(num, { ...orderMap.get(num), ...o });
  });

  mongoOrders.forEach((o) => {
    const num = (o.orderNumber || o.id || "").toString().trim();
    if (num) orderMap.set(num, { ...orderMap.get(num), ...o });
  });

  pgOrders.forEach((o) => {
    const num = (o.orderNumber || o.id || "").toString().trim();
    if (num) orderMap.set(num, { ...orderMap.get(num), ...o });
  });

  const merged = Array.from(orderMap.values());
  const payload = {
    success: true,
    orders: merged,
    total: merged.length,
    source: "persistent_universal",
  };

  cachedOrders = { data: payload, timestamp: Date.now() };
  return Response.json(payload);
}

/**
 * POST /api/crm/orders
 * Validates, idempotently persists order, and initiates official WhatsApp confirmation.
 * Persists universally to disk, PostgreSQL, and MongoDB so every device gets the exact same state.
 */
export async function POST(req: Request) {
  try {
    // 1. Authenticate if WHATSAPP_CRM_API_KEY / CRM_INTEGRATION_SECRET / ADMIN_API_SECRET is configured
    const expectedApiKey = (
      process.env.WHATSAPP_CRM_API_KEY ||
      process.env.CRM_INTEGRATION_SECRET ||
      process.env.ADMIN_API_SECRET ||
      ""
    ).trim();
    if (expectedApiKey) {
      const authHeader =
        req.headers.get("x-crm-api-key") ||
        req.headers.get("x-crm-integration-secret") ||
        req.headers.get("x-admin-key") ||
        req.headers.get("x-admin-secret") ||
        req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");

      const allowedSecrets = [
        expectedApiKey,
        process.env.CRM_INTEGRATION_SECRET?.trim(),
        process.env.ADMIN_API_SECRET?.trim(),
        process.env.WHATSAPP_CRM_API_KEY?.trim(),
      ].filter(Boolean) as string[];

      const isAuthorized = authHeader && allowedSecrets.some((s) => safeCompare(authHeader.trim(), s));

      if (!isAuthorized) {
        return Response.json(
          { error: "Unauthorized: Invalid or missing CRM API key/secret", code: "UNAUTHORIZED" },
          { status: 401, headers: CORS_HEADERS }
        );
      }
    }

    const newOrder = await req.json();

    // 2. Validate request schema
    if (!newOrder || typeof newOrder !== "object") {
      return Response.json(
        { error: "Invalid order data: Payload must be a non-empty JSON object", code: "INVALID_ORDER_DATA" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const orderNum = (
      newOrder.external_order_id ||
      newOrder.externalOrderId ||
      newOrder.orderNumber ||
      newOrder.id ||
      ""
    ).toString().trim();

    if (!orderNum) {
      return Response.json(
        { error: "Invalid order data: Missing required 'external_order_id', 'orderNumber', or 'id'", code: "MISSING_ORDER_ID" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const rawPhone = (newOrder.customer_phone || newOrder.customerPhone || "").toString().trim();
    const cleanPhoneDigits = rawPhone.replace(/\D/g, "");
    if (!rawPhone || cleanPhoneDigits.length < 10) {
      return Response.json(
        { error: "Invalid order data: Valid 10-digit customer phone number is required", code: "INVALID_PHONE" },
        { status: 400, headers: CORS_HEADERS }
      );
    }
    const customerPhone = cleanPhoneDigits.length === 10
      ? `+91 ${cleanPhoneDigits.slice(0, 5)} ${cleanPhoneDigits.slice(5)}`
      : rawPhone;

    if (!Array.isArray(newOrder.items) || newOrder.items.length === 0) {
      return Response.json(
        { error: "Invalid order data: At least one order item is required in 'items'", code: "EMPTY_ITEMS" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    // Handle delivery address (string or object)
    let fullDeliveryAddress = "";
    let extractedPincode = (newOrder.pincode || newOrder.pin_code || "").toString().trim();
    if (newOrder.delivery_address && typeof newOrder.delivery_address === "object") {
      const addr = newOrder.delivery_address;
      const parts = [
        addr.line1 || addr.address_line1 || "",
        addr.line2 || addr.address_line2 || "",
        addr.city || "",
        addr.state || "",
        addr.country || "India",
      ].filter(Boolean);
      fullDeliveryAddress = parts.join(", ");
      if (!extractedPincode) extractedPincode = (addr.pin_code || addr.pincode || "").toString().trim();
    } else {
      fullDeliveryAddress = (newOrder.delivery_address || newOrder.deliveryAddress || "").toString().trim();
    }

    // Monetary calculations: support subtotal, shipping, discount in either Paise or Rupees
    let totalPaise = 0;
    if (newOrder.totalPaise !== undefined) {
      totalPaise = Number(newOrder.totalPaise);
    } else if (newOrder.total_amount !== undefined) {
      totalPaise = Math.round(Number(newOrder.total_amount) * 100);
    } else if (newOrder.amount !== undefined) {
      totalPaise = Math.round(Number(newOrder.amount) * 100);
    } else {
      totalPaise = newOrder.items.reduce((sum: number, it: any) => {
        const p = it.unit_price ?? it.unitPrice ?? it.price ?? 0;
        const q = it.quantity ?? 1;
        return sum + Math.round(p * q * 100);
      }, 0);
    }

    if (isNaN(totalPaise) || totalPaise < 0) {
      return Response.json(
        { error: "Invalid order data: Total amount must be a non-negative number", code: "INVALID_TOTAL" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const shippingPaise = Math.round(
      Number(
        newOrder.shippingPaise ??
        (newOrder.delivery_charge !== undefined ? newOrder.delivery_charge * 100 : undefined) ??
        (newOrder.deliveryCharge !== undefined ? newOrder.deliveryCharge * 100 : undefined) ??
        (newOrder.shippingFee !== undefined ? newOrder.shippingFee * 100 : undefined) ??
        (newOrder.shipping_fee !== undefined ? newOrder.shipping_fee * 100 : 0)
      )
    );

    const discountPaise = Math.round(
      Number(
        newOrder.discountPaise ??
        (newOrder.discount_amount !== undefined ? newOrder.discount_amount * 100 : undefined) ??
        (newOrder.discountAmount !== undefined ? newOrder.discountAmount * 100 : undefined) ??
        (newOrder.discount !== undefined ? newOrder.discount * 100 : 0)
      )
    );

    const subtotalPaise = Math.round(
      Number(
        newOrder.subtotalPaise ??
        (newOrder.subtotal !== undefined ? newOrder.subtotal * 100 : undefined) ??
        (totalPaise - shippingPaise + discountPaise)
      )
    );

    // Normalize items
    const normalizedItems = newOrder.items.map((it: any) => {
      const price = Number(it.unit_price ?? it.unitPrice ?? it.price ?? (it.unitPricePaise ? it.unitPricePaise / 100 : 0));
      const quantity = Math.max(1, Number(it.quantity ?? 1));
      const total = Number(it.line_total ?? it.lineTotal ?? it.total ?? (price * quantity));
      const resolvedName = (it.product_name || it.productName || it.name || it.title || "Product").toString().trim();
      const resolvedVariant = (it.variant_name || it.variantName || it.weight || it.variant || "").toString().trim();
      return {
        productId: it.product_id || it.productId || `prod_${resolvedName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        name: resolvedName,
        productName: resolvedName,
        product_name: resolvedName,
        sku: it.sku || `PM-${orderNum.slice(-4)}`,
        quantity,
        price,
        unitPrice: price,
        unit_price: price,
        unitPricePaise: Math.round(price * 100),
        total,
        lineTotal: total,
        line_total: total,
        totalPaise: Math.round(total * 100),
        weight: resolvedVariant || "Standard Pack",
        variantName: resolvedVariant || null,
        variant_name: resolvedVariant || null,
      };
    });

    // 3. Lookup existing order in persistent store or MongoDB
    const storedList = getStoredOrders();
    const existingOrder = storedList.find(
      (o) => o.orderNumber === orderNum || o.id === orderNum
    );

    let mongoDb: any = null;
    let dbExistingOrder: any = null;
    try {
      mongoDb = await getDatabase();
      if (mongoDb) {
        dbExistingOrder = await mongoDb.collection("crm_orders").findOne({
          $or: [{ orderNumber: orderNum }, { id: orderNum }],
        });
      }
    } catch (mErr) {
      console.warn("[MongoDB] Connection note:", mErr);
    }

    const previousConfirmation = existingOrder?.whatsappConfirmation || dbExistingOrder?.whatsappConfirmation;
    const alreadyConfirmed = Boolean(previousConfirmation?.sent);

    // 4. Clean and normalize order record
    const customerName = (newOrder.customer_name || newOrder.customerName || existingOrder?.customerName || "Customer").toString().trim();
    const customerEmail = (newOrder.customer_email || newOrder.customerEmail || existingOrder?.customerEmail || null);
    const paymentStatus = (newOrder.payment_status || newOrder.paymentStatus || "pending").toString().toLowerCase();
    const paymentMethod = (newOrder.payment_method || newOrder.paymentMethod || "COD").toString().toUpperCase();

    const targetPhone = (
      newOrder.whatsapp_number ||
      newOrder.whatsappNumber ||
      newOrder.customer_phone ||
      newOrder.customerPhone ||
      customerPhone
    ).toString().trim();

    const isPreorder = Boolean(
      newOrder.is_preorder ??
      newOrder.isPreorder ??
      (newOrder.order_type === "preorder" || newOrder.orderType === "preorder")
    );
    const orderType = (newOrder.order_type || newOrder.orderType || (isPreorder ? "preorder" : "standard")).toString();

    const persistedOrder = {
      ...(existingOrder || dbExistingOrder || {}),
      ...newOrder,
      id: orderNum,
      orderNumber: orderNum,
      customerName,
      customerPhone,
      whatsappNumber: targetPhone,
      customerEmail,
      deliveryAddress: fullDeliveryAddress,
      shippingAddressSnapshot: {
        fullName: customerName,
        phone: customerPhone,
        street: fullDeliveryAddress,
        line1: fullDeliveryAddress,
        addressLine1: fullDeliveryAddress,
        city: newOrder.city || "",
        state: newOrder.state || "",
        pincode: extractedPincode,
        postalCode: extractedPincode,
      },
      pincode: extractedPincode,
      items: normalizedItems,
      totalPaise: Math.round(totalPaise),
      subtotalPaise,
      shippingPaise,
      discountPaise,
      amount: Math.round(totalPaise) / 100,
      totalAmount: Math.round(totalPaise) / 100,
      subtotal: subtotalPaise / 100,
      deliveryCharge: shippingPaise / 100,
      discount: discountPaise / 100,
      status: newOrder.status || "Processing",
      paymentStatus,
      paymentMethod,
      isPreorder,
      orderType,
      source: newOrder.source || "storefront",
      updatedAt: new Date().toISOString(),
    };

    if (!persistedOrder.createdAt) {
      persistedOrder.createdAt = new Date().toISOString();
    }

    // 5. WhatsApp Confirmation
    let whatsappNotification: any = {
      sent: false,
      duplicatePrevented: alreadyConfirmed,
    };

    const customerConsent =
      newOrder.customerOptOut !== true &&
      newOrder.whatsapp_notification_consent !== false &&
      newOrder.whatsappNotificationConsent !== false;

    if (alreadyConfirmed) {
      whatsappNotification = {
        sent: true,
        duplicatePrevented: true,
        messageId: previousConfirmation?.messageId,
        mode: previousConfirmation?.mode,
        sentAt: previousConfirmation?.sentAt,
      };
      persistedOrder.whatsappConfirmation = previousConfirmation;
    } else if (!customerConsent) {
      whatsappNotification = {
        sent: false,
        skipped: true,
        reason: "Customer opted out of WhatsApp notifications",
      };
      persistedOrder.whatsappConfirmation = whatsappNotification;
    } else if (Array.isArray(persistedOrder.items) && persistedOrder.items.length > 0) {
      try {
        const confirmationMessage = buildItemizedCrmOrderConfirmationMessage({
          customerName: persistedOrder.customerName || "Customer",
          orderNumber: orderNum,
          items: persistedOrder.items,
          totalPaise: persistedOrder.totalPaise,
          paymentStatus: persistedOrder.paymentStatus,
          paymentMethod: persistedOrder.paymentMethod,
          shippingPaise: persistedOrder.shippingPaise,
          discountPaise: persistedOrder.discountPaise,
          isPreorder: persistedOrder.isPreorder,
          orderType: persistedOrder.orderType,
          deliveryAddress: fullDeliveryAddress,
          shippingAddressSnapshot: persistedOrder.shippingAddressSnapshot,
        });

        const sendResult = await sendWhatsAppTextMessage({
          to: targetPhone,
          text: confirmationMessage,
          orderContext: {
            customerName: persistedOrder.customerName || "Customer",
            orderNumber: orderNum,
            totalAmount: `₹${Math.round(persistedOrder.totalPaise / 100).toLocaleString("en-IN")} (${(persistedOrder.shippingPaise || 0) > 0 ? `Incl. ₹${Math.round(persistedOrder.shippingPaise / 100)} Delivery` : "FREE Delivery"})`,
            paymentStatus: persistedOrder.paymentStatus || "Pending",
          },
        });

        whatsappNotification = {
          sent: sendResult.success,
          duplicatePrevented: false,
          messageId: sendResult.messageId || null,
          mode: sendResult.mode,
          whatsappUrl: sendResult.whatsappUrl || null,
          recipient: sendResult.recipientPhone || targetPhone,
          error: sendResult.error || null,
          sentAt: new Date().toISOString(),
        };

        persistedOrder.whatsappConfirmation = whatsappNotification;

        // Log confirmation message
        const msgRecord = {
          id: sendResult.messageId || `msg_conf_${Date.now()}`,
          direction: "outbound",
          sender: "business",
          from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
          to: sendResult.recipientPhone || targetPhone,
          customerName: persistedOrder.customerName,
          text: confirmationMessage,
          timestamp: new Date().toISOString(),
          status: sendResult.success ? "sent" : "failed",
          orderNumber: orderNum,
          type: "order_confirmation",
          mode: sendResult.mode,
          whatsappUrl: sendResult.whatsappUrl || null,
          createdAt: new Date().toISOString(),
        };

        saveStoredMessage(msgRecord);

        if (mongoDb) {
          try {
            await mongoDb.collection("crm_messages").updateOne(
              { id: msgRecord.id },
              { $setOnInsert: msgRecord },
              { upsert: true }
            );
            const to10 = (msgRecord.to || "").replace(/\D/g, "").slice(-10);
            if (to10) {
              const formattedPhone = to10.length === 10 ? `+91 ${to10.slice(0, 5)} ${to10.slice(5)}` : `+${to10}`;
              await mongoDb.collection("crm_conversations").updateOne(
                { phone: to10 },
                {
                  $set: {
                    id: `conv_${to10}`,
                    customerPhone: formattedPhone,
                    lastMessageText: confirmationMessage,
                    lastMessageTime: msgRecord.timestamp,
                    updatedAt: new Date(),
                  },
                  $setOnInsert: {
                    createdAt: new Date(),
                    status: "active",
                    customerName: persistedOrder.customerName || `Patron (${formattedPhone})`,
                  },
                },
                { upsert: true }
              );
            }
          } catch {}
        }
      } catch (waErr: any) {
        console.warn("[WhatsApp Confirmation] Dispatch warning:", waErr.message);
        whatsappNotification = {
          sent: false,
          error: waErr.message || "Failed to dispatch WhatsApp message",
          failedAt: new Date().toISOString(),
        };
        persistedOrder.whatsappConfirmation = whatsappNotification;
      }
    }

    // 6. Save order to Persistent Disk Store
    saveStoredOrder(persistedOrder);

    // 7. Save to PostgreSQL if configured & available
    if (isPostgresAvailable()) {
      try {
        await pgDb
          .insert(crmOrders)
          .values({
            id: orderNum,
            orderNumber: orderNum,
            customerName: persistedOrder.customerName || null,
            customerPhone: persistedOrder.customerPhone,
            customerEmail: persistedOrder.customerEmail || null,
            totalPaise: persistedOrder.totalPaise,
            subtotalPaise: persistedOrder.subtotalPaise || 0,
            shippingPaise: persistedOrder.shippingPaise || 0,
            discountPaise: persistedOrder.discountPaise || 0,
            status: persistedOrder.status || "Processing",
            paymentStatus: persistedOrder.paymentStatus || "pending",
            paymentMethod: persistedOrder.paymentMethod || "whatsapp",
            shippingAddressSnapshot: persistedOrder.shippingAddressSnapshot || null,
            items: persistedOrder.items || [],
            whatsappConfirmation: persistedOrder.whatsappConfirmation || null,
            createdAt: new Date(persistedOrder.createdAt),
            updatedAt: new Date(persistedOrder.updatedAt),
          })
          .onConflictDoUpdate({
            target: crmOrders.orderNumber,
            set: {
              customerName: persistedOrder.customerName || null,
              customerPhone: persistedOrder.customerPhone,
              customerEmail: persistedOrder.customerEmail || null,
              totalPaise: persistedOrder.totalPaise,
              subtotalPaise: persistedOrder.subtotalPaise || 0,
              shippingPaise: persistedOrder.shippingPaise || 0,
              discountPaise: persistedOrder.discountPaise || 0,
              status: persistedOrder.status || "Processing",
              paymentStatus: persistedOrder.paymentStatus || "pending",
              paymentMethod: persistedOrder.paymentMethod || "whatsapp",
              shippingAddressSnapshot: persistedOrder.shippingAddressSnapshot || null,
              items: persistedOrder.items || [],
              whatsappConfirmation: persistedOrder.whatsappConfirmation || null,
              updatedAt: new Date(),
            },
          });
        reportPostgresSuccess();
      } catch (pgErr) {
        reportPostgresFailure(pgErr);
        console.warn("[PostgreSQL] Order persist note:", pgErr);
      }
    }

    // 8. Save to MongoDB Atlas if available
    if (mongoDb) {
      try {
        const { createdAt, _id, ...orderFieldsToSet } = persistedOrder;
        await mongoDb.collection("crm_orders").updateOne(
          { $or: [{ orderNumber: orderNum }, { id: orderNum }] },
          {
            $set: {
              ...orderFieldsToSet,
              updatedAt: new Date(),
            },
            $setOnInsert: {
              createdAt: createdAt ? new Date(createdAt) : new Date(),
            },
          },
          { upsert: true }
        );
      } catch (mongoErr) {
        console.warn("[MongoDB] Order persist note:", mongoErr);
      }
    }

    // 9. Generate internal CRM notification for admin
    try {
      const notifTitle = `New Order: ${orderNum}`;
      const notifMessage = `Order ${orderNum} received from ${customerName} (${customerPhone}) for ₹${(totalPaise / 100).toFixed(2)}.`;
      const notificationRecord = {
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        title: notifTitle,
        message: notifMessage,
        type: "order_created",
        orderNumber: orderNum,
        read: false,
        createdAt: new Date().toISOString(),
      };
      saveStoredNotification(notificationRecord);
      if (mongoDb) {
        await mongoDb.collection("crm_notifications").insertOne(notificationRecord).catch(() => {});
      }
    } catch (notifErr) {
      console.warn("[CRM Orders] Notification note:", notifErr);
    }

    // 10. Upsert Customer Contact
    try {
      const clean10 = cleanPhoneDigits.slice(-10);
      const customerRecord = {
        phone: clean10,
        formattedPhone: customerPhone,
        name: customerName,
        email: customerEmail,
        address: fullDeliveryAddress,
        pincode: extractedPincode,
        lastOrderNumber: orderNum,
        lastOrderAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      saveStoredCustomerMeta(clean10, customerRecord);
      resurrectContact(clean10, customerName);
      if (mongoDb) {
        await mongoDb.collection("crm_customers").updateOne(
          { phone: clean10 },
          {
            $set: {
              ...customerRecord,
              updatedAt: new Date(),
            },
            $inc: { orderCount: 1, totalSpent: Math.round(totalPaise) / 100 },
            $setOnInsert: {
              createdAt: new Date(),
            },
          },
          { upsert: true }
        ).catch(() => {});
      }
    } catch (custErr) {
      console.warn("[Customer Upsert] Note:", custErr);
    }

    invalidateOrdersCache();

    return Response.json(
      {
        success: true,
        order: persistedOrder,
        data: persistedOrder,
        whatsapp: whatsappNotification,
        whatsappNotification: whatsappNotification,
        storage: "persistent_universal",
      },
      { headers: CORS_HEADERS }
    );
  } catch (err: any) {
    console.error("[CRM Orders POST Error]:", err);
    return Response.json(
      { error: "Internal Server Error: Failed to process order", code: "INTERNAL_ERROR", details: err?.message },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
