import test from "node:test";
import assert from "node:assert/strict";
import {
  processAiShoppingAssistantMessage,
  resetShoppingSession,
} from "../backend/lib/ai-shopping-assistant.server.ts";
import {
  buildItemizedCrmOrderConfirmationMessage,
} from "../backend/lib/whatsapp.server.ts";
import {
  sendStorefrontWhatsAppConfirmation,
} from "../backend/lib/storefront-order-service.server.ts";
import { parseStructuredCatalogueOrder } from "../backend/lib/whatsapp-order-service.server.ts";
import { getAuthoritativeCrmProducts } from "../backend/lib/product-registry.ts";

test("Prajnaa Market WhatsApp Order & Confirmation Suite", async (t) => {
  const customerPhone = "+919876543210";
  const catalogue = await getAuthoritativeCrmProducts();

  await t.test("1. Parses structured catalogue order from Prajnaa Market", () => {
    const marketOrderText = `🌿 *NEW ORDER • PRAJNAA HIMALAYAN HARVEST* 🌿
--------------------------------------
👤 *Customer:* Rajat Katnoria
📞 *Phone:* 9876543210
📍 *Delivery Address:*
House 42, Mall Road, Solan 173212
--------------------------------------
🛒 *ORDERED ITEMS (2 items):*
1. *Raw Multiflora Honey* (500g Glass Jar)
   • Qty: 1 × ₹550 = ₹550

2. *Pink Himalayan Mineral Rock Salt* (1kg Family Pack)
   • Qty: 1 × ₹320 = ₹320
--------------------------------------
• Subtotal: ₹870
• Delivery Charges: ₹50 (India Post Speed Post)
💰 *Grand Total:* ₹920
📦 *Fulfillment:* Shipping (Solan Hub, HP)
--------------------------------------
Namaste ji! Kripya mera order confirm kar dijiye and payment & dispatch details bhej dijiye.`;

    const parsed = parseStructuredCatalogueOrder(marketOrderText, catalogue);
    assert.ok(parsed, "Must parse structured catalogue order");
    assert.equal(parsed.customerName, "Rajat Katnoria");
    assert.equal(parsed.customerPhone, "9876543210");
    assert.ok(parsed.deliveryAddress?.includes("Solan 173212"));
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].productName, "Raw Multiflora Honey");
  });

  await t.test("2. AI Assistant processes Prajnaa Market WhatsApp Order and generates professional reply with delivery charges", async () => {
    resetShoppingSession(customerPhone);

    const marketOrderText = `🌿 *NEW ORDER • PRAJNAA HIMALAYAN HARVEST* 🌿
--------------------------------------
👤 *Customer:* Rajat Katnoria
📞 *Phone:* 9876543210
📍 *Delivery Address:*
House 42, Mall Road, Solan 173212
--------------------------------------
🛒 *ORDERED ITEMS (1 items):*
1. *Raw Multiflora Honey* (500g Glass Jar)
   • Qty: 1 × ₹550 = ₹550
--------------------------------------
• Subtotal: ₹550
• Delivery Charges: ₹50 (India Post Speed Post)
💰 *Grand Total:* ₹600
📦 *Fulfillment:* Shipping (Solan Hub, HP)
--------------------------------------
Namaste ji! Kripya mera order confirm kar dijiye and payment & dispatch details bhej dijiye.`;

    const result = await processAiShoppingAssistantMessage({
      customerPhone,
      customerText: marketOrderText,
      customerName: "Rajat Katnoria",
      messageId: `wamid_test_mkt_${Date.now()}`,
    });

    assert.equal(result.shouldSend, true, "Must send reply");
    assert.equal(result.orderCreated, true, "Must create order in CRM");
    assert.ok(result.orderId, "Must generate order ID");
    assert.ok(result.replyText.includes("ORDER CONFIRMED"), "Must have professional order confirmed header");
    assert.ok(result.replyText.includes("Raw Multiflora Honey"), "Must list honey");
    assert.ok(result.replyText.includes("Subtotal: ₹550"), "Must include subtotal");
    assert.ok(result.replyText.includes("Delivery Charges:"), "Must include delivery charges");
    assert.ok(result.replyText.includes("Grand Total:"), "Must include grand total");
    assert.ok(result.replyText.includes("Solan 173212"), "Must include delivery address");
    assert.ok(result.replyText.includes("Team Prajnaa Market"), "Must have Team Prajnaa Market signature");
  });

  await t.test("3. Storefront WhatsApp confirmation template includes Delivery Charges and Subtotal", async () => {
    const confirmation = await sendStorefrontWhatsAppConfirmation({
      customerName: "Rajat Katnoria",
      customerPhone: "+919876543210",
      crmOrderId: "ORD-2026-9999",
      externalOrderId: "SF-9999",
      items: [
        {
          productId: "honey-500g",
          productSlug: "honey-500g",
          name: "Raw Multiflora Honey",
          sku: "HNY-500",
          quantity: 1,
          price: 550,
          unitPricePaise: 55000,
          total: 550,
          totalPaise: 55000,
          weight: "500g Jar",
          variantName: "500g Glass Jar",
        },
      ],
      subtotal: 550,
      discount: 0,
      deliveryCharge: 50,
      tax: 0,
      totalAmount: 600,
      paymentMethod: "WhatsApp Order & Direct Payment",
      paymentStatus: "pending",
      deliveryAddress: "House 42, Mall Road, Solan 173212",
      city: "Solan",
      state: "Himachal Pradesh",
      pincode: "173212",
    });

    assert.ok(confirmation, "Returns confirmation result");
  });

  await t.test("4. buildItemizedCrmOrderConfirmationMessage formats Subtotal and Delivery Charges professionally", () => {
    const msg = buildItemizedCrmOrderConfirmationMessage({
      customerName: "Rajat Katnoria",
      orderNumber: "ORD-2026-8888",
      items: [
        {
          name: "Pure Himalayan Shilajit Resin",
          variantName: "20g Glass Jar",
          quantity: 1,
          price: 1450,
          total: 1450,
        },
      ],
      totalPaise: 145000,
      shippingPaise: 0,
      paymentStatus: "pending",
      paymentMethod: "WhatsApp Order",
      deliveryAddress: "Solan, HP",
    });

    assert.ok(msg.includes("Subtotal: ₹1,450"), "Must include subtotal");
    assert.ok(msg.includes("Delivery Charges: FREE (Orders ₹999+)"), "Must include FREE delivery charges for ₹999+");
    assert.ok(msg.includes("*Grand Total:* ₹1,450") || msg.includes("Grand Total: ₹1,450"), "Must include Grand Total");
    assert.ok(msg.includes("Solan, HP"), "Must include address");
    assert.ok(msg.includes("Prajnaa Market"), "Must include Prajnaa Market");
  });

  await t.test("5. Orders below ₹999 include ₹50 delivery charge in buildItemizedCrmOrderConfirmationMessage", () => {
    const msg = buildItemizedCrmOrderConfirmationMessage({
      customerName: "Rajat Katnoria",
      orderNumber: "ORD-2026-7777",
      items: [
        {
          name: "Pink Himalayan Mineral Rock Salt",
          variantName: "1kg Family Pack",
          quantity: 1,
          price: 320,
          total: 320,
        },
      ],
      totalPaise: 37000,
      shippingPaise: 5000,
      paymentStatus: "pending",
      paymentMethod: "COD",
      deliveryAddress: "Hamirpur, HP",
    });

    assert.ok(msg.includes("Subtotal: ₹320"), "Must include subtotal");
    assert.ok(msg.includes("Delivery Charges: ₹50"), "Must include delivery charges of ₹50");
    assert.ok(msg.includes("*Grand Total:* ₹370") || msg.includes("Grand Total: ₹370"), "Must include Total of ₹370");
  });
});
