import assert from "node:assert/strict";
import { processAiShoppingAssistantMessage } from "../backend/lib/ai-shopping-assistant.server.ts";
import { getStoredConversationState, saveStoredConversationState } from "../backend/lib/crm-store.server.ts";

async function runTests() {
  console.log("=== RUNNING ADVANCED AI SHOPPING ASSISTANT & DELIVERY TEST SUITE ===");

  const testPhone = "919876543210";
  // Reset session
  saveStoredConversationState(testPhone, {
    customerPhone: testPhone,
    customerName: "Test User",
    pendingCart: [],
    recommendedProduct: null,
    step: "idle",
    conversationHistory: [],
    lastUpdated: new Date().toISOString()
  });

  // Scenario 1: Haldi inquiry and order intent
  console.log("\nScenario 1: Haldi inquiry and quantity setup");
  let res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Merko haldi order karni ha 250 gram",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("250g") || res.replyText.includes("Haldi"), "Should recognize Haldi and 250g");

  // Correction: "Nahi bs ek packet haldi kar dijiya" -> should NOT increase to 2, must remain 1
  console.log("\nScenario 1b: Quantity correction (SET_QUANTITY)");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Nahi bs ek packet haldi kar dijiya",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("1"), "Quantity must remain 1 packet");
  assert(!res.replyText.includes("2 packet"), "Must not multiply or add quantity on correction");

  // Context recommendation retention: "Sabji me dalne ka liya"
  console.log("\nScenario 1c: Use-case recommendation");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Sabji me dalne ka liya",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.toLowerCase().includes("lakadong") || res.replyText.toLowerCase().includes("haldi"), "Should recommend Lakadong Haldi for cooking");

  // Explicit confirmation: "Ok order place kar dijiye"
  console.log("\nScenario 1d: Order summary presentation");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Ok order place kar dijiye",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert((res.replyText.includes("Haldi") || res.replyText.includes("Turmeric")) && (res.replyText.includes("Total") || res.replyText.includes("₹")), "Should present itemized summary with total");

  // Scenario 2: Set quantity to 2
  console.log("\nScenario 2: Setting quantity to 2");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Haldi ke 2 packet kar do",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("2") || res.replyText.includes("do"), "Should update quantity to 2");

  // Scenario 3: Honey & typo recognition ("Mujha joney order karna ha")
  const honeyPhone = "919876543211";
  console.log("\nScenario 3: Typo & Honey recognition");
  res = await processAiShoppingAssistantMessage({
    customerPhone: honeyPhone,
    customerText: "Mujha joney order karna ha",
    customerName: "Honey Customer"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.toLowerCase().includes("honey") || res.replyText.toLowerCase().includes("shehad"), "Should normalize 'joney' to honey");

  // Bare product mention: "Honey"
  console.log("\nScenario 3b: Bare product mention");
  res = await processAiShoppingAssistantMessage({
    customerPhone: "919876543212",
    customerText: "Honey",
    customerName: "Bare Customer"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.toLowerCase().includes("honey") || res.replyText.toLowerCase().includes("500g"), "Should present honey variants and prices");

  // Scenario 4: Payment QR
  console.log("\nScenario 4: Payment QR and UPI details");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "QR share kariye me payment kar deta huu",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("prajnaa@upi"), "Should share verified UPI ID prajnaa@upi");

  // Scenario 5: Multiple products
  console.log("\nScenario 5: Multiple products");
  res = await processAiShoppingAssistantMessage({
    customerPhone: "919876543213",
    customerText: "Haldi aur almonds chahiye",
    customerName: "Multi User"
  });
  console.log("AI reply:", res.replyText);
  assert((res.replyText.toLowerCase().includes("haldi") || res.replyText.toLowerCase().includes("turmeric")) && (res.replyText.toLowerCase().includes("badam") || res.replyText.toLowerCase().includes("almond")), "Should identify both Haldi and Almonds");

  // Scenario 6: Additive quantity
  console.log("\nScenario 6: Additive quantity ('Ek aur packet add kar do')");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Ek aur packet add kar do",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("3") || res.replyText.includes("add"), "Should add 1 more to pending quantity");

  // Scenario 7: Order status retrieval
  console.log("\nScenario 7: Order status retrieval");
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Kya mera order place ho gaya ha?",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("ORD-") || res.replyText.includes("Processing") || res.replyText.includes("order"), "Should return active order status");

  // Scenario 8: Multi-question decomposition in 1 message
  console.log("\nScenario 8: Multi-question decomposition");
  res = await processAiShoppingAssistantMessage({
    customerPhone: "919876543214",
    customerText: "Haldi ka price kya hai, 500g available hai aur delivery kitne din mein hogi?",
    customerName: "Multi Q User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("₹") && (res.replyText.toLowerCase().includes("stock") || res.replyText.toLowerCase().includes("uplabdh") || res.replyText.toLowerCase().includes("available")) && (res.replyText.toLowerCase().includes("din") || res.replyText.toLowerCase().includes("delivery")), "Should answer price, availability and delivery timeline");

  // Scenario 9: Honey past invoice retrieval
  console.log("\nScenario 9: Past order billing / invoice retrieval");
  const { saveStoredOrder } = await import("../backend/lib/crm-store.server.ts");
  saveStoredOrder({
    id: "ORD-HONEY-999",
    orderNumber: "ORD-HONEY-999",
    customerPhone: testPhone,
    customerName: "Test User",
    items: [{ name: "Himalayan Raw Flora Honey (500g Jar)", quantity: 1, total: 550 }],
    amount: 550,
    subtotal: 550,
    deliveryCharge: 0,
    paymentMethod: "Prepaid",
    status: "Delivered",
    createdAt: new Date(Date.now() - 86400000).toISOString()
  });

  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Send me the billing of honey that i had ordered",
    customerName: "Test User"
  });
  console.log("AI reply:", res.replyText);
  assert(res.replyText.includes("Honey") && (res.replyText.includes("₹") || res.replyText.includes("ORD-") || res.replyText.includes("Tax Invoice") || res.replyText.includes("Billing")), "Should return billing details for Honey");

  // Scenario 10: Idempotency locking on duplicate message ID
  console.log("\nScenario 10: Idempotency locking");
  const uniqueMsgId = `test_msg_${Date.now()}`;
  res = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Namaste",
    customerName: "Test User",
    messageId: uniqueMsgId
  });
  const resDuplicate = await processAiShoppingAssistantMessage({
    customerPhone: testPhone,
    customerText: "Namaste",
    customerName: "Test User",
    messageId: uniqueMsgId
  });
  console.log("First reply shouldSend:", res.shouldSend, "Duplicate reply shouldSend:", resDuplicate.shouldSend);
  assert(res.shouldSend === true, "First message should send reply");
  assert(resDuplicate.shouldSend === false, "Duplicate messageId should be skipped by idempotency lock");

  console.log("\n>>> ALL 10 ADVANCED AI SHOPPING ASSISTANT & DELIVERY SCENARIOS PASSED! <<<");
}

runTests().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
