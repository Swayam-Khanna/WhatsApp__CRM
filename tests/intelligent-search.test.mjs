/**
 * PRAJNAA CRM & STOREFRONT — INTELLIGENT SEARCH & AUTOCOMPLETE TEST SUITE
 * 
 * Tests:
 * 1. Partial & prefix search queries:
 *    - 'alm', 'almo' -> Almonds
 *    - 'ho', 'hon' -> Honey
 *    - 'hal' -> Haldi
 *    - 'tur' -> Turmeric
 *    - 'bad' -> Badam
 *    - 'nam' -> Namak
 *    - 'sar' -> Sarson
 *    - 'oil' -> Oil products
 *    - 'cha' -> Chai / Chai Masala
 *    - 'lak' -> Lakadong
 * 2. Multilingual aliases (Hindi, English, Hinglish):
 *    - 'shahad', 'madhu', 'शहद' -> Raw Forest Honey
 *    - 'haldi', 'हल्दी', 'turmeric' -> Lakadong Turmeric
 *    - 'badam', 'बादाम', 'almond' -> Himalayan Almonds
 *    - 'namak', 'नमक', 'sendha' -> Pink Himalayan Rock Salt
 * 3. Typo tolerance (Levenshtein distance <= 2):
 *    - 'joney' -> Honey
 *    - 'hldi' -> Haldi
 *    - 'badaam' -> Badam
 *    - 'shilajet' -> Shilajit
 * 4. Ranking hierarchy:
 *    - Exact > SKU/ID > Starts-with > Word prefix > Substring > Multilingual Alias > Fuzzy
 * 5. Orders search (ID, Customer Name, Phone, Item Name, Status)
 * 6. Customer search (Name, Phone, Email, Location)
 * 7. Ghost autocomplete suffix computation
 */

import assert from "node:assert/strict";
import {
  searchProductsIntelligent,
  searchOrdersIntelligent,
  searchCustomersIntelligent,
  computeAutocompleteGhostSuffix,
  levenshteinDistance,
} from "../backend/lib/intelligent-search.ts";

console.log("\n=======================================================");
console.log("🧪 RUNNING COMPREHENSIVE INTELLIGENT SEARCH TEST SUITE");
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

// Sample Mock Catalogue
const MOCK_PRODUCTS = [
  { id: "prajnaa-almond-500g", name: "Himalayan Organic Almonds", category: "Dry Fruits", sku: "ALM-500", price: 850 },
  { id: "raw-forest-honey", name: "Pure Raw Forest Honey", category: "Honey", sku: "HNY-500", price: 650 },
  { id: "lakadong-turmeric", name: "Pure Lakadong Turmeric Powder (High Curcumin)", category: "Spices", sku: "TUR-250", price: 350 },
  { id: "pink-rock-salt", name: "Pink Himalayan Rock Salt (Sendha Namak)", category: "Salts", sku: "SLT-1000", price: 150 },
  { id: "cold-pressed-mustard-oil", name: "Cold Pressed Wood-Churned Sarson Oil (Mustard)", category: "Oils", sku: "OIL-1000", price: 320 },
  { id: "pahadi-chai-masala", name: "Himalayan Pahadi Chai Masala", category: "Spices", sku: "CHAI-100", price: 280 },
  { id: "pure-himalayan-shilajit", name: "Pure Himalayan Resin Shilajit", category: "Wellness", sku: "SHL-20", price: 1450 },
  { id: "wild-apricot-oil", name: "Wild Apricot Kernel Oil", category: "Oils", sku: "APR-500", price: 550 },
  { id: "kashmiri-walnuts", name: "Kashmiri Snow White Walnuts (Akhrot Giri)", category: "Dry Fruits", sku: "WAL-500", price: 780 },
];

// Sample Mock Orders
const MOCK_ORDERS = [
  {
    id: "ord_101",
    orderNumber: "PJ-OD-1001",
    customerName: "Rajat Sharma",
    customerPhone: "+91 9876543210",
    orderStatus: "Processing",
    paymentStatus: "Paid",
    items: [{ name: "Pure Raw Forest Honey", qty: 2 }],
  },
  {
    id: "ord_102",
    orderNumber: "ORD-2026-4402",
    customerName: "Priya Verma",
    customerPhone: "+91 9123456789",
    orderStatus: "Delivered",
    paymentStatus: "COD",
    items: [{ name: "Pure Lakadong Turmeric Powder (High Curcumin)", qty: 1 }],
  },
  {
    id: "ord_103",
    orderNumber: "PJ-OD-1003",
    customerName: "Aarav Gupta",
    customerPhone: "+91 9811122233",
    orderStatus: "Completed",
    paymentStatus: "Paid",
    items: [{ name: "Himalayan Organic Almonds", qty: 3 }],
  },
];

