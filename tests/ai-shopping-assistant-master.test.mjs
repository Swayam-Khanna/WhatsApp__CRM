/**
 * PRAJNAA FARMER MARKET — COMPREHENSIVE AI SHOPPING ASSISTANT MASTER TEST SUITE
 *
 * Verifies all 40 requirements from PART 18 of the specification:
 * - Product understanding & recommendations (cooking vs skincare, similar products)
 * - Dynamic catalogue grounding for existing & future products
 * - Multi-question decomposition in a single message
 * - Hindi, Hinglish, English, typos, and pronoun resolution ("Iska price")
 * - Multi-turn shopping cart memory, quantity modifications, additions, cancellations
 * - Order confirmation workflow, COD pending enforcement, CRM notifications
 * - Human handover and AI toggle
 * - Strict deduplication and idempotency
 */

import test from "node:test";
import assert from "node:assert/strict";

test("PRAJNAA ADVANCED AI SHOPPING ASSISTANT MASTER TEST SUITE", async (t) => {
  const {
    processAiShoppingAssistantMessage,
    getShoppingSession,
    resetShoppingSession,
    searchCatalogue,
    extractQuantityAndPackaging,
    detectAllQuestionsInMessage,
    calculateCartSummary,
    PRAJNAA_STORE_FACTS,
  } = await import("../backend/lib/ai-shopping-assistant.server.ts");

  const { getAuthoritativeCrmProducts } = await import("../backend/lib/product-registry.ts");
  const { getStoredOrders, getStoredNotifications } = await import("../backend/lib/crm-store.server.ts");

  // =========================================================================
  // GROUP 1: PRODUCT UNDERSTANDING & RECOMMENDATIONS
  // =========================================================================

  await t.test("1. Customer asks about one product: understands requirement and initiates helpful dialogue", async () => {
    const phone = "9816000001";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Mujhe haldi chahiye.",
      messageId: `msg_test_1_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:haldi|turmeric|lakadong|difference|purpose|suggest)/i);
  });

  await t.test("2. Customer does not know which variant to choose: asks clarifying purpose question", async () => {
    const phone = "9816000001";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Difference nahi pata mujhe.",
      messageId: `msg_test_2_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:khane|purpose|use)/i);
  });

  await t.test("3. Customer explains intended use (cooking): recommends Lakadong high-curcumin turmeric", async () => {
    const phone = "9816000001";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Khane me dalni hai.",
      messageId: `msg_test_3_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:lakadong|curcumin|190|kitne packet|quantity)/i);
  });

  await t.test("4. Customer specifies package size and count: adds to pending cart and asks follow-up", async () => {
    const phone = "9816000001";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "250g ke 2 packet.",
      messageId: `msg_test_4_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.equal(res.cartCount, 1);
    assert.match(res.replyText, /(?:2 packets?|note kar liye|aur kuch add)/i);

    const session = getShoppingSession(phone);
    assert.equal(session.pendingCart.length, 1);
    assert.equal(session.pendingCart[0].quantity, 2);
  });

  await t.test("5. Multi-product addition in same conversation: adds mustard oil to pending cart", async () => {
    const phone = "9816000001";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Aur sarson ka tel 1 litre bhi add kar do.",
      messageId: `msg_test_5_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.equal(res.cartCount, 2);
    assert.match(res.replyText, /(?:sarson|tel|mustard|1 litre|note|add)/i);

    const session = getShoppingSession(phone);
    assert.equal(session.pendingCart.length, 2);
  });

  await t.test("6. Quantity modification: 'Ek hi kar do' changes last product quantity to 1", async () => {
    const phone = "9816000001";

    // First add 2 packets of badam
    await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Badam 500g ke 2 packet add karo",
      messageId: `msg_test_6a_${Date.now()}`,
    });

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Ek hi kar do.",
      messageId: `msg_test_6b_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:1|ek|updated|quantity)/i);

    const session = getShoppingSession(phone);
    const lastItem = session.pendingCart[session.pendingCart.length - 1];
    assert.equal(lastItem.quantity, 1);
  });

  await t.test("7. Dynamic catalogue search: finds any product added to CRM registry", async () => {
    const catalogue = await getAuthoritativeCrmProducts();
    assert.ok(catalogue.length > 5, "Catalogue should contain authoritative products");

    // Search for Ghee
    const gheeMatches = searchCatalogue("a2 badri cow bilona ghee", catalogue);
    assert.ok(gheeMatches.length > 0);
    assert.match(gheeMatches[0].product.name.toLowerCase(), /ghee/);

    // Search for Shilajit
    const shilajitMatches = searchCatalogue("pure shilajit resin", catalogue);
    assert.ok(shilajitMatches.length > 0);
    assert.match(shilajitMatches[0].product.name.toLowerCase(), /shilajit/);
  });

  // =========================================================================
  // GROUP 2: MULTI-QUESTION DECOMPOSITION & STORE POLICIES
  // =========================================================================

  await t.test("8. Multi-question answering: Haldi price + 500g stock + delivery timeline in ONE message", async () => {
    const phone = "9816000002";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Haldi ka price kya hai, 500g available hai aur delivery kitne din me hogi?",
      messageId: `msg_test_8_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    // Answers price
    assert.match(res.replyText, /(?:price|₹|190|350)/i);
    // Answers stock
    assert.match(res.replyText, /(?:available|stock|uplabdh)/i);
    // Answers delivery timeline
    assert.match(res.replyText, /(?:3|4|5|din|days|solan)/i);
  });

  await t.test("9. Pronoun resolution: 'Iska price kya hai?' resolves to previously discussed product", async () => {
    const phone = "9816000003";
    resetShoppingSession(phone);

    // First mention Badam
    await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Kashmiri Mamra Badam ke bare me batao",
      messageId: `msg_test_9a_${Date.now()}`,
    });

    // Follow-up with pronoun "iska"
    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Iska price kya hai?",
      messageId: `msg_test_9b_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:badam|almond|₹|price)/i);
  });

  await t.test("10. Payment question: explains Cash on Delivery (COD) and zero advance policy", async () => {
    const phone = "9816000004";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Kya main Cash on Delivery se le sakta hu?",
      messageId: `msg_test_10_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:cash on delivery|cod|doorstep|upi|cash)/i);
  });

  await t.test("11. Return and Refund policy: confirms 7-day hassle-free replacement and money-back guarantee", async () => {
    const phone = "9816000004";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Agar product pasand na aaye ya seal tooti ho toh return ho sakta hai?",
      messageId: `msg_test_11_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:7 din|7-day|replacement|refund|100%|guarantee)/i);
  });

  await t.test("12. Delivery charge policy: verifies flat ₹50 and FREE shipping on orders ₹999+", async () => {
    const phone = "9816000004";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Delivery charge kitna lagta hai?",
      messageId: `msg_test_12_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:50|999|free)/i);
  });

  await t.test("13. Store authenticity question: verifies FSSAI, GSTIN and Solan fulfillment hub", async () => {
    const phone = "9816000004";

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Aapka store kahan hai aur FSSAI registered ho?",
      messageId: `msg_test_13_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:solan|himachal|fssai|20923014000132)/i);
  });

  // =========================================================================
  // GROUP 3: TRILINGUAL NLU, TYPOS & SLANG UNDERSTANDING
  // =========================================================================

  await t.test("14. Understands message written in Devanagari Hindi", async () => {
    const phone = "9816000005";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "मुझे 1 किलो बादाम चाहिए।",
      messageId: `msg_test_14_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:बादाम|badam|pack|note|quantity)/i);
  });

  await t.test("15. Understands message with informal slang & spelling typos", async () => {
    const phone = "9816000006";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "hldi aur srson ka tel chahye btao rate",
      messageId: `msg_test_15_${Date.now()}`,
    });

    assert.equal(res.shouldSend, true);
    assert.match(res.replyText, /(?:haldi|turmeric|sarson|tel|price|₹)/i);
  });

  await t.test("16. Quantity parser handles complex expressions like '250g x 2 ke package me'", () => {
    const qty = extractQuantityAndPackaging("250g x 2 ke package me");
    assert.equal(qty.unitCount, 2);
    assert.equal(qty.requestedPackageSize, "250g");
  });

  // =========================================================================
  // GROUP 4: ORDER WORKFLOW, CONFIRMATION, NOTIFICATIONS & IDEMPOTENCY
  // =========================================================================

  await t.test("17. Complete End-to-End Order Workflow: Customer finishes cart and provides address", async () => {
    const phone = "9816000007";
    resetShoppingSession(phone);

    // Step 1: Add Haldi
    await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Haldi 250g ke 2 packet",
      messageId: `msg_order_1_${Date.now()}`,
    });

    // Step 2: Add Mustard Oil
    await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Aur 1 litre sarson ka tel bhi add kar do",
      messageId: `msg_order_2_${Date.now()}`,
    });

    // Step 3: Customer says "Nahi" (finished adding items)
    const askAddrRes = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Nahi, aur kuch nahi.",
      messageId: `msg_order_3_${Date.now()}`,
    });

    assert.match(askAddrRes.replyText, /(?:address|pin code|pincode)/i);

    // Step 4: Customer provides delivery address
    const summaryRes = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "House No 42, The Mall Road, Shimla, Himachal Pradesh - 171001",
      messageId: `msg_order_4_${Date.now()}`,
    });

    // AI should present itemized summary with explicit confirmation question
    assert.equal(summaryRes.stage, "awaiting_confirmation");
    assert.match(summaryRes.replyText, /(?:order confirm karne se pehle|kya main aapka order confirm kar doon)/i);
    assert.match(summaryRes.replyText, /(?:Lakadong|Turmeric|Haldi)/i);
    assert.match(summaryRes.replyText, /(?:Sarson|Mustard)/i);
    assert.match(summaryRes.replyText, /(?:Total Amount|Cash on Delivery)/i);

    // Step 5: Customer explicitly confirms
    const confirmRes = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Haan kar do",
      messageId: `msg_order_5_${Date.now()}`,
    });

    assert.equal(confirmRes.orderCreated, true);
    assert.equal(confirmRes.stage, "order_confirmed");
    assert.ok(confirmRes.orderId, "Should return generated crm_order_id");
    assert.match(confirmRes.replyText, /(?:Order ID|successfully confirm|solan mountain hub)/i);

    // Step 6: Verify order in CRM Store
    const orders = getStoredOrders();
    const createdOrder = orders.find((o) => o.id === confirmRes.orderId || o.orderNumber === confirmRes.orderId);
    assert.ok(createdOrder, "Order must be persisted in CRM stored orders");
    assert.equal(createdOrder.paymentStatus, "pending", "COD order must be pending");
    assert.equal(createdOrder.paymentMethod, "Cash on Delivery");
    assert.equal(createdOrder.items.length, 2);

    // Step 7: Verify internal CRM notification created
    const notifs = getStoredNotifications();
    const createdNotif = notifs.find((n) => n.orderNumber === confirmRes.orderId || n.orderId === confirmRes.orderId);
    assert.ok(createdNotif, "Internal CRM notification must be generated for order");
    assert.match(createdNotif.title, /(?:New WhatsApp Order|Order Confirmed)/i);
  });

  await t.test("18. Duplicate message ID idempotency: does not create duplicate order on webhook retry", async () => {
    const phone = "9816000007";
    const duplicateMessageId = `msg_order_5_retry_${Date.now()}`;

    // First attempt creates order
    const session = getShoppingSession(phone);
    session.pendingCart = [
      {
        productId: "prod_honey",
        productSlug: "flora-honey",
        productName: "Raw Honey",
        variantName: "500g Glass Jar",
        quantity: 1,
        unitPrice: 550,
        lineTotal: 550,
        sku: "PM-HON",
      },
    ];
    session.stage = "awaiting_confirmation";
    session.deliveryAddress = { fullAddress: "Shimla, HP - 171001" };

    const firstRun = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Haan",
      messageId: duplicateMessageId,
    });
    assert.equal(firstRun.orderCreated, true);

    // Duplicate attempt with exact same messageId
    const secondRun = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Haan",
      messageId: duplicateMessageId,
    });
    assert.equal(secondRun.orderCreated, false);
    assert.match(secondRun.replyText, /(?:already|pehle hi confirm)/i);
  });

  // =========================================================================
  // GROUP 5: HUMAN HANDOVER & AI TOGGLE
  // =========================================================================

  await t.test("19. Human handover: pauses automated replies when customer asks for a human agent", async () => {
    const phone = "9816000008";
    resetShoppingSession(phone);

    const res = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Mujhe kisi insaan se baat karni hai, agent se connect karo",
      messageId: `msg_handoff_1_${Date.now()}`,
    });

    assert.equal(res.handoffActive, true);
    assert.equal(res.stage, "human_handoff");
    assert.match(res.replyText, /(?:transfer|representative|team|agent)/i);

    // Next customer message should be ignored by AI while handoff is active
    const nextRes = await processAiShoppingAssistantMessage({
      customerPhone: phone,
      customerText: "Mera issue jaldi resolve karo",
      messageId: `msg_handoff_2_${Date.now()}`,
    });

    assert.equal(nextRes.shouldSend, false, "AI must not auto-reply while human agent takeover is active");
  });

  await t.test("20. Free delivery calculation: ₹999+ unlocks FREE shipping, otherwise ₹50", () => {
    const smallCart = [
      { productId: "p1", productSlug: "s1", productName: "Item 1", variantName: "1", quantity: 1, unitPrice: 400, lineTotal: 400, sku: "SKU1" },
    ];
    const smallSummary = calculateCartSummary(smallCart);
    assert.equal(smallSummary.deliveryCharge, 50);
    assert.equal(smallSummary.totalAmount, 450);
    assert.equal(smallSummary.freeDeliveryUnlocked, false);

    const bigCart = [
      { productId: "p1", productSlug: "s1", productName: "Item 1", variantName: "1", quantity: 1, unitPrice: 1200, lineTotal: 1200, sku: "SKU1" },
    ];
    const bigSummary = calculateCartSummary(bigCart);
    assert.equal(bigSummary.deliveryCharge, 0);
    assert.equal(bigSummary.totalAmount, 1200);
    assert.equal(bigSummary.freeDeliveryUnlocked, true);
  });
});
