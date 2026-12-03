import { test } from "node:test";
import assert from "node:assert/strict";

test("WhatsApp Message Delivery & Status Tracking Test Suite", async (t) => {
  const {
    normalizeWhatsAppPhoneNumber,
    sendWhatsAppTextMessage,
    sendWhatsAppMediaMessage,
    sendOrderStatusNotificationToCustomer,
  } = await import("../backend/lib/whatsapp.server.ts");

  const {
    saveStoredMessage,
    getStoredMessages,
    updateStoredMessageStatus,
  } = await import("../backend/lib/crm-store.server.ts");

  await t.test("1. Phone Number Normalization handles all input formats", () => {
    assert.equal(normalizeWhatsAppPhoneNumber("7018490629"), "917018490629", "10-digit Indian mobile");
    assert.equal(normalizeWhatsAppPhoneNumber("07018490629"), "917018490629", "Leading 0 Indian mobile");
    assert.equal(normalizeWhatsAppPhoneNumber("+91 70184-90629"), "917018490629", "Formatted +91 mobile");
    assert.equal(normalizeWhatsAppPhoneNumber("91917018490629"), "917018490629", "Repeated 91 country code");
    assert.equal(normalizeWhatsAppPhoneNumber("9107018490629"), "917018490629", "91 followed by zero");
    assert.equal(normalizeWhatsAppPhoneNumber("917018490629"), "917018490629", "Already normalized 12-digit");
  });

  await t.test("2. Text & Template Outbound Message Dispatch", async () => {
    const textRes = await sendWhatsAppTextMessage({
      to: "07018490629",
      text: "Namaste Rajat ji! Testing CRM message delivery.",
    });

    assert.ok(textRes.success, "Message dispatch should succeed");
    assert.equal(textRes.recipientPhone, "917018490629", "Recipient normalized to 917018490629");
    assert.ok(textRes.messageId, "Message ID should be present");

    const tplRes = await sendWhatsAppTextMessage({
      to: "7018490629",
      template: {
        name: "prajnaa_welcome",
        language: { code: "en_US" },
      },
    });

    assert.ok(tplRes.success, "Template dispatch should succeed");
    assert.equal(tplRes.recipientPhone, "917018490629");
  });

  await t.test("3. Media Outbound Message Dispatch", async () => {
    const mediaRes = await sendWhatsAppMediaMessage({
      to: "+91 70184 90629",
      type: "image",
      mediaUrl: "https://crm.prajnaa.in/assets/catalog/badri-ghee.jpg",
      caption: "Pure Himalayan Badri Cow Ghee 🌿",
    });

    assert.ok(mediaRes.success, "Media dispatch should succeed");
    assert.equal(mediaRes.recipientPhone, "917018490629");
    assert.ok(mediaRes.messageId);
  });

  await t.test("4. Message Delivery Status Progression (sent -> delivered -> read)", () => {
    const testMsgId = `test_wamid_${Date.now()}`;
    const testRecord = {
      id: testMsgId,
      direction: "outbound",
      sender: "business",
      from: "918091265690",
      to: "917018490629",
      customerName: "Rajat Katnoria",
      text: "Order confirmation test",
      timestamp: new Date().toISOString(),
      status: "sent",
      customerId: "cust_7018490629",
    };

    // Save initial record (sent)
    saveStoredMessage(testRecord);
    let msgs = getStoredMessages();
    let saved = msgs.find((m) => m.id === testMsgId);
    assert.ok(saved, "Message saved to disk store");
    assert.equal(saved.status, "sent", "Initial status should be sent");

    // Transition to delivered
    const updatedDelivered = updateStoredMessageStatus(testMsgId, "delivered");
    assert.ok(updatedDelivered, "Status updated to delivered");
    msgs = getStoredMessages();
    saved = msgs.find((m) => m.id === testMsgId);
    assert.equal(saved.status, "delivered", "Status should now be delivered");

    // Transition to read
    const updatedRead = updateStoredMessageStatus(testMsgId, "read");
    assert.ok(updatedRead, "Status updated to read");
    msgs = getStoredMessages();
    saved = msgs.find((m) => m.id === testMsgId);
    assert.equal(saved.status, "read", "Status should now be read");
  });

  await t.test("5. Order Status WhatsApp Notification Auto-Dispatches and Persists", async () => {
    const statusRes = await sendOrderStatusNotificationToCustomer({
      orderNumber: "ORD-2026-DELIV-1",
      customerPhone: "07018490629",
      customerName: "Rajat Katnoria",
      status: "Shipped",
      trackingId: "SP-HP-2026-9999",
      carrier: "India Post Speed Post",
    });

    assert.ok(statusRes.success, "Status notification dispatch succeeded");
    assert.equal(statusRes.recipientPhone, "917018490629");

    const msgs = getStoredMessages();
    const orderMsg = msgs.find(
      (m) => m.orderNumber === "ORD-2026-DELIV-1" && m.direction === "outbound"
    );
    assert.ok(orderMsg, "Order status message persisted in persistent disk store");
    assert.equal(orderMsg.status, "sent");
    assert.ok(orderMsg.text.includes("SP-HP-2026-9999"), "Contains tracking ID");
  });

  await t.test("6. POST /api/crm/messages endpoint dispatches and returns status", async () => {
    const { POST: sendCrmMessage } = await import("../app/api/crm/messages/route.ts");

    const postReq = new Request("http://localhost:3000/api/crm/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "7018490629",
        text: "Namaste Rajat ji! Testing complete end-to-end CRM dispatch.",
        customerId: "cust_7018490629",
      }),
    });

    const res = await sendCrmMessage(postReq);
    const data = await res.json();

    assert.ok(data.success, "CRM message dispatch should succeed");
    assert.ok(data.messageRecord, "Returns full messageRecord");
    assert.equal(data.messageRecord.status, "sent", "Initial message status is sent");
    assert.equal(data.messageRecord.to, "917018490629", "Recipient is normalized");
  });

  await t.test("7. Invalid phone numbers are rejected before sending any WhatsApp message", async () => {
    const { validateWhatsAppPhoneNumber, sendWhatsAppTextMessage } = await import("../backend/lib/whatsapp.server.ts");
    const { POST: sendCrmMessage } = await import("../app/api/crm/messages/route.ts");

    assert.equal(validateWhatsAppPhoneNumber("12345").valid, false);
    assert.equal(validateWhatsAppPhoneNumber("9999999999").valid, false);
    assert.equal(validateWhatsAppPhoneNumber("1234567890").valid, false);
    assert.equal(validateWhatsAppPhoneNumber("5551234567").valid, false);
    assert.equal(validateWhatsAppPhoneNumber("7018490629").valid, true);
    assert.equal(validateWhatsAppPhoneNumber("+91 81257 50297").valid, true);

    const blockedRes = await sendWhatsAppTextMessage({ to: "12345", text: "Hello" });
    assert.equal(blockedRes.success, false);
    assert.equal(blockedRes.invalidPhone, true);

    const apiReq = new Request("http://localhost:3000/api/crm/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: "9999999999", text: "Should not send" }),
    });
    const apiRes = await sendCrmMessage(apiReq);
    const apiData = await apiRes.json();
    assert.equal(apiRes.status, 400);
    assert.equal(apiData.success, false);
    assert.equal(apiData.invalidPhone, true);
  });
});
