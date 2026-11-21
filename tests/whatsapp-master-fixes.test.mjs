import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TEST_MODE = "true";
process.env.CRM_INTEGRATION_SECRET = "test_storefront_crm_secret_xyz123";

describe("MASTER FIXES TEST SUITE: Storefront Orders, Inbox Orders & Duplicate Reply Prevention", () => {
  let storefrontService;
  let whatsappOrderService;
  let messageLockService;
  let crmStore;

  before(async () => {
    storefrontService = await import("../backend/lib/storefront-order-service.server.ts");
    whatsappOrderService = await import("../backend/lib/whatsapp-order-service.server.ts");
    messageLockService = await import("../backend/lib/message-lock.server.ts");
    crmStore = await import("../backend/lib/crm-store.server.ts");
  });

  beforeEach(async () => {
    // Reset test memory
    if (globalThis.__dispatchedStorefrontOrderIds) {
      globalThis.__dispatchedStorefrontOrderIds.clear();
    }
    if (globalThis.__createdWhatsAppOrderMsgIds) {
      globalThis.__createdWhatsAppOrderMsgIds.clear();
    }
    if (globalThis.__crmMessageLocksMap) {
      globalThis.__crmMessageLocksMap.clear();
    }
    if (globalThis.__crmOutboundDedupList) {
      globalThis.__crmOutboundDedupList.length = 0;
    }
  });

  // =========================================================================
  // PART 1: STOREFRONT ORDER CONFIRMATION TESTS
  // =========================================================================
  describe("PART 1: Storefront Order WhatsApp Confirmation", () => {
    it("1.1: Generates exact required WhatsApp message format with individual prices and totals", async () => {
      const payload = {
        external_order_id: `SF-TEST-${Date.now()}-101`,
        customer_name: "Rahul Sharma",
        customer_phone: "9816012345",
        delivery_address: "House 12, Mall Road, Shimla, HP - 171001",
        pincode: "171001",
        items: [
          {
            product_id: "prod_honey",
            product_name: "Himalayan Raw Flora Honey",
            quantity: 2,
            unit_price: 550,
            line_total: 1100,
            variant_name: "500g Glass Jar",
          },
          {
            product_id: "prod_almond",
            product_name: "Himalayan Organic Almonds",
            quantity: 1,
            unit_price: 720,
            line_total: 720,
            variant_name: "500g Pack",
          },
        ],
        subtotal: 1820,
        total_amount: 1820,
        payment_method: "prepaid_online",
        payment_status: "paid",
        whatsapp_notification_consent: true,
      };

      const result = await storefrontService.processStorefrontOrder(
        (await storefrontService.validateStorefrontOrder(payload)).normalizedData
      );

      assert.ok(result.order, "Order must be created");
      assert.equal(result.whatsappStatus, "sent");
      assert.ok(result.notification, "Internal CRM notification must be generated");

      // Verify stored message in feed
      const msgs = crmStore.getStoredMessages();
      const confMsg = msgs.find((m) => m.orderNumber === result.order.id);
      assert.ok(confMsg, "Confirmation message must be stored in CRM chat history");

      // Check required elements in text
      const text = confMsg.text;
      assert.ok(text.includes("Namaste Rahul Sharma ji! 🙏"), "Must contain customer greeting");
      assert.ok(text.includes("Thank you for ordering from Prajnaa Market."), "Must contain thank you header");
      assert.ok(text.includes(`Order ID: ${result.order.id}`), "Must contain order ID");
      assert.ok(text.includes("Himalayan Raw Flora Honey"), "Must list honey");
      assert.ok(text.includes("Quantity: 2"), "Must list honey quantity");
      assert.ok(text.includes("Price: ₹550 each"), "Must list unit price");
      assert.ok(text.includes("Total: ₹1,100"), "Must list line total for qty > 1");
      assert.ok(text.includes("Himalayan Organic Almonds"), "Must list almonds");
      assert.ok(text.includes("Quantity: 1"), "Must list almond quantity");
      assert.ok(text.includes("Price: ₹720"), "Must list almond single price");
      assert.ok(text.includes("Total Order Amount: ₹1,820"), "Must list grand total");
      assert.ok(text.includes("Payment Method: Online Payment"), "Must display clean payment method");
      assert.ok(text.includes("Payment Status: Paid"), "Must display accurate payment status");
    });

    it("1.2: Prevents duplicate WhatsApp confirmation messages on duplicate order processing", async () => {
      const payload = {
        external_order_id: `SF-DEDUP-${Date.now()}`,
        customer_name: "Sneha Patel",
        customer_phone: "9876543210",
        delivery_address: "Flat 402, Green Park, Solan 173212",
        pincode: "173212",
        items: [
          {
            product_id: "prod_honey",
            product_name: "Himalayan Raw Flora Honey",
            quantity: 1,
            unit_price: 550,
            line_total: 550,
          },
        ],
        subtotal: 550,
        total_amount: 550,
        payment_method: "COD",
        payment_status: "pending",
        whatsapp_notification_consent: true,
      };

      const normalized = (await storefrontService.validateStorefrontOrder(payload)).normalizedData;

      // First dispatch
      const res1 = await storefrontService.sendStorefrontWhatsAppConfirmation({
        customerName: normalized.customerName,
        customerPhone: normalized.customerPhone,
        crmOrderId: "ORD-2026-TEST-DEDUP",
        externalOrderId: normalized.externalOrderId,
        items: normalized.items,
        totalAmount: normalized.totalAmount,
        paymentMethod: normalized.paymentMethod,
        paymentStatus: normalized.paymentStatus,
      });

      assert.equal(res1.status, "sent");

      // Second dispatch with same externalOrderId / crmOrderId (simulating network retry)
      const res2 = await storefrontService.sendStorefrontWhatsAppConfirmation({
        customerName: normalized.customerName,
        customerPhone: normalized.customerPhone,
        crmOrderId: "ORD-2026-TEST-DEDUP",
        externalOrderId: normalized.externalOrderId,
        items: normalized.items,
        totalAmount: normalized.totalAmount,
        paymentMethod: normalized.paymentMethod,
        paymentStatus: normalized.paymentStatus,
      });

      assert.equal(res2.status, "sent");
      assert.equal(res2.duplicatePrevented, true, "Duplicate confirmation must be prevented");
    });

    it("1.3: Respects customer opt-out of WhatsApp notifications", async () => {
      const payload = {
        external_order_id: `SF-OPTOUT-${Date.now()}`,
        customer_name: "Priya Das",
        customer_phone: "9812345678",
        delivery_address: "House 9, Sector 21, Panchkula 134112",
        pincode: "134112",
        items: [
          {
            product_id: "prod_ghee",
            product_name: "Pure Pahari Badri Cow A2 Ghee",
            quantity: 1,
            unit_price: 1450,
            line_total: 1450,
          },
        ],
        subtotal: 1450,
        total_amount: 1450,
        whatsapp_notification_consent: false, // EXPLICIT OPT-OUT
      };

      const result = await storefrontService.processStorefrontOrder(
        (await storefrontService.validateStorefrontOrder(payload)).normalizedData
      );

      assert.ok(result.order, "Order must still be saved in database");
      assert.equal(result.whatsappStatus, "skipped", "WhatsApp message must be skipped on opt-out");
      assert.equal(result.order.whatsappConfirmation.status, "skipped");
    });
  });

  // =========================================================================
  // PART 2: WHATSAPP INBOX AUTOMATIC ORDER CREATION TESTS
  // =========================================================================
  describe("PART 2: Automatic Order Creation from WhatsApp CRM Inbox", () => {
    const customerPhone = "919418012345";
    const customerName = "Sunil Kumar";

    beforeEach(async () => {
      await whatsappOrderService.saveCustomerOrderDraft(customerPhone, null);
    });

    it("2.1: Identifies products, asks missing address, presents clear summary and creates order upon confirmation", async () => {
      // Step 1: Customer requests 2 honey and 1 almond in Hinglish
      const step1 = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "Mujhe 2 honey aur 1 badam pack bhej dena.",
        customerName,
        messageId: `wamid.master_test_${Date.now()}_s1`,
      });

      assert.equal(step1.isOrderWorkflow, true);
      assert.equal(step1.orderCreated, undefined, "Order must NOT be created before confirmation");
      assert.ok(step1.replyText.includes("delivery address"), "Must prompt for delivery address and PIN");
      assert.ok(step1.replyText.includes("Honey"), "Must extract Honey");
      assert.ok(step1.replyText.includes("Almonds"), "Must extract Almonds");

      // Step 2: Customer provides address
      const step2 = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "House No 54, Sector 7, Chandigarh 160019",
        customerName,
        messageId: `wamid.master_test_${Date.now()}_s2`,
      });

      assert.equal(step2.isOrderWorkflow, true);
      assert.equal(step2.orderCreated, undefined, "Order must NOT be created yet");
      assert.ok(step2.replyText.includes("aapka order:"), "Must present clear order summary");
      assert.ok(step2.replyText.includes("Kya main aapka order confirm kar doon?"), "Must ask for confirmation");

      // Step 3: Customer confirms: "Haan ji, confirm kar do"
      const step3 = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "Haan ji, confirm kar do",
        customerName,
        messageId: `wamid.master_test_${Date.now()}_s3`,
      });

      assert.equal(step3.isOrderWorkflow, true);
      assert.equal(step3.orderCreated, true, "Order MUST be created upon valid customer confirmation");
      assert.ok(step3.order.orderNumber.startsWith("ORD-"), "Must generate ORD-2026-XXXX format");
      assert.equal(step3.order.source, "WhatsApp");
      assert.equal(step3.order.channel, "whatsapp_inbox");
      assert.ok(step3.notification, "Internal CRM notification MUST be generated");
      assert.equal(step3.notification.title, "New WhatsApp Order Received");
      assert.equal(step3.notification.customerName, customerName);

      // Verify order is immediately in Orders store
      const orders = crmStore.getStoredOrders();
      const saved = orders.find((o) => o.orderNumber === step3.order.orderNumber);
      assert.ok(saved, "Order must be retrievable in CRM Orders section");
    });

    it("2.2: Updates pending order when customer modifies quantity before confirmation", async () => {
      // Step 1: Customer requests 1 kg atta
      await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "1 kg atta bhej do",
        customerName,
        messageId: `wamid.mod_${Date.now()}_1`,
      });

      let draft = await whatsappOrderService.getCustomerOrderDraft(customerPhone);
      assert.equal(draft.items[0].quantity, 1);

      // Step 2: Customer changes mind: "Atta 2 kg kar do"
      const step2 = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "Atta 2 kg kar do",
        customerName,
        messageId: `wamid.mod_${Date.now()}_2`,
      });

      draft = await whatsappOrderService.getCustomerOrderDraft(customerPhone);
      assert.equal(draft.items[0].quantity, 2, "Draft quantity must be updated to 2");
      assert.ok(step2.replyText.includes("update kar diya gaya hai"), "Must notify customer of updated order");
    });

    it("2.3: Cancels pending order draft when customer requests cancellation", async () => {
      // Step 1: Start order
      await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "Mujhe 1 jar honey chahiye",
        customerName,
        messageId: `wamid.canc_${Date.now()}_1`,
      });

      assert.ok(await whatsappOrderService.getCustomerOrderDraft(customerPhone));

      // Step 2: Customer cancels: "Nahi chahiye cancel kar do"
      const cancelStep = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone,
        customerText: "Nahi chahiye, order cancel kar do",
        customerName,
        messageId: `wamid.canc_${Date.now()}_2`,
      });

      assert.equal(cancelStep.isOrderWorkflow, true);
      assert.ok(cancelStep.replyText.includes("cancel"), "Must confirm cancellation");
      assert.equal(await whatsappOrderService.getCustomerOrderDraft(customerPhone), null, "Draft must be cleared");
    });

    it("2.4: Responds smoothly when customer asks 'Kya mera order confirmed ha?' or 'Order confirm karein' without confusing past paid orders", async () => {
      const rajatPhone = "917018490629";
      const rajatName = "Rajat Katnoria";

      // Save a confirmed active order for Rajat
      crmStore.saveStoredOrder({
        id: "ORD-2026-TEST-CONF",
        orderNumber: "ORD-2026-TEST-CONF",
        customerName: rajatName,
        customerPhone: rajatPhone,
        items: [{ productName: "Kashmiri Pure Lavender Essential Oil", quantity: 1, price: 850, total: 850 }],
        amount: 850,
        status: "Processing",
        paymentStatus: "paid",
        deliveryAddress: "Dehradun, Uttarakhand - 248001",
        createdAt: new Date().toISOString(),
      });

      // Customer asks: "Kya mera order confirmed ha?"
      const queryStep = await whatsappOrderService.evaluateWhatsAppOrderWorkflow({
        customerPhone: rajatPhone,
        customerText: "Kya mera order confirmed ha?",
        customerName: rajatName,
        messageId: `wamid.status_query_${Date.now()}`,
      });

      assert.equal(queryStep.isOrderWorkflow, true);
      assert.equal(queryStep.orderCreated, false);
      assert.ok(queryStep.replyText.includes("ORD-2026-TEST-CONF"), "Must confirm active order ID");
      assert.ok(queryStep.replyText.includes("Lavender"), "Must reference product");
      assert.ok(queryStep.replyText.includes("Paid"), "Must reflect paid payment status");
    });
  });

  // =========================================================================
  // PART 3: DUPLICATE REPLY PREVENTION TESTS
  // =========================================================================
  describe("PART 3: One-Message-One-Reply Protection", () => {
    it("3.1: Exactly ONE worker can claim an incoming message ID", async () => {
      const msgId = `wamid.test_claim_${Date.now()}`;

      // Worker 1 claims
      const claim1 = await messageLockService.claimMessageForProcessing(msgId, {
        fromPhone: "9816012345",
        text: "Hello",
      });
      assert.equal(claim1.claimed, true, "Worker 1 must successfully claim the message");

      // Worker 2 (concurrent request with same msgId) attempts to claim
      const claim2 = await messageLockService.claimMessageForProcessing(msgId, {
        fromPhone: "9816012345",
        text: "Hello",
      });
      assert.equal(claim2.claimed, false, "Worker 2 must be rejected (cannot double-process)");

      // Worker 1 completes and marks reply sent
      await messageLockService.markMessageReplySent(msgId, {
        replyMessageId: `wamid.reply_${Date.now()}`,
        replyText: "Namaste! How can I help you?",
      });

      // Worker 3 (delayed retry) attempts to claim
      const claim3 = await messageLockService.claimMessageForProcessing(msgId);
      assert.equal(claim3.claimed, false, "Worker 3 must be rejected because reply already SENT");
      assert.equal(messageLockService.isMessageAlreadyReplied(msgId), true);
    });

    it("3.2: Failed dispatch allows safe retry without creating duplicate orders", async () => {
      const msgId = `wamid.test_fail_retry_${Date.now()}`;

      // Claim
      const claim = await messageLockService.claimMessageForProcessing(msgId);
      assert.equal(claim.claimed, true);

      // Simulation: dispatch failed due to temporary network error
      await messageLockService.markMessageReplyFailed(msgId, "Network timeout to Meta Cloud API");
      assert.equal(messageLockService.isMessageAlreadyReplied(msgId), false, "Failed reply must not be marked as replied");
    });

    it("3.3: Debounces duplicate manual agent replies to the same customer within 5 seconds", () => {
      const toPhone = "919816099999";
      const text = "Namaste! Aapka parcel dispatch ho chuka hai.";

      assert.equal(messageLockService.isOutboundDuplicate(toPhone, text), false, "First message must not be a duplicate");

      messageLockService.recordOutboundDispatch(toPhone, text, `msg_${Date.now()}`);

      // Rapid double click within 1 second
      assert.equal(messageLockService.isOutboundDuplicate(toPhone, text, 5000), true, "Rapid duplicate must be detected and blocked");

      // Genuinely different message is allowed
      assert.equal(messageLockService.isOutboundDuplicate(toPhone, "Tracking ID ED839102914IN", 5000), false, "Different message must be permitted");
    });
  });
});
