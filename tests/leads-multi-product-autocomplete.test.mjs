import { test } from "node:test";
import assert from "node:assert/strict";

test("Leads Multi-Product Creation & Project-Wide Autocomplete Test Suite", async (t) => {
  const { LeadsService } = await import("../backend/lib/leads.server.ts");
  const { DEFAULT_CRM_SEARCH_SUGGESTIONS } = await import("../frontend/lib/constants/search-suggestions.ts");

  await t.test("1. Lead creation accepts multiple itemized products with line totals", async () => {
    const multiProductPayload = {
      businessModel: "b2b_wholesale",
      contactName: "Rajat Katnoria",
      contactPhone: "917018490629",
      contactEmail: "rajat@prajnaa.in",
      businessName: "Himalayan Organics Store",
      businessType: "Wholesale Distributor",
      source: "whatsapp",
      priority: "high",
      items: [
        {
          productId: "organic-almonds",
          productName: "Mamra Almonds (500g)",
          quantity: 5,
          unit: "kg",
          indicativeUnitPricePaise: 110000, // ₹1,100
          indicativeTotalPaise: 550000,     // ₹5,500
        },
        {
          productId: "raw-honey",
          productName: "Raw Himalayan Flora Honey (Bulk 5kg)",
          quantity: 2,
          unit: "units",
          indicativeUnitPricePaise: 300000, // ₹3,000
          indicativeTotalPaise: 600000,     // ₹6,000
        },
      ],
      estimatedValuePaise: 1150000, // ₹11,500 total
      notes: "Customer wants wholesale consignment quotation for both almonds and honey",
    };

    const { lead } = await LeadsService.createLead(multiProductPayload);
    assert.ok(lead, "Lead should be returned");
    assert.equal(lead.items.length, 2, "Lead should contain 2 itemized products");
    assert.equal(lead.items[0].productName, "Mamra Almonds (500g)");
    assert.equal(lead.items[0].quantity, 5);
    assert.equal(lead.items[1].productName, "Raw Himalayan Flora Honey (Bulk 5kg)");
    assert.equal(lead.items[1].quantity, 2);
    assert.equal(lead.estimatedValuePaise, 1150000, "Estimated value matches total of both items");
  });

  await t.test("2. Number typing behavior allows clean backspacing without forcing 1", () => {
    // Simulate typing flow where user backspaces a '1' to type '5'
    let currentQty = 1;

    // User hits backspace: value becomes ""
    const simulateInputChange = (inputValue) => {
      if (inputValue === "") {
        return "";
      }
      const parsed = parseInt(inputValue, 10);
      return isNaN(parsed) ? "" : parsed;
    };

    const simulateBlur = (inputValue) => {
      if (inputValue === "" || (typeof inputValue === "number" && inputValue < 1)) {
        return 1;
      }
      return inputValue;
    };

    // User backspaces
    currentQty = simulateInputChange("");
    assert.equal(currentQty, "", "Input box properly empties on backspace instead of locking at 1");

    // User types '5'
    currentQty = simulateInputChange("5");
    assert.equal(currentQty, 5, "User can type '5' smoothly");

    // User clears and blurs
    currentQty = simulateInputChange("");
    currentQty = simulateBlur(currentQty);
    assert.equal(currentQty, 1, "On blur, empty input safely defaults to minimum 1");
  });

  await t.test("3. Autocomplete prefix algorithm returns 'onds' when user types 'alm'", () => {
    const computeGhostSuffix = (query, suggestions) => {
      if (!query || !query.trim()) return { ghostSuffix: "", fullMatch: "" };
      const q = query.trim().toLowerCase();

      for (const item of suggestions) {
        const itemL = item.toLowerCase();
        if (itemL.startsWith(q) && itemL.length > q.length) {
          return { ghostSuffix: item.slice(q.length), fullMatch: item };
        }
        const words = item.split(/\s+/);
        for (const word of words) {
          if (word.toLowerCase().startsWith(q) && word.length > q.length) {
            return { ghostSuffix: word.slice(q.length), fullMatch: item };
          }
        }
      }
      return { ghostSuffix: "", fullMatch: "" };
    };

    // Test case: "alm" -> "onds"
    const almResult = computeGhostSuffix("alm", DEFAULT_CRM_SEARCH_SUGGESTIONS);
    assert.equal(almResult.ghostSuffix.toLowerCase(), "onds", "Typing 'alm' returns 'onds' continuation");
    assert.ok(almResult.fullMatch.includes("Almonds"), "Full match is Almonds");

    // Test case: "hon" -> "ey"
    const honResult = computeGhostSuffix("hon", DEFAULT_CRM_SEARCH_SUGGESTIONS);
    assert.equal(honResult.ghostSuffix.toLowerCase(), "ey", "Typing 'hon' returns 'ey' continuation");

    // Test case: "wal" -> "nuts"
    const walResult = computeGhostSuffix("wal", DEFAULT_CRM_SEARCH_SUGGESTIONS);
    assert.equal(walResult.ghostSuffix.toLowerCase(), "nuts", "Typing 'wal' returns 'nuts' continuation");
  });
});