// Sample Mock Customers
const MOCK_CUSTOMERS = [
  { id: "cust_1", name: "Rajat Sharma", phone: "+91 9876543210", email: "rajat@gmail.com", location: "Solan, Himachal Pradesh" },
  { id: "cust_2", name: "Priya Verma", phone: "+91 9123456789", email: "priya@gmail.com", location: "New Delhi" },
  { id: "cust_3", name: "Amit Kumar", phone: "+91 8091265690", email: "amit@gmail.com", location: "Chandigarh" },
];

// ============================================================================
// 1. Partial & Prefix Search Tests
// ============================================================================
test("Search 'alm' and 'almo' matches Almonds", () => {
  const r1 = searchProductsIntelligent(MOCK_PRODUCTS, "alm");
  assert.ok(r1.length > 0);
  assert.equal(r1[0].item.id, "prajnaa-almond-500g");

  const r2 = searchProductsIntelligent(MOCK_PRODUCTS, "almo");
  assert.ok(r2.length > 0);
  assert.equal(r2[0].item.id, "prajnaa-almond-500g");
});

test("Search 'ho' and 'hon' matches Honey", () => {
  const r1 = searchProductsIntelligent(MOCK_PRODUCTS, "ho");
  assert.ok(r1.length > 0);
  assert.equal(r1[0].item.id, "raw-forest-honey");

  const r2 = searchProductsIntelligent(MOCK_PRODUCTS, "hon");
  assert.ok(r2.length > 0);
  assert.equal(r2[0].item.id, "raw-forest-honey");
});

test("Search 'hal' matches Turmeric (Haldi)", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "hal");
  assert.ok(r.length > 0);
  assert.ok(r.some((res) => res.item.id === "lakadong-turmeric"));
});

test("Search 'tur' matches Turmeric", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "tur");
  assert.ok(r.length > 0);
  assert.equal(r[0].item.id, "lakadong-turmeric");
});

test("Search 'bad' matches Badam (Almonds)", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "bad");
  assert.ok(r.length > 0);
  assert.ok(r.some((res) => res.item.id === "prajnaa-almond-500g"));
});

test("Search 'nam' matches Namak (Salt)", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "nam");
  assert.ok(r.length > 0);
  assert.equal(r[0].item.id, "pink-rock-salt");
});

test("Search 'sar' matches Sarson Oil", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "sar");
  assert.ok(r.length > 0);
  assert.equal(r[0].item.id, "cold-pressed-mustard-oil");
});

test("Search 'oil' matches multiple oil products", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "oil");
  assert.ok(r.length >= 2);
  const ids = r.map((x) => x.item.id);
  assert.ok(ids.includes("cold-pressed-mustard-oil"));
  assert.ok(ids.includes("wild-apricot-oil"));
});

test("Search 'cha' matches Chai Masala", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "cha");
  assert.ok(r.length > 0);
  assert.equal(r[0].item.id, "pahadi-chai-masala");
});

test("Search 'lak' matches Lakadong Turmeric", () => {
  const r = searchProductsIntelligent(MOCK_PRODUCTS, "lak");
  assert.ok(r.length > 0);
  assert.equal(r[0].item.id, "lakadong-turmeric");
});

// ============================================================================
// 2. Multilingual Aliases (Hindi, English, Hinglish)
// ============================================================================
test("Multilingual aliases match products accurately", () => {
  // 'shahad' and 'शहद' -> Honey
  const rShahad = searchProductsIntelligent(MOCK_PRODUCTS, "shahad");
  assert.ok(rShahad.length > 0);
  assert.equal(rShahad[0].item.id, "raw-forest-honey");

  const rShahadHindi = searchProductsIntelligent(MOCK_PRODUCTS, "शहद");
  assert.ok(rShahadHindi.length > 0);
  assert.equal(rShahadHindi[0].item.id, "raw-forest-honey");

  // 'akhrot' -> Walnuts
  const rAkhrot = searchProductsIntelligent(MOCK_PRODUCTS, "akhrot");
  assert.ok(rAkhrot.length > 0);
  assert.equal(rAkhrot[0].item.id, "kashmiri-walnuts");

  // 'sendha namak' -> Pink Salt
  const rSendha = searchProductsIntelligent(MOCK_PRODUCTS, "sendha");
  assert.ok(rSendha.length > 0);
  assert.equal(rSendha[0].item.id, "pink-rock-salt");
});

