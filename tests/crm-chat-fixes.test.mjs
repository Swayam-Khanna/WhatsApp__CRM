import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("PRAJNAA CRM CHAT ENGINE & ORDER EXTRACTION VERIFICATION", () => {
  it("Scenario 1: 'Tell me about your products' does NOT create an order and does NOT match Lavender Oil", async () => {
    const { evaluateWhatsAppOrderWorkflow, extractOrderItemsFromText } = await import(
      "../backend/lib/whatsapp-order-service.server.ts"
    );
    const { getAuthoritativeCrmProducts } = await import("../backend/lib/product-registry.ts");
    const catalogue = await getAuthoritativeCrmProducts();

    const items = extractOrderItemsFromText("Tell me about your products", catalogue);
    assert.equal(items.length, 0, "Enquiry message must not extract any items");

    const workflow = await evaluateWhatsAppOrderWorkflow({
      customerPhone: "7018490629",
      customerText: "Tell me about your products",
      customerName: "Rajat",
    });

    assert.equal(workflow.isOrderWorkflow, false, "Product enquiry must not trigger order workflow");
  });

  it("Scenario 2: 'Tell me about all products' does NOT create an order", async () => {
    const { evaluateWhatsAppOrderWorkflow, extractOrderItemsFromText } = await import(
      "../backend/lib/whatsapp-order-service.server.ts"
    );
    const { getAuthoritativeCrmProducts } = await import("../backend/lib/product-registry.ts");
    const catalogue = await getAuthoritativeCrmProducts();

    const items = extractOrderItemsFromText("Tell me about all products", catalogue);
    assert.equal(items.length, 0, "All products enquiry must not extract any items");

    const workflow = await evaluateWhatsAppOrderWorkflow({
      customerPhone: "7018490629",
      customerText: "Tell me about all products",
      customerName: "Rajat",
    });

    assert.equal(workflow.isOrderWorkflow, false, "Must not trigger order workflow");
  });

  it("Scenario 3: 'Merko products ka bare me batao' triggers catalogue request with crm.prajnaa.in link", async () => {
    const { processSmartCustomerReply, releaseHumanAgentHandoff } = await import("../backend/lib/smart-assistant.server.ts");
    releaseHumanAgentHandoff("7018490629");

    const reply = await processSmartCustomerReply({
      customerPhone: "7018490629",
      customerText: "Merko products ka bare me batao",
      customerName: "Rajat",
    });

    assert.equal(reply.intent, "catalogue_request", "Must classify as catalogue_request");
    assert.ok(reply.replyText.includes("https://crm.prajnaa.in/catalogue"), "Must contain https://crm.prajnaa.in/catalogue link");
    assert.ok(!reply.replyText.includes("vercel.app"), "Must never contain vercel.app link");
  });

  it("Scenario 4: 'Catalog' and 'Catalogue' trigger catalogue request", async () => {
    const { processSmartCustomerReply, releaseHumanAgentHandoff } = await import("../backend/lib/smart-assistant.server.ts");
    releaseHumanAgentHandoff("7018490629");

    const reply1 = await processSmartCustomerReply({
      customerPhone: "7018490629",
      customerText: "Catalog",
      customerName: "Rajat",
    });
    assert.equal(reply1.intent, "catalogue_request");
    assert.ok(reply1.replyText.includes("https://crm.prajnaa.in/catalogue"));

    const reply2 = await processSmartCustomerReply({
      customerPhone: "7018490629",
      customerText: "Catalogue",
      customerName: "Rajat",
    });
    assert.equal(reply2.intent, "catalogue_request");
  });

  it("Scenario 5: Ordering mustard oil maps to Mustard Oil, NEVER Lavender Oil", async () => {
    const { extractOrderItemsFromText } = await import(
      "../backend/lib/whatsapp-order-service.server.ts"
    );
    const { getAuthoritativeCrmProducts } = await import("../backend/lib/product-registry.ts");
    const catalogue = await getAuthoritativeCrmProducts();

    const items = extractOrderItemsFromText("Mujhe 2 bottle sarson ka tel chahiye", catalogue);
    assert.ok(items.length >= 1, "Must extract mustard oil");
    assert.equal(items[0].productId, "prod_mustard_oil", "Must be prod_mustard_oil, not lavender oil");
    assert.ok(items[0].productName.toLowerCase().includes("mustard"), "Product name must be Mustard Oil");
    assert.equal(items[0].quantity, 2);
  });

  it("Scenario 6: Genuine order intent 'Mujhe 2 kg badam chahiye' triggers order draft", async () => {
    const { evaluateWhatsAppOrderWorkflow, saveCustomerOrderDraft } = await import(
      "../backend/lib/whatsapp-order-service.server.ts"
    );
    await saveCustomerOrderDraft("7018490629", null);

    const workflow = await evaluateWhatsAppOrderWorkflow({
      customerPhone: "7018490629",
      customerText: "Mujhe 2 kg badam chahiye",
      customerName: "Rajat",
    });

    assert.equal(workflow.isOrderWorkflow, true);
    assert.ok(workflow.replyText?.includes("Almond") || workflow.replyText?.includes("badam") || workflow.replyText?.includes("Badam"));
    assert.ok(workflow.replyText?.includes("delivery address"));

    // Cleanup draft
    await saveCustomerOrderDraft("7018490629", null);
  });

  it("Scenario 7: getAppBaseUrl never returns vercel.app", async () => {
    const { getAppBaseUrl } = await import("../backend/lib/smart-assistant.server.ts");

    assert.equal(getAppBaseUrl("whatsapp-crm-qje9.vercel.app"), "https://crm.prajnaa.in");
    assert.equal(getAppBaseUrl("crm.prajnaa.in"), "https://crm.prajnaa.in");
    assert.equal(getAppBaseUrl(), "https://crm.prajnaa.in");
  });
});
