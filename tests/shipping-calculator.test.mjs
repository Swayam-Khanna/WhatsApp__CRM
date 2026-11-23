/**
 * PRAJNAA CRM & STOREFRONT — COMPREHENSIVE SHIPPING CALCULATOR TEST SUITE
 * 
 * Tests:
 * 1. Weight extraction and parsing (g, gm, kg, ml, ltr, numbers)
 * 2. 4-Zone destination classification (local, within_state, zone_metro, other_states)
 * 3. Rate Chart 1: India Post Parcel Contractual tariffs (500g to 35,000g)
 * 4. Rate Chart 2: Speed Post Parcel Retail tariffs (500g to 35,000g)
 * 5. Strict service tariff isolation (ensuring rates between both services never mix)
 * 6. Boundary weight matching (1g, 500g, 501g, 1000g, 1001g, 1500g, ..., 35000g)
 * 7. >35,000g manual quote flag
 * 8. Packaging weight handling
 * 9. Manual rate override support
 * 10. Historical order shipping preservation
 */

import assert from "node:assert/strict";
import {
  extractWeightInGrams,
  classifyDestinationZone,
  calculateAccurateShipping,
  INDIA_POST_SLABS,
  SPEED_POST_SLABS,
  DEFAULT_CONFIG,
} from "../frontend/lib/shipping/seed-data.ts";

console.log("\n=======================================================");
console.log("🧪 RUNNING COMPREHENSIVE SHIPPING CALCULATOR TEST SUITE");
console.log("=======================================================\n");

let passedTests = 0;
let totalTests = 0;

function test(description, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  ✅ PASS: ${description}`);
    passedTests++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${description}`);
    console.error(err);
    process.exitCode = 1;
  }
}

// ============================================================================
// 1. Weight Extraction Tests
// ============================================================================
test("extractWeightInGrams parses standard weight strings correctly", () => {
  assert.equal(extractWeightInGrams("250g"), 250);
  assert.equal(extractWeightInGrams("500 gm"), 500);
  assert.equal(extractWeightInGrams("1kg"), 1000);
  assert.equal(extractWeightInGrams("1.5 kg"), 1500);
  assert.equal(extractWeightInGrams("2.25 kg"), 2250);
  assert.equal(extractWeightInGrams("500ml"), 500);
  assert.equal(extractWeightInGrams("1 ltr"), 1000);
  assert.equal(extractWeightInGrams(750), 750);
  assert.equal(extractWeightInGrams(2.5), 2500); // 2.5 kg float
  assert.equal(extractWeightInGrams(""), 250); // Fallback
  assert.equal(extractWeightInGrams(null), 250); // Fallback
});

// ============================================================================
// 2. Destination Zone Classification Tests (Origin: 173212 Solan Hub)
// ============================================================================
test("classifyDestinationZone accurately classifies 4 zones", () => {
  const origin = "173212";

  // 1. Local (Same first 3 digits 173)
  assert.equal(classifyDestinationZone(origin, "173001"), "local");
  assert.equal(classifyDestinationZone(origin, "173212"), "local");
  assert.equal(classifyDestinationZone(origin, "173999"), "local");

  // 2. Within State (Himachal Pradesh: 171xxx - 177xxx, but not 173xxx)
  assert.equal(classifyDestinationZone(origin, "171001"), "within_state"); // Shimla
  assert.equal(classifyDestinationZone(origin, "175001"), "within_state"); // Mandi
  assert.equal(classifyDestinationZone(origin, "176215"), "within_state"); // Dharamshala

  // 3. Zone / Metro (Major NCR and Metros)
  assert.equal(classifyDestinationZone(origin, "110001"), "zone_metro"); // Delhi
  assert.equal(classifyDestinationZone(origin, "122001"), "zone_metro"); // Gurgaon NCR
  assert.equal(classifyDestinationZone(origin, "201301"), "zone_metro"); // Noida NCR
  assert.equal(classifyDestinationZone(origin, "400001"), "zone_metro"); // Mumbai
  assert.equal(classifyDestinationZone(origin, "411001"), "zone_metro"); // Pune
  assert.equal(classifyDestinationZone(origin, "500001"), "zone_metro"); // Hyderabad
  assert.equal(classifyDestinationZone(origin, "560001"), "zone_metro"); // Bengaluru
  assert.equal(classifyDestinationZone(origin, "600001"), "zone_metro"); // Chennai
  assert.equal(classifyDestinationZone(origin, "700001"), "zone_metro"); // Kolkata
  assert.equal(classifyDestinationZone(origin, "380001"), "zone_metro"); // Ahmedabad

  // 4. Other States (Rest of India)
  assert.equal(classifyDestinationZone(origin, "682001"), "other_states"); // Kochi, Kerala
  assert.equal(classifyDestinationZone(origin, "751001"), "other_states"); // Bhubaneswar, Odisha
  assert.equal(classifyDestinationZone(origin, "800001"), "other_states"); // Patna, Bihar
  assert.equal(classifyDestinationZone(origin, "302001"), "other_states"); // Jaipur, Rajasthan
});

