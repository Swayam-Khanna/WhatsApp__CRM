import test from "node:test";
import assert from "node:assert/strict";
import {
  processAiShoppingAssistantMessage,
  resetShoppingSession,
  getShoppingSession,
  updateShoppingSession,
  parseQuantityOperation,
  isValidAddressText,
} from "../backend/lib/ai-shopping-assistant.server.ts";

test("Customer Chat Exact Scenario Fixes", async (t) => {
  const customerPhone = "+919876543210";
  let msgSeq = 1;
  const nextMsgId = () => `test_msg_${Date.now()}_${msgSeq++}`;

  await t.test("1. PIN code is never parsed as packet quantity", () => {
    // 6-digit Indian PIN code
    const res = parseQuantityOperation("Mera address VPO Amb 174308 Himachal Pradesh");
    assert.notEqual(res.quantity, 174308, "Pincode 174308 must never be parsed as quantity");
    assert.equal(res.quantity, undefined, "Should not detect 174308 as quantity");
  });

  await t.test("2. Hindi imperative verb 'do' is never parsed as number 2", () => {
    const phrases = [
      "Sabhi products ki jankari do",
      "Kripya details bata do",
      "Catalogue dikha do",
      "Order cancel kar do",
      "Mujhe link bhej do",
    ];

    for (const phrase of phrases) {
      const res = parseQuantityOperation(phrase);
      assert.notEqual(res.quantity, 2, `'${phrase}' must not parse 'do' as quantity 2`);
    }
  });

  await t.test("3. 'Dediya ha' is rejected as valid address", () => {
    assert.equal(isValidAddressText("Dediya ha"), false, "'Dediya ha' is not an address");
    assert.equal(isValidAddressText("de diya"), false, "'de diya' is not an address");
    assert.equal(isValidAddressText("ok"), false, "'ok' is not an address");
    assert.equal(isValidAddressText("done"), false, "'done' is not an address");
    assert.equal(
      isValidAddressText("House 42, Green Avenue, Sector 14, Chandigarh 160014"),
      true,
      "Valid full address with pincode is accepted"
    );
  });

  await t.test("4. 'Dediya ha' triggers polite address prompt instead of setting address", async () => {
    const freshPhone = "+919999012345";
    resetShoppingSession(freshPhone);
    const session = getShoppingSession(freshPhone);
    session.stage = "awaiting_address";
    session.pendingCart = [
      {
        productId: "pink-salt",
        productSlug: "pink-salt",
        productName: "Pink Himalayan Mineral Rock Salt – 1kg",
        variantName: "1kg Family Pack",
        quantity: 1,
        unitPrice: 320,
        lineTotal: 320,
        sku: "SALT-1KG",
      },
    ];
    session.turnCount = 2;
    updateShoppingSession(freshPhone, session);

    const reply = await processAiShoppingAssistantMessage({
      customerPhone: freshPhone,
      customerText: "Dediya ha",
      customerName: "Rajat Katnoria",
      messageId: nextMsgId(),
    });

    assert.ok(reply.replyText.includes("delivery address"), "Must request delivery address");
    assert.ok(
      !reply.replyText.includes("Delivery Address: Dediya ha"),
      "Must NEVER save 'Dediya ha' as delivery address"
    );
  });

  await t.test("5. 'Catalogue dikhao' and 'Sabhi products ki jankari do' show full catalogue", async () => {
    resetShoppingSession(customerPhone);

    const reply1 = await processAiShoppingAssistantMessage({
      customerPhone,
      customerText: "Catalogue dikhao",
      customerName: "Rajat Katnoria",
      messageId: nextMsgId(),
    });
    assert.ok(reply1.replyText.includes("Raw Multiflora Honey") || reply1.replyText.includes("market.prajnaa.in/catalogue"));
    assert.ok(reply1.replyText.includes("Catalogue") || reply1.replyText.includes("Prajnaa"));

    const reply2 = await processAiShoppingAssistantMessage({
      customerPhone,
      customerText: "Sabhi products ki jankari do",
      customerName: "Rajat Katnoria",
      messageId: nextMsgId(),
    });
    assert.ok(reply2.replyText.includes("Raw Multiflora Honey") || reply2.replyText.includes("market.prajnaa.in/catalogue"));
    assert.ok(!reply2.replyText.includes("2 packets note kar liye hain"), "Must NOT add 2 packets of anything!");
  });

  await t.test("6. 'Cancel' and 'Kuch nahi order karna' clear cart completely", async () => {
    resetShoppingSession(customerPhone);
    const session = getShoppingSession(customerPhone);
    session.stage = "awaiting_confirmation";
    session.pendingCart = [
      {
        productId: "pink-salt",
        productName: "Pink Himalayan Rock Salt",
        quantity: 1,
        unitPricePaise: 32000,
      },
    ];
    session.turnCount = 3;
    updateShoppingSession(customerPhone, session);

    const reply = await processAiShoppingAssistantMessage({
      customerPhone,
      customerText: "Kuch nahi order karna",
      customerName: "Rajat Katnoria",
      messageId: nextMsgId(),
    });

    const updatedSession = getShoppingSession(customerPhone);
    assert.equal(updatedSession.pendingCart.length, 0, "Pending cart must be emptied");
    assert.equal(updatedSession.stage, "idle", "Session stage must reset to idle");
    assert.ok(
      reply.replyText.toLowerCase().includes("cancel") ||
      reply.replyText.toLowerCase().includes("koi baat nahi") ||
      reply.replyText.toLowerCase().includes("clear"),
      "Replies that order is cancelled"
    );
  });

  await t.test("7. 'Bye' gives polite closing greeting", async () => {
    resetShoppingSession(customerPhone);
    const reply = await processAiShoppingAssistantMessage({
      customerPhone,
      customerText: "Bye",
      customerName: "Rajat Katnoria",
      messageId: nextMsgId(),
    });

    assert.ok(
      reply.replyText.includes("Alvida") || reply.replyText.includes("Dhanyawad") || reply.replyText.includes("shubh") || reply.replyText.includes("swasthya"),
      "Must offer a polite farewell"
    );
    assert.ok(!reply.replyText.includes("order confirm"), "Must not push order confirmation on Bye");
  });
});

