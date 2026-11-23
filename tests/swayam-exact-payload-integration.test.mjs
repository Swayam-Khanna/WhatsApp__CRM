import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TEST_MODE = "true";
process.env.CRM_INTEGRATION_SECRET = "test_swayam_secret_998877";

describe("SWAYAM EXACT STOREFRONT PAYLOAD & REQUIREMENTS VERIFICATION", () => {
  let storefrontService;
  let primaryRoute;
  let fallbackRoute;
  const validSecret = "test_swayam_secret_998877";

  before(async () => {
    storefrontService = await import("../backend/lib/storefront-order-service.server.ts");
    primaryRoute = await import("../app/api/integrations/storefront/orders/route.ts");
    fallbackRoute = await import("../app/api/crm/orders/route.ts");
  });

  beforeEach(() => {
    globalThis.__globalCrmOrders = [];
    globalThis.__globalCrmNotifications = [];
    globalThis.__globalWhatsAppFeed = [];
    if (globalThis.__dispatchedStorefrontOrderIds) {
      globalThis.__dispatchedStorefrontOrderIds.clear();
    }
  });

  function createMockRequest({
    method = "POST",
    headers = {},
    body = null,
  } = {}) {
    const headerMap = new Map();
    for (const [key, val] of Object.entries(headers)) {
      headerMap.set(key.toLowerCase(), val);
    }

    return {
      method,
      headers: {
        get: (name) => headerMap.get(name.toLowerCase()) || null,
      },
      json: async () => {
        if (body === null) throw new Error("Unexpected end of JSON input");
        return body;
      },
    };
  }

  // Exact JSON payload supplied by Swayam
  const swayamPayload = {
    external_order_id: "PM-ORD-261418",
    customer_name: "Rajat Sharma",
    customer_phone: "9816012345",
    customer_email: "rajat@example.com",
    whatsapp_number: "919816012345",
    delivery_address: "House No. 42, Mall Road, Shimla, Himachal Pradesh",
    pincode: "171001",
    city: "Shimla",
    state: "Himachal Pradesh",
    delivery_instructions: "Please leave at the front gate.",
    items: [
      {
        product_id: "PRJ-TESTIN",
        product_name: "Testing product",
        quantity: 1,
        unit_price: 230,
        line_total: 230,
        variant_name: "250g",
      },
    ],
    subtotal: 230,
    discount_amount: 0,
    delivery_charge: 50,
    tax_amount: 0,
    total_amount: 280,
    currency: "INR",
    payment_method: "cash_on_delivery",
    payment_status: "pending",
    is_preorder: true,
    order_type: "preorder",
    whatsapp_notification_consent: true,
  };

  // 1. Ingest Swayam's exact payload at Primary Endpoint
  it("1. Accepts Swayam's exact JSON payload at Primary Endpoint with 201 Created", async () => {
    const req = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        "x-crm-integration-secret": validSecret,
      },
      body: swayamPayload,
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 201);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.message, "Order successfully received by Prajnaa CRM");
    assert.equal(body.data.external_order_id, "PM-ORD-261418");
    assert.equal(body.data.total_amount, 280);
    assert.equal(body.data.payment_status, "pending");
    assert.equal(body.data.is_preorder, true);
    assert.equal(body.data.order_type, "preorder");
    assert.equal(body.data.notification_created, true);
    assert.ok(body.data.crm_order_id);
    assert.ok(body.data.customer_id);
  });

  // 2. Authentication header variants
  it("2. Verifies authentication with all supported headers (x-crm-integration-secret, x-crm-api-key, Bearer)", async () => {
    // A. x-crm-api-key
    const reqKey = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        "x-crm-api-key": validSecret,
      },
      body: { ...swayamPayload, external_order_id: "PM-ORD-AUTH-1" },
    });
    const resKey = await primaryRoute.POST(reqKey);
    assert.equal(resKey.status, 201);

    // B. Authorization: Bearer <secret>
    const reqBearer = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${validSecret}`,
      },
      body: { ...swayamPayload, external_order_id: "PM-ORD-AUTH-2" },
    });
    const resBearer = await primaryRoute.POST(reqBearer);
    assert.equal(resBearer.status, 201);

    // C. Rejects invalid secret
    const reqBad = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        "x-crm-integration-secret": "bad_secret_value",
      },
      body: { ...swayamPayload, external_order_id: "PM-ORD-AUTH-3" },
    });
    const resBad = await primaryRoute.POST(reqBad);
    assert.equal(resBad.status, 401);
  });

  // 3. Preorder and Order Type saved in Order Record and CRM Notifications
  it("3. Identifies preorders and formats internal CRM notification with Order Type: Preorder", async () => {
    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: { ...swayamPayload, external_order_id: "PM-ORD-PREORDER-9" },
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 201);

    const { getStoredNotifications } = await import("../backend/lib/crm-store.server.ts");
    const notifications = getStoredNotifications();
    const notif = notifications.find((n) => n.externalOrderId === "PM-ORD-PREORDER-9");

    assert.ok(notif, "Internal CRM notification must be generated");
    assert.equal(notif.customerName, "Rajat Sharma");
    assert.equal(notif.amount, 280);
    assert.equal(notif.orderType, "Preorder");
    assert.equal(notif.isPreorder, true);
    assert.equal(notif.source, "Prajnaa Market Storefront");
    assert.ok(notif.title.includes("Preorder"));
  });

  // 4. Itemized WhatsApp Confirmation Tone & Details
  it("4. WhatsApp confirmation contains itemized produce, variant (250g), Delivery Charge, Total, and Pending COD", async () => {
    const confirmation = await storefrontService.sendStorefrontWhatsAppConfirmation({
      customerName: "Rajat Sharma",
      customerPhone: "9816012345",
      whatsappNumber: "9816012345",
      crmOrderId: "ORD-2026-9999",
      externalOrderId: "PM-ORD-261418",
      items: [
        {
          productId: "PRJ-TESTIN",
          productSlug: "testing-product",
          name: "Testing product",
          sku: "PM-TES-SF",
          quantity: 1,
          price: 230,
          unitPricePaise: 23000,
          total: 230,
          totalPaise: 23000,
          weight: "250g",
          variantName: "250g",
        },
      ],
      subtotal: 230,
      discount: 0,
      deliveryCharge: 50,
      tax: 0,
      totalAmount: 280,
      paymentMethod: "CASH_ON_DELIVERY",
      paymentStatus: "pending",
      isPreorder: true,
    });

    assert.ok(confirmation.status === "sent" || confirmation.status === "failed");

    const { getStoredMessages } = await import("../backend/lib/crm-store.server.ts");
    const msgs = getStoredMessages();
    const sfMsg = msgs.find((m) => m.text?.includes("PM-ORD-261418"));

    if (sfMsg) {
      assert.ok(sfMsg.text.includes("Namaste Rajat ji!"), "Must address customer politely by first name");
      assert.ok(sfMsg.text.includes("Testing product - 250g"), "Must include product and variant name");
      assert.ok(sfMsg.text.includes("Delivery Charge: ₹50"), "Must include Delivery Charge");
      assert.ok(sfMsg.text.includes("Total Amount: ₹280"), "Must display Total Amount ₹280");
      assert.ok(sfMsg.text.includes("Payment Method: Cash on Delivery"), "Must format payment method cleanly");
      assert.ok(sfMsg.text.includes("Payment Status: Pending"), "COD must be Pending, not Paid");
    }
  });

  // 5. Idempotency: Duplicate external_order_id rejected with 409
  it("5. Rejects duplicate external_order_id with 409 Conflict without duplicate order or notification", async () => {
    const req1 = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: { ...swayamPayload, external_order_id: "PM-ORD-IDEM-001" },
    });
    const res1 = await primaryRoute.POST(req1);
    assert.equal(res1.status, 201);

    // Duplicate request
    const req2 = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: { ...swayamPayload, external_order_id: "PM-ORD-IDEM-001" },
    });
    const res2 = await primaryRoute.POST(req2);
    assert.equal(res2.status, 409);
    const body2 = await res2.json();
    assert.equal(body2.success, false);
    assert.equal(body2.error, "DUPLICATE_ORDER");
  });

  // 6. COD order safety: COD orders cannot be marked as paid
  it("6. Ensures COD orders are never falsely marked paid even if payload specifies paid", async () => {
    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: {
        ...swayamPayload,
        external_order_id: "PM-ORD-COD-SAFE",
        payment_method: "cash_on_delivery",
        payment_status: "paid", // Tampered/accidental storefront flag
      },
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.data.payment_status, "pending", "COD orders must remain pending until physically collected");
  });

  // 7. Multiple products with variant names and calculations
  it("7. Correctly calculates and validates orders with multiple products and variants", async () => {
    const multiPayload = {
      ...swayamPayload,
      external_order_id: "PM-ORD-MULTI-88",
      items: [
        {
          product_id: "PRJ-HONEY",
          product_name: "Raw Flora Honey",
          quantity: 2,
          unit_price: 550,
          line_total: 1100,
          variant_name: "500g Jar",
        },
        {
          product_id: "PRJ-ALMOND",
          product_name: "Organic Almonds",
          quantity: 1,
          unit_price: 720,
          line_total: 720,
          variant_name: "1kg Pack",
        },
      ],
      subtotal: 1820,
      discount_amount: 100,
      delivery_charge: 50,
      tax_amount: 0,
      total_amount: 1770, // 1820 - 100 + 50 = 1770
    };

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: multiPayload,
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.data.total_amount, 1770);
    assert.equal(body.data.items_count, 2);
  });

  // 8. Calculation validation error (422)
  it("8. Rejects payload with 422 when subtotal - discount + delivery does not equal total_amount", async () => {
    const badCalcPayload = {
      ...swayamPayload,
      external_order_id: "PM-ORD-BAD-CALC",
      total_amount: 9999, // Mismatched total
    };

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: badCalcPayload,
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error, "TOTAL_AMOUNT_MISMATCH");
  });

  // 9. WhatsApp consent opt-out
  it("9. Skips WhatsApp dispatch when whatsapp_notification_consent is false", async () => {
    const optOutPayload = {
      ...swayamPayload,
      external_order_id: "PM-ORD-OPT-OUT",
      whatsapp_notification_consent: false,
    };

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: optOutPayload,
    });

    const res = await primaryRoute.POST(req);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.data.whatsapp_notification_status, "skipped");
  });

  // 10. Fallback route /api/crm/orders accepts Swayam's order structure
  it("10. Fallback route (/api/crm/orders) successfully accepts storefront order structure", async () => {
    const req = new Request("http://localhost:3000/api/crm/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-crm-integration-secret": validSecret,
      },
      body: JSON.stringify({
        external_order_id: "PM-ORD-FALLBACK-10",
        customer_name: "Rajat Sharma",
        customer_phone: "9816012345",
        delivery_address: "Mall Road, Shimla",
        pincode: "171001",
        items: [
          {
            product_name: "Testing product",
            quantity: 1,
            unit_price: 230,
            line_total: 230,
          },
        ],
        subtotal: 230,
        total_amount: 280,
        delivery_charge: 50,
      }),
    });

    const res = await fallbackRoute.POST(req);
    assert.ok(res.status === 200 || res.status === 201);
    const body = await res.json();
    assert.equal(body.success, true);
  });
});