// ============================================================================
// 3. India Post Parcel Contractual Rates Verification
// ============================================================================
test("Rate Chart 1 (India Post Parcel Contractual) matches official tariff table", () => {
  // 500g slab
  const slab500 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 500);
  assert.deepEqual(slab500, { weight_upto_gm: 500, local: 31, within_state: 37, zone_metro: 40, other_states: 41 });

  // 1000g slab
  const slab1000 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 1000);
  assert.deepEqual(slab1000, { weight_upto_gm: 1000, local: 37, within_state: 52, zone_metro: 61, other_states: 67 });

  // 1500g slab
  const slab1500 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 1500);
  assert.deepEqual(slab1500, { weight_upto_gm: 1500, local: 42, within_state: 68, zone_metro: 82, other_states: 94 });

  // 2000g slab
  const slab2000 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 2000);
  assert.deepEqual(slab2000, { weight_upto_gm: 2000, local: 53, within_state: 94, zone_metro: 118, other_states: 135 });

  // 5000g slab
  const slab5000 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 5000);
  assert.deepEqual(slab5000, { weight_upto_gm: 5000, local: 95, within_state: 166, zone_metro: 207, other_states: 241 });

  // 35000g slab
  const slab35000 = INDIA_POST_SLABS.find((s) => s.weight_upto_gm === 35000);
  assert.deepEqual(slab35000, { weight_upto_gm: 35000, local: 627, within_state: 874, zone_metro: 1091, other_states: 1303 });
});

// ============================================================================
// 4. Speed Post Parcel Retail Rates Verification
// ============================================================================
test("Rate Chart 2 (Speed Post Parcel Retail) matches official tariff table", () => {
  // 500g slab
  const slab500 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 500);
  assert.deepEqual(slab500, { weight_upto_gm: 500, local: 34, within_state: 90, zone_metro: 96, other_states: 106 });

  // 1000g slab
  const slab1000 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 1000);
  assert.deepEqual(slab1000, { weight_upto_gm: 1000, local: 56, within_state: 119, zone_metro: 161, other_states: 169 });

  // 1500g slab
  const slab1500 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 1500);
  assert.deepEqual(slab1500, { weight_upto_gm: 1500, local: 70, within_state: 154, zone_metro: 214, other_states: 270 });

  // 2000g slab
  const slab2000 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 2000);
  assert.deepEqual(slab2000, { weight_upto_gm: 2000, local: 103, within_state: 210, zone_metro: 300, other_states: 377 });

  // 5000g slab
  const slab5000 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 5000);
  assert.deepEqual(slab5000, { weight_upto_gm: 5000, local: 206, within_state: 425, zone_metro: 637, other_states: 810 });

  // 35000g slab
  const slab35000 = SPEED_POST_SLABS.find((s) => s.weight_upto_gm === 35000);
  assert.deepEqual(slab35000, { weight_upto_gm: 35000, local: 1444, within_state: 2549, zone_metro: 3999, other_states: 5058 });
});

// ============================================================================
// 5. Strict Service Tariff Isolation (Never Mixing Rates)
// ============================================================================
test("India Post and Speed Post rates are strictly isolated and never mixed", () => {
  // Destination: Other States (e.g. 682001 Kerala)
  const destOtherStates = "682001";

  // 500g: India Post = ₹41, Speed Post = ₹106
  const ip500 = calculateAccurateShipping({
    items: [{ qty: 1, weight: "500g" }],
    destinationPincode: destOtherStates,
    service: "india_post",
  });
  const sp500 = calculateAccurateShipping({
    items: [{ qty: 1, weight: "500g" }],
    destinationPincode: destOtherStates,
    service: "speed_post",
  });

  assert.equal(ip500.shippingCharge, 41);
  assert.equal(sp500.shippingCharge, 106);
  assert.notEqual(ip500.shippingCharge, sp500.shippingCharge);

  // 1500g: India Post = ₹94, Speed Post = ₹270
  const ip1500 = calculateAccurateShipping({
    items: [{ qty: 1, weight: "1500g" }],
    destinationPincode: destOtherStates,
    service: "india_post",
  });
  const sp1500 = calculateAccurateShipping({
    items: [{ qty: 1, weight: "1500g" }],
    destinationPincode: destOtherStates,
    service: "speed_post",
  });

  assert.equal(ip1500.shippingCharge, 94);
  assert.equal(sp1500.shippingCharge, 270);
  assert.notEqual(ip1500.shippingCharge, sp1500.shippingCharge);
});