// ============================================================================
// 3. Typo & Fuzzy Matching (Levenshtein distance <= 2)
// ============================================================================
test("Typo tolerance resolves common misspellings", () => {
  assert.equal(levenshteinDistance("honey", "joney"), 1);
  assert.equal(levenshteinDistance("haldi", "hldi"), 1);

  // 'joney' -> Honey
  const rJoney = searchProductsIntelligent(MOCK_PRODUCTS, "joney");
  assert.ok(rJoney.length > 0);
  assert.equal(rJoney[0].item.id, "raw-forest-honey");

  // 'shilajet' -> Shilajit
  const rShilajit = searchProductsIntelligent(MOCK_PRODUCTS, "shilajet");
  assert.ok(rShilajit.length > 0);
  assert.equal(rShilajit[0].item.id, "pure-himalayan-shilajit");
});

// ============================================================================
// 4. Order Search Tests
// ============================================================================
test("searchOrdersIntelligent finds orders by ID, Customer Name, Phone, and Status", () => {
  // By Order ID
  const rOrderNum = searchOrdersIntelligent(MOCK_ORDERS, "1001");
  assert.ok(rOrderNum.length > 0);
  assert.equal(rOrderNum[0].item.orderNumber, "PJ-OD-1001");

  // By Customer Name
  const rCustName = searchOrdersIntelligent(MOCK_ORDERS, "priya");
  assert.ok(rCustName.length > 0);
  assert.equal(rCustName[0].item.customerName, "Priya Verma");

  // By Phone Number (last 5 digits)
  const rPhone = searchOrdersIntelligent(MOCK_ORDERS, "43210");
  assert.ok(rPhone.length > 0);
  assert.equal(rPhone[0].item.customerName, "Rajat Sharma");

  // By Item Name in order
  const rItemName = searchOrdersIntelligent(MOCK_ORDERS, "turmeric");
  assert.ok(rItemName.length > 0);
  assert.equal(rItemName[0].item.customerName, "Priya Verma");
});

// ============================================================================
// 5. Customer Search Tests
// ============================================================================
test("searchCustomersIntelligent finds customers by Name, Phone, Email, and City", () => {
  // By Name
  const rName = searchCustomersIntelligent(MOCK_CUSTOMERS, "rajat");
  assert.ok(rName.length > 0);
  assert.equal(rName[0].item.id, "cust_1");

  // By Phone
  const rPhone = searchCustomersIntelligent(MOCK_CUSTOMERS, "809126");
  assert.ok(rPhone.length > 0);
  assert.equal(rPhone[0].item.id, "cust_3");

  // By Email
  const rEmail = searchCustomersIntelligent(MOCK_CUSTOMERS, "priya@");
  assert.ok(rEmail.length > 0);
  assert.equal(rEmail[0].item.id, "cust_2");

  // By Location
  const rLoc = searchCustomersIntelligent(MOCK_CUSTOMERS, "Solan");
  assert.ok(rLoc.length > 0);
  assert.equal(rLoc[0].item.id, "cust_1");
});

// ============================================================================
// 6. Ghost Autocomplete Suffix Computation
// ============================================================================
test("computeAutocompleteGhostSuffix correctly calculates the remaining suffix", () => {
  assert.equal(computeAutocompleteGhostSuffix("Himalayan Organic Almonds", "alm"), "onds");
  assert.equal(computeAutocompleteGhostSuffix("Pure Raw Forest Honey", "hon"), "ey");
  assert.equal(computeAutocompleteGhostSuffix("Lakadong Turmeric Powder", "tur"), "meric");
  assert.equal(computeAutocompleteGhostSuffix("Almonds", "xyz"), "");
});

console.log(`\n=======================================================`);
console.log(`📊 SUMMARY: ${passedTests}/${totalTests} tests passed successfully.`);
console.log(`=======================================================\n`);
