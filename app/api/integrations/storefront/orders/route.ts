import {
  verifyIntegrationSecret,
  validateStorefrontOrder,
  findExistingStorefrontOrder,
  processStorefrontOrder,
  type StorefrontOrderPayload,
} from "../../../../../backend/lib/storefront-order-service.server.ts";

export const dynamic = "force-dynamic";

// Standard CORS headers for Storefront <-> CRM integration
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "https://market.prajnaa.in",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-crm-integration-secret, Authorization",
  "Access-Control-Max-Age": "86400",
};

/**
 * Handle CORS preflight OPTIONS requests
 */
export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

/**
 * POST /api/integrations/storefront/orders
 * Ingests a new order from Prajnaa Market Storefront (https://market.prajnaa.in)
 * into Prajnaa WhatsApp CRM (https://crm.prajnaa.in).
 */
export async function POST(req: any) {
  try {
    // 1. Verify Authentication Secret
    const headerSecret =
      (typeof req.headers.get === "function" ? req.headers.get("x-crm-integration-secret") : req.headers["x-crm-integration-secret"]) ||
      (typeof req.headers.get === "function" ? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") : req.headers["authorization"]?.replace(/^Bearer\s+/i, "")) ||
      null;

    if (!verifyIntegrationSecret(headerSecret)) {
      return Response.json(
        {
          success: false,
          error: "UNAUTHORIZED",
          message:
            "Invalid or missing integration secret. Provide the secret in header 'x-crm-integration-secret' or 'Authorization: Bearer <secret>'.",
        },
        {
          status: 401,
          headers: CORS_HEADERS,
        }
      );
    }

    // 2. Parse JSON body safely
    let body: any;
    try {
      body = typeof req.json === "function" ? await req.json() : req.body;
    } catch (parseErr: any) {
      return Response.json(
        {
          success: false,
          error: "INVALID_JSON",
          message: "Request body must be valid JSON.",
        },
        {
          status: 400,
          headers: CORS_HEADERS,
        }
      );
    }

    if (!body || typeof body !== "object") {
      return Response.json(
        {
          success: false,
          error: "INVALID_PAYLOAD",
          message: "Request body must be an object containing order details.",
        },
        {
          status: 400,
          headers: CORS_HEADERS,
        }
      );
    }

    // 3. Validate Payload & Catalog items (async)
    const validation = await validateStorefrontOrder(body as StorefrontOrderPayload);
    if (!validation.valid || !validation.normalizedData) {
      return Response.json(
        {
          success: false,
          error: validation.errorCode || "VALIDATION_FAILED",
          message: validation.errorMessage || "Storefront order validation failed.",
        },
        {
          status: validation.statusCode || 400,
          headers: CORS_HEADERS,
        }
      );
    }

    const orderData = validation.normalizedData;

    // 4. Idempotency Check: Check if external_order_id was already processed
    const existingOrder = await findExistingStorefrontOrder(orderData.externalOrderId);
    if (existingOrder) {
      return Response.json(
        {
          success: false,
          error: "DUPLICATE_ORDER",
          message: `Order with external_order_id '${orderData.externalOrderId}' has already been processed by CRM.`,
          existing_crm_order_id: existingOrder.id,
          external_order_id: orderData.externalOrderId,
          status: existingOrder.status,
          created_at: existingOrder.createdAt,
        },
        {
          status: 409,
          headers: CORS_HEADERS,
        }
      );
    }

    // 5. Ingest Order into CRM
    const result = await processStorefrontOrder(orderData);

    return Response.json(
      {
        success: true,
        message: "Order successfully received and processed by Prajnaa CRM.",
        data: {
          crm_order_id: result.order.id,
          external_order_id: result.order.externalOrderId,
          customer_id: result.customerId,
          customer_name: result.order.customerName,
          customer_phone: result.order.customerPhone,
          total_amount: result.order.totalAmount,
          currency: result.order.currency,
          order_status: result.order.status,
          payment_status: result.order.paymentStatus,
          payment_method: result.order.paymentMethod,
          items_count: result.order.items.length,
          notification_created: true,
          notification_id: result.notification.id,
          whatsapp_notification_status: result.whatsappStatus,
          created_at: result.order.createdAt,
        },
      },
      {
        status: 201,
        headers: CORS_HEADERS,
      }
    );
  } catch (err: any) {
    console.error("[Storefront Order API] Unhandled error:", err);
    return Response.json(
      {
        success: false,
        error: "INTERNAL_SERVER_ERROR",
        message: "An unexpected error occurred while processing the storefront order.",
        details: err?.message || String(err),
      },
      {
        status: 500,
        headers: CORS_HEADERS,
      }
    );
  }
}