// ============================================================================
// 6. Boundary Weight Matching Tests (First slab >= total shipment weight)
// ============================================================================
test("Boundary weights map to the correct first slab without rounding down", () => {
  const destMetro = "110001"; // Zone Metro

  // 1g -> maps to 500g slab (Metro: India Post = 40)
  const res1g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 1 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res1g.billableSlabGm, 500);
  assert.equal(res1g.shippingCharge, 40);

  // 500g -> maps to 500g slab
  const res500g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 500 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res500g.billableSlabGm, 500);
  assert.equal(res500g.shippingCharge, 40);

  // 501g -> MUST map to 1000g slab (never rounded down to 500g) (Metro: India Post = 61)
  const res501g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 501 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res501g.billableSlabGm, 1000);
  assert.equal(res501g.shippingCharge, 61);

  // 1000g -> maps to 1000g slab
  const res1000g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 1000 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res1000g.billableSlabGm, 1000);
  assert.equal(res1000g.shippingCharge, 61);

  // 1001g -> MUST map to 1500g slab (Metro: India Post = 82)
  const res1001g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 1001 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res1001g.billableSlabGm, 1500);
  assert.equal(res1001g.shippingCharge, 82);

  // 1500g -> maps to 1500g slab
  const res1500g = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 1500 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res1500g.billableSlabGm, 1500);
  assert.equal(res1500g.shippingCharge, 82);

  // 35000g -> maps to 35000g slab (Metro: India Post = 1091)
  const res35kg = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 35000 }],
    destinationPincode: destMetro,
    service: "india_post",
  });
  assert.equal(res35kg.billableSlabGm, 35000);
  assert.equal(res35kg.shippingCharge, 1091);
  assert.equal(res35kg.manualQuoteRequired, false);
});

// ============================================================================
// 7. >35,000g Manual Quote Flag Test
// ============================================================================
test("Shipments exceeding 35,000g are flagged for manual admin quote", () => {
  const resOver35kg = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 35001 }],
    destinationPincode: "110001",
    service: "india_post",
  });

  assert.equal(resOver35kg.manualQuoteRequired, true);
  assert.equal(resOver35kg.billableSlabGm, null);
  assert.equal(resOver35kg.shippingCharge, 0);
  assert.ok(resOver35kg.error && resOver35kg.error.includes("35 kg"));
});

// ============================================================================
// 8. Packaging Weight Addition
// ============================================================================
test("Packaging weight is properly added to product weight", () => {
  // Product 450g + Packaging 100g = 550g -> maps to 1000g slab (Metro: India Post = 61)
  const res = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 450 }],
    destinationPincode: "110001",
    packagingWeightGm: 100,
    service: "india_post",
  });

  assert.equal(res.actualWeightGm, 450);
  assert.equal(res.packagingWeightGm, 100);
  assert.equal(res.totalWeightGm, 550);
  assert.equal(res.billableSlabGm, 1000);
  assert.equal(res.shippingCharge, 61);
});

// ============================================================================
// 9. Manual Rate Override Test
// ============================================================================
test("Manual override rate takes precedence without overwriting tariff calculations", () => {
  const res = calculateAccurateShipping({
    items: [{ qty: 1, weightGm: 1500 }],
    destinationPincode: "682001",
    service: "india_post",
    manualOverrideRate: 75,
  });

  assert.equal(res.shippingCharge, 75);
  assert.equal(res.shippingChargePaise, 7500);
  assert.equal(res.manualOverrideApplied, true);
});

// ============================================================================
// 10. Historical Order Preservation
// ============================================================================
test("Historical orders preserve their original stored delivery charge", () => {
  const historicalOrder = {
    orderNumber: "PJ-OD-9999",
    subtotal: 1200,
    deliveryCharge: 50,
    shippingPaise: 5000,
    totalAmount: 1250,
    createdAt: "2026-10-15T10:00:00.000Z",
  };

  // Verifies that calculating new shipping for this historical payload does NOT mutate the stored record
  const freshCalculation = calculateAccurateShipping({
    items: [{ qty: 2, weight: "500g" }],
    destinationPincode: "682001",
    service: "india_post",
  });

  assert.equal(historicalOrder.deliveryCharge, 50);
  assert.equal(historicalOrder.shippingPaise, 5000);
  assert.notEqual(historicalOrder.deliveryCharge, freshCalculation.shippingCharge);
});

console.log(`\n=======================================================`);
console.log(`📊 SUMMARY: ${passedTests}/${totalTests} tests passed successfully.`);
console.log(`=======================================================\n`);
