import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

process.env.TEST_MODE = "true";
process.env.CRM_INTEGRATION_SECRET = "test_storefront_crm_secret_xyz123";

describe("PRAJNAA STOREFRONT-TO-CRM ORDER INTEGRATION TEST SUITE", () => {
  let storefrontService;
  let apiRoute;
  const validSecret = "test_storefront_crm_secret_xyz123";

  before(async () => {
    storefrontService = await import("../backend/lib/storefront-order-service.server.ts");
    apiRoute = await import("../app/api/integrations/storefront/orders/route.ts");
  });

  // Helper to create mock NextRequest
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

  // Helper to create a valid base payload with authentic CRM catalog products
  function createValidPayload(overrides = {}) {
    const timestamp = Date.now();
    return {
      external_order_id: `MKT-TEST-${timestamp}-${Math.floor(Math.random() * 10000)}`,
      customer_name: "Aman Verma",
      customer_phone: "9816012345",
      customer_email: "aman.verma@example.com",
      delivery_address: {
        line1: "House No. 42, Green Glen Layout",
        line2: "Near Bellandur Lake",
        city: "Bengaluru",
        state: "Karnataka",
        pin_code: "560103",
        country: "India",
      },
      items: [
        {
          product_id: "prod_honey",
          product_name: "Himalayan Raw Flora Honey",
          sku: "PM-HNY-500",
          quantity: 2,
          unit_price: 550,
          line_total: 1100,
          variant_name: "500g Glass Jar",
        },
        {
          product_id: "prod_almond",
          product_name: "Himalayan Organic Almonds (Badam)",
          sku: "PM-ALM-500",
          quantity: 1,
          unit_price: 720,
          line_total: 720,
          variant_name: "500g Pack",
        },
      ],
      subtotal: 1820,
      discount_amount: 100,
      delivery_charge: 0,
      tax_amount: 0,
      total_amount: 1720,
      currency: "INR",
      payment_method: "prepaid_razorpay",
      payment_status: "paid",
      payment_gateway: "razorpay",
      payment_transaction_id: `pay_tx_${timestamp}`,
      notes: "Please deliver between 2 PM and 5 PM",
      whatsapp_notification_consent: true,
      ...overrides,
    };
  }

  // TEST 1: Authentication failure with missing secret
  it("Scenario 1: Rejects request with 401 when integration secret is missing", async () => {
    const req = createMockRequest({
      headers: { "Content-Type": "application/json" },
      body: createValidPayload(),
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 401);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.equal(data.error, "UNAUTHORIZED");
  });

  // TEST 2: Authentication failure with wrong secret
  it("Scenario 2: Rejects request with 401 when integration secret is incorrect", async () => {
    const req = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        "x-crm-integration-secret": "wrong_secret_12345",
      },
      body: createValidPayload(),
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 401);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.equal(data.error, "UNAUTHORIZED");
  });

  // TEST 3: Authentication success via x-crm-integration-secret header
  it("Scenario 3: Accepts authentication via x-crm-integration-secret header", async () => {
    assert.equal(storefrontService.verifyIntegrationSecret(validSecret), true);
  });

  // TEST 4: Authentication success via Authorization: Bearer <secret>
  it("Scenario 4: Accepts authentication via Authorization: Bearer header", async () => {
    const req = createMockRequest({
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${validSecret}`,
      },
      body: createValidPayload(),
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 201);
    const data = await response.json();
    assert.equal(data.success, true);
    assert.ok(data.data.crm_order_id.startsWith("ORD-"));
  });

  // TEST 5: Validation error: Missing required fields
  it("Scenario 5: Returns 400 when required fields are missing", async () => {
    const invalidPayload = {
      // missing external_order_id
      customer_name: "Test User",
      customer_phone: "9816012345",
      items: [],
    };

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: invalidPayload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.ok(data.message.includes("external_order_id") || data.error.includes("ORDER_ID"));
  });

  // TEST 6: Validation error: Invalid Indian phone number
  it("Scenario 6: Returns 400 when customer phone number is invalid", async () => {
    const payload = createValidPayload({
      customer_phone: "12345", // too short, invalid prefix
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.ok(data.message.toLowerCase().includes("phone"));
  });

  // TEST 7: Validation error: Unrecognized product ID
  it("Scenario 7: Returns 422 when item has unrecognized product_id", async () => {
    const payload = createValidPayload({
      items: [
        {
          product_id: "prod_unknown_fake_9999",
          product_name: "Unknown Exotic Berry",
          quantity: 1,
          unit_price: 500,
          line_total: 500,
        },
      ],
      subtotal: 500,
      total_amount: 500,
      discount_amount: 0,
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 422);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.equal(data.error, "PRODUCT_NOT_FOUND");
  });

  // TEST 8: Validation error: Non-positive quantity
  it("Scenario 8: Returns 422 when item quantity is zero or negative", async () => {
    const payload = createValidPayload({
      items: [
        {
          product_id: "prod_honey",
          product_name: "Himalayan Raw Flora Honey",
          quantity: 0,
          unit_price: 550,
          line_total: 0,
        },
      ],
      subtotal: 0,
      total_amount: 0,
      discount_amount: 0,
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 422);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.equal(data.error, "INVALID_QUANTITY");
  });

  // TEST 9: Validation error: Total amount arithmetic mismatch
  it("Scenario 9: Returns 422 when calculated total does not match total_amount", async () => {
    const payload = createValidPayload({
      subtotal: 1820,
      discount_amount: 100,
      total_amount: 9999, // Intentional mismatch (1820 - 100 = 1720 != 9999)
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 422);
    const data = await response.json();
    assert.equal(data.success, false);
    assert.equal(data.error, "TOTAL_AMOUNT_MISMATCH");
  });

  // TEST 10: Successful order creation for new customer
  it("Scenario 10: Successfully processes order for a new customer and generates CRM notification", async () => {
    const newPhone = "9876543210";
    const payload = createValidPayload({
      customer_name: "Sunita Devi",
      customer_phone: newPhone,
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 201);
    const result = await response.json();

    assert.equal(result.success, true);
    assert.ok(result.data.crm_order_id.startsWith("ORD-"));
    assert.equal(result.data.external_order_id, payload.external_order_id);
    assert.equal(result.data.customer_phone, "+91 98765 43210");
    assert.equal(result.data.total_amount, 1720);
    assert.equal(result.data.notification_created, true);

    // Verify stored order in CRM store
    const { getStoredOrders, getStoredNotifications } = await import(
      "../backend/lib/crm-store.server.ts"
    );
    const allOrders = getStoredOrders();
    const createdOrder = allOrders.find((o) => o.id === result.data.crm_order_id);
    assert.ok(createdOrder, "Order must be present in CRM stored orders");
    assert.equal(createdOrder.channel, "storefront");
    assert.equal(createdOrder.source, "Prajnaa Market Storefront");

    // Verify notification was stored
    const allNotifications = getStoredNotifications();
    const notif = allNotifications.find((n) => n.orderId === result.data.crm_order_id);
    assert.ok(notif, "Notification must be present in CRM stored notifications");
    assert.equal(notif.customerName, "Sunita Devi");
  });

  // TEST 11: Idempotency check: Duplicate external_order_id returns 409 Conflict
  it("Scenario 11: Rejects duplicate external_order_id with 409 Conflict", async () => {
    const duplicatePayload = createValidPayload({
      external_order_id: `DUP-EXT-${Date.now()}`,
    });

    // First attempt -> 201 Created
    const req1 = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: duplicatePayload,
    });
    const res1 = await apiRoute.POST(req1);
    assert.equal(res1.status, 201);
    const data1 = await res1.json();
    const firstCrmOrderId = data1.data.crm_order_id;

    // Second attempt with identical external_order_id -> 409 Conflict
    const req2 = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: duplicatePayload,
    });
    const res2 = await apiRoute.POST(req2);
    assert.equal(res2.status, 409);
    const data2 = await res2.json();
    assert.equal(data2.success, false);
    assert.equal(data2.error, "DUPLICATE_ORDER");
    assert.equal(data2.existing_crm_order_id, firstCrmOrderId);
  });

  // TEST 12: Cash on Delivery (COD) order handling
  it("Scenario 12: Correctly processes COD order with pending payment status", async () => {
    const codPayload = createValidPayload({
      payment_method: "cash_on_delivery",
      payment_status: "pending",
      payment_gateway: "cod",
      payment_transaction_id: undefined,
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: codPayload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 201);
    const result = await response.json();

    assert.equal(result.data.payment_method, "CASH_ON_DELIVERY");
    assert.equal(result.data.payment_status, "pending");
  });

  // TEST 13: WhatsApp notification consent opt-out (skipped status)
  it("Scenario 13: Skips WhatsApp message when customer opts out of WhatsApp consent", async () => {
    const optOutPayload = createValidPayload({
      whatsapp_notification_consent: false,
    });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: optOutPayload,
    });

    const response = await apiRoute.POST(req);
    assert.equal(response.status, 201);
    const result = await response.json();

    assert.equal(result.data.whatsapp_notification_status, "skipped");
  });

  // TEST 14: OPTIONS CORS preflight check
  it("Scenario 14: Handles OPTIONS request with 204 No Content and CORS headers", async () => {
    const response = await apiRoute.OPTIONS();
    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      "https://market.prajnaa.in"
    );
    assert.ok(
      response.headers.get("access-control-allow-methods").includes("POST")
    );
  });

  // TEST 15: Fallback / Existing Live Route (/api/crm/orders) accepts snake_case storefront payload
  it("Scenario 15: Live route (/api/crm/orders) accepts snake_case storefront payload and creates order & notification", async () => {
    const crmOrdersRoute = await import("../app/api/crm/orders/route.ts");
    const testId = `LIVE-SF-${Date.now()}`;
    const payload = createValidPayload({ external_order_id: testId });

    const req = createMockRequest({
      headers: { "x-crm-integration-secret": validSecret },
      body: payload,
    });

    const response = await crmOrdersRoute.POST(req);
    assert.equal(response.status, 200);
    const result = await response.json();

    assert.equal(result.success, true);
    assert.ok(result.order);
    assert.equal(result.order.orderNumber, testId);
    assert.ok(result.order.totalPaise > 0);
  });

  // TEST 16: Fallback / Existing Live Route (/api/crm/orders) accepts camelCase payload
  it("Scenario 16: Live route (/api/crm/orders) accepts camelCase payload with orderNumber and totalPaise", async () => {
    const crmOrdersRoute = await import("../app/api/crm/orders/route.ts");
    const testNum = `LIVE-CC-${Date.now()}`;
    const payload = {
      orderNumber: testNum,
      customerName: "Rohan Sharma",
      customerPhone: "9876543210",
      customerEmail: "rohan@example.com",
      deliveryAddress: "Flat 101, Sunshine Heights, Mumbai 400001",
      pincode: "400001",
      totalPaise: 172000,
      paymentMethod: "UPI",
      paymentStatus: "paid",
      items: [
        {
          productId: "prod_honey",
          name: "Organic Wild Himalayan Forest Honey",
          sku: "PM-HNY-500",
          quantity: 2,
          price: 860,
          unitPricePaise: 86000,
          total: 1720,
          totalPaise: 172000,
          weight: "500g Glass Jar",
        },
      ],
    };

    const req = createMockRequest({
      headers: { "x-crm-api-key": validSecret },
      body: payload,
    });

    const response = await crmOrdersRoute.POST(req);
    assert.equal(response.status, 200);
    const result = await response.json();

    assert.equal(result.success, true);
    assert.equal(result.order.orderNumber, testNum);
    assert.equal(result.order.totalPaise, 172000);
  });
});
