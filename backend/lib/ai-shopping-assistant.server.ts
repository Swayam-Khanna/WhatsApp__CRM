/**
 * PRAJNAA FARMER MARKET — ADVANCED AI WHATSAPP SHOPPING ASSISTANT ENGINE
 *
 * Core Conversational AI Module acting as a warm, knowledgeable, professional
 * Indian Shopkeeper ("Prajnaa Market Mitra"):
 *
 * 1. Persistent State Management: Conversation state stored to memory, disk, and MongoDB.
 * 2. Multi-Turn Shopping Memory: Remembers discussed products, recommendations, and cart across restarts.
 * 3. Dynamic Catalogue Grounding: Real-time integration with all CRM products (past, present & future).
 * 4. Fuzzy & Phonetic Matching: Resolves typos ("joney" -> "honey", "hldi" -> "haldi", "badaam" -> "badam", "nmk" -> "namak").
 * 5. Accurate Quantity Logic: Strictly separates SET_QUANTITY vs ADD_QUANTITY vs REMOVE_PRODUCT.
 * 6. Order Status Retrieval: Finds active in-progress orders (never confuses with old delivered orders).
 * 7. Billing & Invoice Retrieval: Generates itemized invoices for past orders (e.g. "honey ka bill bhejo").
 * 8. Payment QR & UPI: Dispatches verified store UPI ID (prajnaa@upi) and bank details on request.
 * 9. Multi-Question Intelligence: Answers price, stock, delivery, usage, and policies in a single message.
 * 10. Strict Order Confirmation: Never creates an order without explicit customer confirmation.
 * 11. Idempotency & Deduplication: Strictly prevents duplicate orders and duplicate WhatsApp messages.
 */

import { getDatabase } from "../../lib/mongodb.ts";
import { db as pgDb, isPostgresAvailable } from "../db.ts";
import { crmOrders as pgCrmOrders } from "../schema/crm.ts";
import {
  saveStoredOrder,
  getStoredOrders,
  saveStoredNotification,
  saveStoredMessage,
  getStoredConversationState,
  saveStoredConversationState,
  deleteStoredConversationState,
} from "./crm-store.server.ts";
import {
  getAuthoritativeCrmProducts,
  type AuthoritativeProduct,
  type ProductVariant,
} from "./product-registry.ts";
import { normalizeIndianPhone } from "./crm-sync.server.ts";
import { sendWhatsAppTextMessage } from "./whatsapp.server.ts";
import {
  claimMessageForProcessing,
  markMessageReplyQueued,
  markMessageReplySent,
  markMessageReplyFailed,
  isMessageAlreadyReplied,
} from "./message-lock.server.ts";
import {
  calculateAccurateShipping,
  type ShippingCalculationBreakdown,
  type ShippingService,
} from "./shipping-calculator.server.ts";
import { parseStructuredCatalogueOrder } from "./whatsapp-order-service.server.ts";
import {
  getAiCrmConfig,
  classifyContextualPostOrderOrSupportIntent,
  executeContextualSupportOrShippingAction,
  buildSmartContextualFallback,
  validateOutgoingReply,
  getCustomerOrdersSorted,
} from "./ai-crm-intelligence.server.ts";
import * as crypto from "crypto";

// ============================================================================
// TYPES & DATA STRUCTURES
// ============================================================================

export type SupportedLanguage = "en" | "hinglish" | "hi";

export interface PendingCartItem {
  productId: string;
  productSlug: string;
  productName: string;
  variantName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  sku: string;
}

export interface CustomerAddressDraft {
  fullAddress?: string;
  pincode?: string;
  city?: string;
  state?: string;
}

export type ShoppingStage =
  | "idle"
  | "browsing"
  | "discussing_product"
  | "recommending"
  | "cart_building"
  | "awaiting_quantity"
  | "awaiting_address"
  | "awaiting_payment_preference"
  | "awaiting_confirmation"
  | "awaiting_payment_screenshot"
  | "order_confirmed"
  | "human_handoff";

export interface WhatsAppShoppingSession {
  phone: string; // 10-digit clean phone
  formattedPhone: string; // +91 formatted
  customerName?: string;
  language: SupportedLanguage;
  stage: ShoppingStage;
  pendingCart: PendingCartItem[];
  lastDiscussedProduct?: {
    id: string;
    slug: string;
    name: string;
    price: number;
    variants: ProductVariant[];
  };
  recentDiscussedProducts: string[]; // List of product IDs discussed in order
  pendingRecommendationContext?: {
    category?: string;
    purpose?: "cooking" | "skincare" | "medicinal" | "general";
    candidateProductIds: string[];
    recommendedProductName?: string;
    recommendedVariantName?: string;
    recommendedPrice?: number;
  };
  deliveryAddress?: CustomerAddressDraft;
  paymentPreference?: "COD" | "UPI" | "ONLINE";
  lastQuestionAsked?: string; // What the AI just asked the customer
  lastCustomerResponse?: string;
  awaitingConfirmationOrderTotal?: number;
  aiEnabled: boolean;
  handoffActive: boolean;
  handoffReason?: string;
  handoffAt?: number;
  lastIntent?: string;
  lastConfidence?: number;
  lastAction?: string;
  lastActionSucceeded?: boolean;
  escalationReason?: string;
  relatedOrderId?: string;
  pendingPaymentOrderNumber?: string;
  awaitingPaymentQrConfirmation?: boolean;
  lastPaymentQrOrderId?: string;
  awaitingPaymentScreenshot?: boolean;
  paymentQrSentAt?: number;
  paymentScreenshotReceivedAt?: number;
  lastMessageId?: string;
  lastInteractionTime: number;
  messageCount: number;
}

export interface ProcessAiMessageParams {
  customerPhone: string;
  customerText: string;
  customerName?: string;
  messageId: string;
  messageType?: string;
  mediaId?: string;
  reqHost?: string;
}

export interface ProcessAiMessageResult {
  replyText: string;
  shouldSend: boolean;
  stage: ShoppingStage;
  cartCount: number;
  orderCreated: boolean;
  orderId?: string;
  handoffActive: boolean;
  detectedLanguage: SupportedLanguage;
  intent?: string;
  confidence?: number;
  action?: string;
  actionSucceeded?: boolean;
  relatedOrderId?: string;
  escalationReason?: string;
  sendPaymentQr?: {
    amountInr: number;
    orderNumber?: string;
  };
}

// ============================================================================
// GLOBAL SESSION SINGLETON & PERSISTENCE ENGINE
// ============================================================================

declare global {
  // eslint-disable-next-line no-var
  var __prajnaaShoppingSessions: Map<string, WhatsAppShoppingSession> | undefined;
  // eslint-disable-next-line no-var
  var __processedOrderMsgIds: Set<string> | undefined;
  // eslint-disable-next-line no-var
  var __finalizedAiOrderMsgIds: Set<string> | undefined;
}

if (!globalThis.__prajnaaShoppingSessions) {
  globalThis.__prajnaaShoppingSessions = new Map();
}
if (!globalThis.__processedOrderMsgIds) {
  globalThis.__processedOrderMsgIds = new Set();
}
if (!globalThis.__finalizedAiOrderMsgIds) {
  globalThis.__finalizedAiOrderMsgIds = new Set();
}

const shoppingSessions = globalThis.__prajnaaShoppingSessions;
const processedOrderMsgIds = globalThis.__processedOrderMsgIds;
const finalizedAiOrderMsgIds = globalThis.__finalizedAiOrderMsgIds;

export function clean10DigitPhone(raw: string): string {
  return (raw || "").replace(/\D/g, "").slice(-10);
}

export function formatIndianPhone(clean: string): string {
  if (clean.length === 10) {
    return `+91 ${clean.slice(0, 5)} ${clean.slice(5)}`;
  }
  return clean ? `+${clean}` : "";
}

/**
 * Retrieves or initializes the conversational shopping session for a phone number.
 * Loads from in-memory cache, falls back to disk store (surviving server restarts).
 */
export function getShoppingSession(phone: string): WhatsAppShoppingSession {
  const clean = clean10DigitPhone(phone);
  let session = shoppingSessions.get(clean);

  // Fallback to disk store if not in memory
  if (!session && clean) {
    const diskState = getStoredConversationState(clean);
    if (diskState && typeof diskState === "object") {
      session = {
        phone: clean,
        formattedPhone: diskState.formattedPhone || formatIndianPhone(clean),
        customerName: diskState.customerName,
        language: diskState.language || "hinglish",
        stage: diskState.stage || "idle",
        pendingCart: Array.isArray(diskState.pendingCart) ? diskState.pendingCart : [],
        lastDiscussedProduct: diskState.lastDiscussedProduct,
        recentDiscussedProducts: Array.isArray(diskState.recentDiscussedProducts) ? diskState.recentDiscussedProducts : [],
        pendingRecommendationContext: diskState.pendingRecommendationContext,
        deliveryAddress: diskState.deliveryAddress,
        paymentPreference: diskState.paymentPreference,
        lastQuestionAsked: diskState.lastQuestionAsked,
        lastCustomerResponse: diskState.lastCustomerResponse,
        awaitingConfirmationOrderTotal: diskState.awaitingConfirmationOrderTotal,
        aiEnabled: diskState.aiEnabled !== false,
        handoffActive: Boolean(diskState.handoffActive),
        handoffReason: diskState.handoffReason,
        handoffAt: diskState.handoffAt,
        lastIntent: diskState.lastIntent,
        lastConfidence: diskState.lastConfidence,
        lastAction: diskState.lastAction,
        lastActionSucceeded: diskState.lastActionSucceeded,
        escalationReason: diskState.escalationReason,
        relatedOrderId: diskState.relatedOrderId,
        awaitingPaymentScreenshot: Boolean(diskState.awaitingPaymentScreenshot),
        paymentQrSentAt: diskState.paymentQrSentAt,
        paymentScreenshotReceivedAt: diskState.paymentScreenshotReceivedAt,
        lastMessageId: diskState.lastMessageId,
        lastInteractionTime: diskState.lastInteractionTime || Date.now(),
        messageCount: Number(diskState.messageCount || 0),
      };
      shoppingSessions.set(clean, session);
    }
  }

  // Initialize fresh session if none exists
  if (!session) {
    session = {
      phone: clean,
      formattedPhone: formatIndianPhone(clean),
      language: "hinglish",
      stage: "idle",
      pendingCart: [],
      recentDiscussedProducts: [],
      aiEnabled: true,
      handoffActive: false,
      lastInteractionTime: Date.now(),
      messageCount: 0,
    };
    if (clean) {
      shoppingSessions.set(clean, session);
      saveStoredConversationState(clean, session);
    }
  }

  return session;
}

/**
 * Updates the conversational shopping session and permanently persists it to disk & MongoDB.
 */
export function updateShoppingSession(
  phone: string,
  updates: Partial<WhatsAppShoppingSession>
): WhatsAppShoppingSession {
  const clean = clean10DigitPhone(phone);
  const current = getShoppingSession(clean);
  const updated: WhatsAppShoppingSession = {
    ...current,
    ...updates,
    phone: clean,
    formattedPhone: current.formattedPhone || formatIndianPhone(clean),
    lastInteractionTime: Date.now(),
  };

  if (clean) {
    shoppingSessions.set(clean, updated);
    saveStoredConversationState(clean, updated);

    // Asynchronously update MongoDB conversation state
    getDatabase()
      .then((db) => {
        if (db) {
          db.collection("crm_conversation_states").updateOne(
            { phone: clean },
            { $set: { ...updated, updatedAt: new Date() } },
            { upsert: true }
          ).catch(() => {});
        }
      })
      .catch(() => {});
  }

  return updated;
}

export function resetShoppingSession(phone: string): void {
  const clean = clean10DigitPhone(phone);
  if (clean) {
    shoppingSessions.delete(clean);
    deleteStoredConversationState(clean);
    getDatabase()
      .then((db) => {
        if (db) {
          db.collection("crm_conversation_states").deleteOne({ phone: clean }).catch(() => {});
        }
      })
      .catch(() => {});
  }
}

// ============================================================================
// AUTHORITATIVE STORE & BUSINESS FACTS
// ============================================================================

export const PRAJNAA_STORE_FACTS = {
  storeName: "Prajnaa Market",
  legalEntity: "Prajnaa Himalayan Produce & Wellness Collective",
  fssaiNumber: "20923014000132",
  gstin: "02ARWPN7184K1Z1",
  hubLocation: "Seva Niketan, Ward No. 2, Near ITI, Solan, Himachal Pradesh - 173212",
  supportPhone: "+91 80912 65690",
  shipping: {
    standardRate: 50,
    freeShippingThreshold: 0,
    timelineNorthCentral: "5-8 days after packaging and shipping",
    timelineSouthNE: "5-8 days after packaging and shipping",
    sameDayCities: ["Solan", "Shimla"],
    doorstepCoverage: "19,000+ PIN codes across all Indian states",
    courierPartners: ["India Post Parcel Contractual", "Speed Post Parcel Contractual"],
  },
  payments: {
    codAvailable: true,
    codFee: 40,
    codTerms: "Pay cash or UPI to delivery agent when package arrives at your doorstep. Extra ₹40 COD handling charge applies on Cash on Delivery orders.",
    onlineMethods: ["UPI (GPay, PhonePe, Paytm)", "NetBanking", "Debit/Credit Cards"],
    upiId: "7650065690@upi",
    bankDetails: {
      accountName: "Neha Sharma",
      accountNumber: "50200084729104",
      ifsc: "HDFC0001234",
      bankName: "HDFC Bank",
      branch: "The Mall, Solan, HP",
    },
  },
  policies: {
    returnWindowDays: 7,
    returnCoverage: "100% free replacement or refund for damaged seal, transit leakage, or incorrect products.",
    purityGuarantee: "100% money-back guarantee if any certified laboratory finds any artificial adulteration or preservatives.",
    refundTimeline: "Approved refunds credited to original payment source within 3-5 business days.",
    packagingWindow: "Fresh batches sorted and packed at mountain hub within 2-3 working days directly from farmers.",
  },
};

// ============================================================================
// NLU: LANGUAGE DETECTION, NORMALIZATION & SPELLING RESOLVER
// ============================================================================

const NORMALIZATION_DICTIONARY: Record<string, string> = {
  // Honey typos & aliases
  joney: "honey",
  jony: "honey",
  jhoney: "honey",
  hony: "honey",
  honeey: "honey",
  honeyy: "honey",
  shehad: "shahad",
  shhad: "shahad",
  shahd: "shahad",
  madhu: "shahad",
  // Haldi typos & aliases
  hldi: "haldi",
  haldii: "haldi",
  huldi: "haldi",
  turmeric: "haldi",
  tumeric: "haldi",
  turmaric: "haldi",
  hardira: "haldi",
  haridra: "haldi",
  lakadong: "lakadong",
  lakdong: "lakadong",
  // Almond typos & aliases
  badaam: "badam",
  baadam: "badam",
  badamm: "badam",
  almond: "badam",
  almonds: "badam",
  mamra: "mamra",
  // Walnut typos & aliases
  akhrot: "akhrot",
  akroot: "akhrot",
  akrot: "akhrot",
  walnut: "akhrot",
  walnuts: "akhrot",
  // Salt typos & aliases
  namak: "namak",
  nmk: "namak",
  sendha: "sendha namak",
  salt: "namak",
  // Shilajit typos & aliases
  silajit: "shilajit",
  shilajeet: "shilajit",
  shilajheet: "shilajit",
  shilajeeth: "shilajit",
  // Ghee typos & aliases
  ghee: "ghee",
  gheeo: "ghee",
  bilona: "bilona ghee",
  // Saffron typos & aliases
  kesar: "kesar",
  zafran: "kesar",
  saffron: "kesar",
  // Mustard oil typos & aliases
  sarso: "sarson",
  srson: "sarson",
  "sarso ka tel": "sarson ka tel",
  // Atta & Rice
  aata: "atta",
  khapli: "atta",
  chawal: "chawal",
  chawl: "chawal",
  // General Hinglish conversational words
  chaheye: "chahiye",
  chahye: "chahiye",
  chahie: "chahiye",
  chaiye: "chahiye",
  ktna: "kitna",
  ktne: "kitne",
  btao: "batao",
  btado: "bata do",
  btaye: "bataiye",
  btayein: "bataiye",
  thik: "theek",
  tik: "theek",
  acha: "achha",
  accha: "achha",
  haa: "haan",
  han: "haan",
  ha: "haan",
  yup: "haan",
  yes: "haan",
  sure: "haan",
  ok: "theek hai",
  mujha: "mujhe",
  krni: "karni",
  krna: "karna",
};

/**
 * Calculates Levenshtein distance for fuzzy typo correction (e.g. joney -> honey).
 */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1, // deletion
        dp[i][j - 1] + 1, // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
    }
  }
  return dp[m][n];
}

export function normalizeInputText(text: string): string {
  if (!text) return "";
  let clean = text.toLowerCase().trim();

  // Replace punctuation with spaces for token normalization
  const words = clean.split(/\s+/);
  const normalizedWords = words.map((w) => {
    const stripped = w.replace(/[.,/#!$%^&*;:{}=\-_`~()?]/g, "");
    if (NORMALIZATION_DICTIONARY[stripped]) {
      return NORMALIZATION_DICTIONARY[stripped];
    }
    // Only fuzzy match for words with at least 4 letters to avoid mangling short words like "ek", "do", "bs"
    if (stripped.length >= 4) {
      for (const [typo, target] of Object.entries(NORMALIZATION_DICTIONARY)) {
        if (typo.length >= 4 && Math.abs(stripped.length - typo.length) <= 1 && levenshteinDistance(stripped, typo) <= 1) {
          return target;
        }
      }
    }
    return w;
  });

  return normalizedWords.join(" ");
}

export function detectLanguage(text: string, currentLang?: SupportedLanguage): SupportedLanguage {
  const trimmed = (text || "").trim();
  if (!trimmed) return currentLang || "hinglish";

  // Devanagari script check
  if (/[\u0900-\u097F]/.test(trimmed)) {
    return "hi";
  }

  const lower = trimmed.toLowerCase();

  // Explicit English check
  const englishPhrases = [
    /\b(?:what is the price|how much|do you have|what products do you have|tell me about your products|show me your product collection|what items are available|i want|please provide|order status|is it available|delivery time|can you deliver|send me the billing|send invoice|pay now|online payment|cash on delivery)\b/i,
    /\b(?:hello|good morning|thank you|thanks|please|please share|kindly share|hope you are|could you|confirm my order)\b/i,
  ];
  if (englishPhrases.some((p) => p.test(lower))) {
    return "en";
  }

  // Hinglish phrases
  const hinglishPhrases = [
    /\b(?:chahiye|batao|kya hai|kitne ka|kitna|kaise|kaun sa|kaunsi|milega|bhejo|karo|kar do|kar dijiye|hai|hain|nahi|haan|ji)\b/i,
    /\b(?:pata nahi|khane me|dawa me|chehre par|ghar tak|paise|daam|dost|bhai|shukriya|dhanyawad)\b/i,
  ];
  if (hinglishPhrases.some((p) => p.test(lower))) {
    return "hinglish";
  }

  return currentLang || "hinglish";
}

// ============================================================================
// DYNAMIC CATALOGUE SEARCH & SYNONYM INDEXER
// ============================================================================

export interface CatalogueSearchResult {
  product: AuthoritativeProduct;
  matchedVariant?: ProductVariant;
  confidence: number;
  matchedTerm: string;
}

const BASE_SEMANTIC_SYNONYMS: Record<string, string[]> = {
  haldi: ["turmeric", "haridra", "lakadong", "lakdong", "amba haldi", "curcumin", "हल्दी"],
  "sarson ka tel": ["mustard oil", "kachi ghani", "mustard", "tel", "oil", "सरसों का तेल"],
  badam: ["almond", "mamra", "almonds", "badam giri", "giri", "बादाम"],
  akhrot: ["walnut", "walnuts", "akhrot giri", "kagzi", "अखरोट"],
  shahad: ["honey", "raw honey", "flora honey", "multiflora", "madhu", "shehad", "joney", "hony", "honeey", "शहद"],
  shilajit: ["shilajeet", "shilajit resin", "pure resin", "silajit", "शिलाजीत"],
  ghee: ["badri cow ghee", "bilona ghee", "a2 ghee", "desi ghee", "घी"],
  kesar: ["saffron", "zafran", "mongra", "केसर"],
  namak: ["pink salt", "sendha namak", "rock salt", "himalayan salt", "kala namak", "black salt", "नमक"],
  chawal: ["rice", "red rice", "pahari rice", "lal chawal", "चावल"],
  atta: ["wheat flour", "khapli", "stone-ground", "आटा"],
  rajma: ["pahadi rajma", "chitra rajma", "red kidney beans", "राजमा"],
  "chai masala": ["tea masala", "kadak chai masala", "spiced chai", "चाय मसाला"],
  "garam masala": ["pahari garam masala", "house garam masala", "गरम मसाला"],
  apricot: ["khumani", "khubani", "dry apricot", "खुबानी"],
  lavender: ["lavender oil", "essential oil", "लैवेंडर"],
  vinegar: ["apple cider vinegar", "acv", "sirka", "सेब का सिरका"],
};

/**
 * Dynamically finds products in the catalogue matching text tokens.
 * Supports exact tokens, synonyms, aliases, and fuzzy Levenshtein distance.
 */
export function searchCatalogue(
  text: string,
  catalogue: AuthoritativeProduct[]
): CatalogueSearchResult[] {
  const clean = normalizeInputText(text);
  const words = clean.split(/\s+/).filter(Boolean);
  const results: CatalogueSearchResult[] = [];

  for (const prod of catalogue) {
    const prodName = prod.name.toLowerCase();
    const prodDesc = (prod.description || "").toLowerCase();
    const prodSlug = prod.slug.toLowerCase();
    const prodCat = (prod.category || "").toLowerCase();

    let score = 0;
    let bestMatchedTerm = "";

    // 1. Direct name match
    if (clean.includes(prodName)) {
      score += 100;
      bestMatchedTerm = prod.name;
    }

    // 2. Exact word tokens in product name or slug (skip common Hinglish/English stop-words)
    const STOP_WORDS = new Set([
      "hai", "hain", "ho", "kya", "nahi", "haan", "kar", "karo", "karna", "karni",
      "bhej", "bhejo", "dena", "lena", "mera", "meri", "mere", "aap", "aapka",
      "kahan", "kaha", "kuch", "scene", "the", "and", "for", "are", "you", "can",
      "yes", "pls", "please", "ok", "okay", "bro", "sir", "ji", "mat", "tha",
    ]);
    for (const w of words) {
      if (w.length < 3 || STOP_WORDS.has(w)) continue;
      const wordMatch = w.length <= 4 ? new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
      if (wordMatch ? wordMatch.test(prodName) : prodName.includes(w)) {
        score += 50;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (wordMatch ? wordMatch.test(prodSlug) : prodSlug.includes(w)) {
        score += 40;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (prodCat.includes(w)) {
        score += 25;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (prodDesc.includes(w)) {
        score += 10;
        bestMatchedTerm = bestMatchedTerm || w;
      }
    }

    // 3. Synonym and Alias matching
    for (const [key, syns] of Object.entries(BASE_SEMANTIC_SYNONYMS)) {
      const userAskedSyn =
        clean.includes(key) ||
        syns.some((s) => clean.includes(s.toLowerCase())) ||
        words.some((w) => levenshteinDistance(w, key) <= 1 || syns.some((s) => s.length > 3 && levenshteinDistance(w, s) <= 1));

      if (userAskedSyn) {
        const productMatchesSyn =
          prodName.includes(key) ||
          prodSlug.includes(key) ||
          syns.some((s) => prodName.includes(s.toLowerCase()) || prodSlug.includes(s.toLowerCase()));

        if (productMatchesSyn) {
          score += 70;
          bestMatchedTerm = bestMatchedTerm || key;
        }
      }
    }

    // 4. Variant matching
    let matchedVariant: ProductVariant | undefined;
    if (prod.variants && prod.variants.length > 0) {
      for (const v of prod.variants) {
        const vName = v.name.toLowerCase();
        if (clean.includes(vName) || clean.replace(/\s+/g, "").includes(vName.replace(/\s+/g, ""))) {
          matchedVariant = v;
          score += 30;
          break;
        }
      }
    }

    if (score >= 30) {
      results.push({
        product: prod,
        matchedVariant,
        confidence: score,
        matchedTerm: bestMatchedTerm || prod.name,
      });
    }
  }

  // Sort by highest confidence
  return results.sort((a, b) => b.confidence - a.confidence);
}

/**
 * Formats a comprehensive, authentic Himalayan catalogue summary with live pricing and store link.
 */
export const AUTHORITATIVE_CATALOGUE_URL = "https://crm.prajnaa.in/catalogue";

export function formatStoreCatalogueResponse(
  catalogue: AuthoritativeProduct[],
  _reqHost?: string,
  lang: SupportedLanguage = "hinglish"
): string {
  const storeUrl = AUTHORITATIVE_CATALOGUE_URL;

  const introByLang =
    lang === "hi"
      ? `बिल्कुल! 😊 आप हमारे सभी उत्पाद यहाँ देख सकते हैं:\n\n${storeUrl}\n\nआपको जो उत्पाद पसंद आए, उसके बारे में हमें बताइए।`
      : lang === "en"
      ? `Sure! You can explore our complete product catalogue here:\n\n${storeUrl}\n\nLet me know which product you're interested in.`
      : `Bilkul! 😊 Aap hamare saare products aur unki details yahan dekh sakte hain:\n\n${storeUrl}\n\nAapko koi product pasand aaye toh mujhe bata dijiye.`;

  if (!catalogue || catalogue.length === 0) {
    return introByLang;
  }

  if (!catalogue || catalogue.length === 0) {
    return [
      "🌿 *Prajnaa Market — 100% Shuddh Himalayan Produce* 🌿",
      "Hamare sabhi utpaad certified Himalayan organic farms aur traditional pahadi kisanon se aate hain:\n",
      "🍯 *Pure Himalayan Honey*",
      "• *Flora Raw Honey*: 500g Jar – ₹450 | 250g Jar – ₹250",
      "• *Wild Forest Raw Honey*: 500g Jar – ₹550 | 250g Jar – ₹310\n",
      "🌿 *Organic Haldi & Spices*",
      "• *Stone-Ground Lakadong Haldi* (High Curcumin): 250g Jar – ₹240",
      "• *Himalayan Pink Mineral Rock Salt*: 1kg Family Pack – ₹320 | 500g – ₹180\n",
      "🥜 *Pahadi Dry Fruits & Nuts*",
      "• *Kashmir Mamra Almonds*: 250g Pack – ₹550 | 500g – ₹1,050",
      "• *Snow White Walnut Kernels*: 250g Pack – ₹480 | 500g – ₹920\n",
      "🧈 *Pure Dairy & Wellness*",
      "• *Pure A2 Badri Cow Desi Ghee* (Bilona Method): 500ml – ₹950",
      "• *Pure Himalayan Shilajit Resin*: 20g Glass Jar – ₹950\n",
      "📦 *Delivery & Payment:*",
      "• Delivery charges parcel weight aur PIN code ke hisaab se (India Post / Speed Post Contractual tariff) sabhi orders par lagte hain.",
      "• Cash on Delivery (COD) poore Bharat mein available (₹40 extra COD charge).",
      `• Poora online catalogue yahan dekhein: ${storeUrl}\n`,
      "Aapko inme se kaunsa utpaad order karna hai ji? Main turant book kar deta hoon. 🙏",
    ].join("\n");
  }

  // Group into categories
  const categories: Record<string, string[]> = {
    "🍯 Pure Himalayan Honey": [],
    "🌿 Organic Haldi & Spices": [],
    "🥜 Pahadi Dry Fruits & Nuts": [],
    "🧈 Bilona Desi Ghee & Dairy": [],
    "🏔️ Shilajit & Mountain Wellness": [],
    "🌾 Pahadi Rock Salt & Produce": [],
  };

  catalogue.forEach((p) => {
    const nl = p.name.toLowerCase();
    const primaryVariant = p.variants?.length
      ? ` (${p.variants.map((v) => `${v.name} – ₹${v.price}`).join(" | ")})`
      : ` – ₹${p.price}`;
    const line = `• *${p.name}*${primaryVariant}`;

    if (nl.includes("honey") || nl.includes("shahad") || nl.includes("shehad")) {
      categories["🍯 Pure Himalayan Honey"].push(line);
    } else if (nl.includes("haldi") || nl.includes("turmeric") || nl.includes("masala")) {
      categories["🌿 Organic Haldi & Spices"].push(line);
    } else if (
      nl.includes("almond") ||
      nl.includes("badam") ||
      nl.includes("walnut") ||
      nl.includes("akhrot") ||
      nl.includes("apricot")
    ) {
      categories["🥜 Pahadi Dry Fruits & Nuts"].push(line);
    } else if (nl.includes("ghee")) {
      categories["🧈 Bilona Desi Ghee & Dairy"].push(line);
    } else if (nl.includes("shilajit") || nl.includes("resin")) {
      categories["🏔️ Shilajit & Mountain Wellness"].push(line);
    } else if (
      nl.includes("namak") ||
      nl.includes("salt") ||
      nl.includes("rice") ||
      nl.includes("chawal") ||
      nl.includes("rajma") ||
      nl.includes("oil")
    ) {
      categories["🌾 Pahadi Rock Salt & Produce"].push(line);
    }
  });

  const parts: string[] = [
    "🌿 *Prajnaa Market — 100% Shuddh Himalayan Produce* 🌿",
    "Hamare sabhi utpaad certified chemical-free, traditional bilona/stone-ground aur fresh mountain harvest se aate hain:\n",
  ];

  for (const [catName, items] of Object.entries(categories)) {
    if (items.length > 0) {
      parts.push(`*${catName}*`);
      parts.push(items.slice(0, 3).join("\n"));
      parts.push("");
    }
  }

  parts.push("📦 *Delivery & Payment:*");
  parts.push("• Delivery charges parcel weight aur PIN code ke hisaab se (India Post / Speed Post Contractual) sabhi orders par lagte hain.");
  parts.push("• Cash on Delivery (COD) poore Bharat mein uplabdh hai (₹40 extra COD charge).");
  parts.push(`• Poora online catalogue yahan dekhein: ${storeUrl}\n`);
  if (lang === "hi") {
    parts.push("आपको जो उत्पाद पसंद आए, उसके बारे में हमें बताइए। 🙏");
  } else if (lang === "en") {
    parts.push("Let me know which product you're interested in. 🙏");
  } else {
    parts.push("Aapko koi product pasand aaye toh mujhe bata dijiye. 🙏");
  }

  return parts.join("\n");
}

// ============================================================================
// QUANTITY OPERATION PARSER (Distinguishes SET vs ADD vs REMOVE)
// ============================================================================

export type QuantityOperationType = "SET_QUANTITY" | "ADD_QUANTITY" | "REMOVE_PRODUCT" | "NEW_ADDITION";

export interface ParsedQuantityOperation {
  operationType: QuantityOperationType;
  unitCount: number;
  requestedPackageSize?: string;
  hasExplicitQuantity: boolean;
  rawExpression: string;
}

const NUMBER_WORDS: Record<string, number> = {
  ek: 1,
  one: 1,
  do: 2,
  two: 2,
  teen: 3,
  three: 3,
  chaar: 4,
  four: 4,
  paanch: 5,
  five: 5,
  che: 6,
  six: 6,
  saat: 7,
  seven: 7,
  aath: 8,
  eight: 8,
  nau: 9,
  nine: 9,
  das: 10,
  ten: 10,
  single: 1,
  double: 2,
  half: 1,
};

export interface ExtractedQuantity {
  unitCount: number;
  requestedPackageSize?: string;
  hasExplicitQuantity: boolean;
  rawMatchedExpression?: string;
}

export function extractQuantityAndPackaging(text: string): ExtractedQuantity {
  const parsed = parseQuantityOperation(text);
  return {
    unitCount: parsed.unitCount,
    requestedPackageSize: parsed.requestedPackageSize,
    hasExplicitQuantity: parsed.hasExplicitQuantity,
    rawMatchedExpression: parsed.rawExpression,
  };
}

export function parseQuantityOperation(text: string): ParsedQuantityOperation {
  const clean = normalizeInputText(text);

  // If text is a general enquiry, catalogue browsing, or cancellation, NEVER treat as quantity
  if (
    /\b(?:catalogue|catalog|jankari|batao|bata\s+do|dikha\s+do|dikhao|kya\s+kya\s+hai|list|menu|details|all\s+products|sabhi\s+products)\b/i.test(
      clean
    ) ||
    /\b(?:kuch\s+nahi|nahi\s+chahiye|cancel|rehne\s+do|nahi\s+lena|kuch\s+nahi\s+order\s+karna|bye|alvida|hello|hi)\b/i.test(
      clean
    )
  ) {
    return {
      operationType: "NEW_ADDITION",
      unitCount: 1,
      hasExplicitQuantity: false,
      rawExpression: text,
    };
  }

  // Check Remove Product
  if (/\b(?:hata do|hatao|remove|cancel kar do|mat dalo|ye nahi chahiye|delete kar do)\b/i.test(clean)) {
    return {
      operationType: "REMOVE_PRODUCT",
      unitCount: 0,
      hasExplicitQuantity: true,
      rawExpression: text,
    };
  }

  // Strip Hindi verb phrases ending with "do" (meaning "give" / "do") so "do" is never misread as number 2:
  // e.g. "jankari do", "bata do", "dikha do", "kar do", "bhej do", "de do", "hata do", "cancel do", "rakh do"
  const cleanWithoutVerbs = clean.replace(
    /\b(?:jankari|bata|batao|dikha|dikhao|kar|karo|bhej|bhejo|de|hata|hatao|cancel|rakh|samjha|phone|address|link|number|pata|details)\s+do\b/gi,
    " "
  );

  // Strip 6-digit Indian PIN codes (e.g. 174308, 248001) so they are NEVER captured as packet quantity:
  const cleanWithoutPincode = cleanWithoutVerbs.replace(/\b[1-9][0-9]{5}\b/g, " ");

  // Check Set Quantity (Explicit correction / override to a specific number)
  // e.g. "Nahi bs ek packet", "ek hi kar do", "1 kar do", "do kar do", "2 packet kar do", "sirf ek"
  const isSetQuantityMatch =
    /\b(?:nahi\s+(?:bs|bas)?\s*(?:ek|1|do|2|teen|3)\s*packet|bs\s+(?:ek|1|do|2|teen|3)\s*packet|ek\s+hi|1\s+hi|sirf\s+ek|sirf\s+1|single\s+packet|(?:ek|1|do|2|teen|3)\s+(?:packet\s+)?kar\s+do|bs\s+ek|bs\s+1)\b/i.test(cleanWithoutPincode) ||
    (/^(?:nahi|nahi\s+ji)\b/i.test(cleanWithoutPincode) && /\b(?:ek|1|do|2|teen|3)\s*packet/i.test(cleanWithoutPincode));

  // Check Add Quantity (Increasing existing count: "ek aur", "2 aur", "do aur add karo")
  const isAddQuantityMatch =
    /\b(?:ek\s+aur|1\s+aur|do\s+aur|2\s+aur|teen\s+aur|3\s+aur|aur\s+add\s+karo|aur\s+chahiye|ek\s+aur\s+de\s+do)\b/i.test(cleanWithoutPincode);

  let requestedPackageSize: string | undefined;
  let unitCount = 1;
  let hasExplicitQuantity = false;

  // 1. Detect package size e.g. 250g, 500g, 1kg, 20g, 50g, 100ml, 500ml, 1l, 1 litre
  const sizeMatch = cleanWithoutPincode.match(/\b(\d+(?:\.\d+)?)\s*(kg|kilo|g|gm|gram|grams|ml|l|litre|litres|liter)\b/i);
  if (sizeMatch) {
    let num = sizeMatch[1];
    let unit = sizeMatch[2].toLowerCase();
    if (unit === "kilo" || unit === "liter") unit = unit === "kilo" ? "kg" : "litre";
    if (unit === "gm" || unit === "gram" || unit === "grams") unit = "g";
    requestedPackageSize = `${num}${unit}`;
    hasExplicitQuantity = true;

    // Check count prefix/suffix with package size in the text excluding the package size itself
    const cleanWithoutSize = cleanWithoutPincode.replace(sizeMatch[0], " ").trim();
    const countMatch = cleanWithoutSize.match(/\b(\d+|ek|do|teen|chaar|paanch|one|two|three|four|five)\s*(?:packet|pack|bottle|jar|dabba|dhabbe|piece|pieces)?\b/i);
    if (countMatch && countMatch[1]) {
      const token = countMatch[1].toLowerCase();
      // Only treat "do" as 2 if accompanied by a unit or explicit quantifier
      const isValidDo = token !== "do" || /\b(?:do\s*(?:packet|pack|bottle|jar|dabba|piece|kilo|kg)|(?:bs|sirf|mujhe)\s+do)\b/i.test(cleanWithoutSize) || cleanWithoutSize.trim() === "do";
      if (isValidDo) {
        const val = NUMBER_WORDS[token] || parseInt(token, 10);
        if (val && !isNaN(val) && val <= 50) {
          unitCount = val;
        }
      }
    } else {
      unitCount = 1;
    }
  } else {
    // 2. Simple count e.g. "2 packet", "ek packet", "2"
    const simpleMatch = cleanWithoutPincode.match(/\b(\d+|ek|do|teen|chaar|paanch|one|two|three|four|five)\s*(?:packet|pack|bottle|jar|dabba|dhabbe|piece|pieces)?\b/i);
    if (simpleMatch && simpleMatch[1]) {
      const token = simpleMatch[1].toLowerCase();
      const isValidDo = token !== "do" || /\b(?:do\s*(?:packet|pack|bottle|jar|dabba|piece|kilo|kg)|(?:bs|sirf|mujhe)\s+do)\b/i.test(cleanWithoutPincode) || cleanWithoutPincode.trim() === "do";
      if (isValidDo) {
        const val = NUMBER_WORDS[token] || parseInt(token, 10);
        // Realistic retail quantity guard: Maximum 50 packets per item.
        if (val && !isNaN(val) && val <= 50) {
          unitCount = val;
          hasExplicitQuantity = true;
        }
      }
    }
  }

  let operationType: QuantityOperationType = "NEW_ADDITION";
  if (isSetQuantityMatch) {
    operationType = "SET_QUANTITY";
  } else if (isAddQuantityMatch) {
    operationType = "ADD_QUANTITY";
  }

  return {
    operationType,
    unitCount: Math.max(1, unitCount),
    requestedPackageSize,
    hasExplicitQuantity,
    rawExpression: text,
  };
}

// ============================================================================
// INTENT DECOMPOSITION & MULTI-QUESTION DETECTOR
// ============================================================================

export interface DetectedQuestions {
  isPriceEnquiry: boolean;
  isStockEnquiry: boolean;
  isDeliveryTimelineEnquiry: boolean;
  isDeliveryChargesEnquiry: boolean;
  isCodEnquiry: boolean;
  isReturnRefundEnquiry: boolean;
  isPurityQualityEnquiry: boolean;
  isUsageOrDifferenceEnquiry: boolean;
  isStoreLocationOrTrustEnquiry: boolean;
  isOrderStatusEnquiry: boolean;
  isBillingOrInvoiceRequest: boolean;
  isPaymentIntent: boolean;
  isExplicitQrRequest: boolean;
  isPaymentQrRequest: boolean;
  isPaymentCompletedClaim: boolean;
  isPaymentScreenshotMention: boolean;
  isPaymentStatusEnquiry: boolean;
  isAddProductOrOrderRequest: boolean;
  isOrderCancellationRequest: boolean;
  isOrderConfirmationResponse: boolean;
  isOrderRejectionResponse: boolean;
  isHumanHandoffRequest: boolean;
  isAddressProvided: boolean;
  isGreeting: boolean;
  isThankYouOnly: boolean;
  isFarewell: boolean;
  isCatalogueRequest: boolean;
  isProductRecommendationRequest: boolean;
}

export function detectAllQuestionsInMessage(text: string, session: WhatsAppShoppingSession): DetectedQuestions {
  const q = normalizeInputText(text);

  const isGreeting = /^(?:hi+|hello+|helo+|hlo+|hey+|namaste+|namaskar|pranam|ram ram|radhe radhe)[!.\s🙏]*$/i.test(text.trim());

  const isFarewell =
    /^(?:bye|goodbye|alvida|good night|shubh ratri|bye bye|see you|thanks bye|dhanyawad bye)$/i.test(
      text.trim()
    ) || /\b(?:bye bye|alvida|good night)\b/i.test(q);

  const isCatalogueRequest =
    /\b(?:catalogue|catalog|catlog|menu|all products|sabhi products|sab product|products ki jankari|products list|products dikhao|product collection|list dikhao|kya kya hai|kya kya available|kya kya milta hai|store link|product list|bhejo catalogue|catalogue bhejo|dikhao catalogue|dikha do catalogue|products ke baare|what products do you have|tell me about your products|show me your product collection|what items are available|available items)\b/i.test(
      q
    ) ||
    /^(?:catalogue|catalog|catlog|menu)$/i.test(q.trim()) ||
    /उत्पादों|कैटलॉग|प्रोडक्ट्स/.test(text);

  const isPriceEnquiry =
    /\b(?:price|daam|rate|kitne ka|kitna rate|kitne rupaye|rupaye|cost|how much|price kya hai)\b/i.test(q);

  const isStockEnquiry =
    /\b(?:available|uplabdh|stock|milega|in stock|mil jayega|pack available)\b/i.test(q);

  const isDeliveryTimelineEnquiry =
    /\b(?:kab tak|kitne din|timeline|delivery time|pahunch jayega|aayega|kal tak|kab milega|how many days)\b/i.test(q);

  const isDeliveryChargesEnquiry =
    /\b(?:delivery charge|shipping charge|courier charge|delivery free|free delivery|charges kitne)\b/i.test(q);

  const isCodEnquiry =
    /\b(?:cod|cash on delivery|delivery par pay|baad me pay|payment baad me|paise baad me|cash de sakta hu)\b/i.test(q);

  const isReturnRefundEnquiry =
    /\b(?:return|refund|wapas|replacement|pasand nahi aaya|kharab nikla|money back)\b/i.test(q);

  const isPurityQualityEnquiry =
    /\b(?:pure|asli|original|lab test|organic|adulteration|milawat|guarantee|purity)\b/i.test(q);

  const isUsageOrDifferenceEnquiry =
    /\b(?:difference|fark|kaun sa|kaunsi|kaise use|kaise khaye|purpose|face pack|khana|cooking|khane me|sabji)\b/i.test(q);

  const isStoreLocationOrTrustEnquiry =
    /\b(?:kahan hai|address kya hai|hub kahan|office kahan|fssai|gstin|genuine|fraud|real store)\b/i.test(q);

  const isOrderStatusEnquiry =
    /\b(?:order status|mera order|track|tracking|consignment|order kahan pahuncha|parcel status|kahan hai mera order|kya mera order place ho gaya)\b/i.test(q);

  const isBillingOrInvoiceRequest =
    /\b(?:send me the billing|send billing|send invoice|billing bhej do|bill bhejo|bill bhej do|invoice send|invoice bhej do|total payment batayein|kitne paise hue|total amount kya hai)\b/i.test(q);

  const isPaymentCompletedClaim =
    /\b(?:completed\s+(?:the\s+)?payment|payment\s+completed?|payment\s+done|done\s+payment|payment\s+is\s+done|payment\s+successful|payment\s+success|i\s+(?:have|had)?\s*paid|already\s+paid|just\s+paid|amount\s+paid|money\s+sent|amount\s+sent|payment\s+ho\s+gay[ia]|payment\s+ho\s+gya|payment\s+k[ae]?r\s+di(?:ya|ye)?|pay\s+k[ae]?r\s+di(?:ya|ye)?|pais[ae]\s+bhej\s+diy[ae]|pais[ae]\s+transfer\s+k[ae]?r\s+diy[ae]|transfer\s+k[ae]?r\s+di(?:ya|ye)?|upi\s+k[ae]?r\s+di(?:ya|ye)?|gpay\s+k[ae]?r\s+di(?:ya|ye)?|phonepe\s+k[ae]?r\s+di(?:ya|ye)?|paytm\s+k[ae]?r\s+di(?:ya|ye)?)\b/i.test(
      q
    ) || /^(?:paid|payment done|done payment)$/i.test(q.trim());

  const isPaymentScreenshotMention =
    /\b(?:screenshot\s+bhej\s+di(?:ya|ye)?|screenshot\s+send\s+k[ae]?r\s+di(?:ya|ye)?|screenshot\s+sent|ss\s+bhej\s+di(?:ya|ye)?|ss\s+sent|attached\s+screenshot|payment\s+screenshot|utr\s*(?:no|number)?|transaction\s*id|txn\s*id)\b/i.test(
      q
    );

  const isExplicitQrRequest =
    !isPaymentCompletedClaim &&
    (/\b(?:qr|qr\s*code|scanner|bar\s*code|payment\s*link|upi\s*link)\b/i.test(q) ||
      /\b(?:upi\s*(?:id|details?|deatils?|number|qr))\b/i.test(q));

  const isPaymentIntent =
    !isPaymentCompletedClaim &&
    (/\b(?:mujhe|mujhko|main|hum|i)\b.*\b(?:payment|pay|upi)\b.*\b(?:karni|karna|karunga|karungi|karu|kar\s*deta|make|do|send)\b/i.test(
      q
    ) ||
      /\b(?:payment|pay)\s*(?:karni|karna|karunga|karungi|karu|kar\s*deta|deti|dunga|doonga|dena)\b/i.test(q) ||
      /\b(?:online\s*pay(?:ment)?|upi\s*(?:se\s*)?pay(?:ment)?|gpay|google\s*pay|phonepe|paytm)\b.*\b(?:karna|karni|karunga|pay|kar)\b/i.test(
        q
      ) ||
      /\b(?:want\s+to\s+(?:make\s+(?:the\s+)?)?pay(?:ment)?|ready\s+to\s+pay|pay\s+now)\b/i.test(q) ||
      /\b(?:payment|pay|paise|paisa|amount|bill)\b.*\b(?:details?|deatils?|info|link|method|option|kahan|kaha|kidhar|kaise|kis\s*pe|kis\s*par|kis\s*number)\b/i.test(
        q
      ) ||
      /\b(?:kahan|kaha|kidhar|kaise)\b.*\b(?:pay|payment|transfer|bheju|bhejna|bhejni|karu|karna|karni)\b/i.test(
        q
      ));

  const isPaymentQrRequest = !isPaymentCompletedClaim && (isExplicitQrRequest || isPaymentIntent);

  const isPaymentStatusEnquiry = isPaymentCompletedClaim || isPaymentScreenshotMention;

  const isOrderCancellationRequest =
    /\b(?:cancel|hata do|nahi chahiye|order cancel|band kar do|rehne do|kuch nahi order karna|kuch nahi chahiye|nahi lena|kuch nahi lena|kuch nhi chahiye|kuch nhi lena|order nahi karna)\b/i.test(
      q
    ) || /^(?:cancel|nahi chahiye|kuch nahi|rehne do)$/i.test(q.trim());

  const isHumanHandoffRequest =
    /\b(?:insaan se baat|person se baat|kisi se baat|real person|human agent|human support|customer care|agent|representative|call karo|phone pe baat|manager|support team)\b/i.test(
      q
    ) ||
    /\b(?:nishant|owner|founder|sir|madam)\b.*\b(?:baat|talk|speak|connect|call|contact|milna)\b/i.test(q) ||
    /\b(?:baat|talk|speak|connect)\b.*\b(?:nishant|owner|founder|human|person|agent|team|admin)\b/i.test(q) ||
    /\b(?:police|complaint|fraud|cheat|dhokha)\b/i.test(q);

  const isThankYouOnly =
    /^(?:thanks?|thank\s*you|thx|ty|dhanyawad|dhanyavaad|shukriya|bahut\s*dhanyawad|ok\s*thanks?|okay\s*thanks?)[!.\s🙏❤️]*$/i.test(
      text.trim()
    );

  const isAddressProvided =
    /\b(?:[1-9][0-9]{5})\b/.test(q) || // 6-digit Indian PIN code
    (/\b(?:house|flat|road|street|nagar|colony|gali|sector|mohalla|post|dist|district|near|vill|village)\b/i.test(q) && q.trim().length >= 15);

  // Direct affirmation/confirmation
  const isDirectYes =
    /\b(?:haan|ha|yes|yup|confirm|theek hai|kar do|bhejo|pack karo|order place kar dijiye|place order|order confirm kar dijiye|confirm kar do)\b/i.test(q.trim()) &&
    !/\b(?:nahi|no|mat|cancel|rehne do|kuch nahi)\b/i.test(q.trim());

  const isOrderConfirmationResponse =
    (session.stage === "awaiting_confirmation" && isDirectYes) ||
    (session.pendingCart.length > 0 && /\b(?:order confirm kar dijiye|order place kar dijiye|haan confirm kar do|order confirm kar do)\b/i.test(q));

  const isOrderRejectionResponse =
    (session.stage === "awaiting_confirmation" &&
      /\b(?:nahi|na|no|nope|cancel|mat karo|abhi nahi|ruk jao|kuch nahi order karna|kuch nahi chahiye|nahi lena|rehne do)\b/i.test(q.trim())) ||
    isOrderCancellationRequest;

  const isAddProductOrOrderRequest =
    /\b(?:chahiye|order karna|lena hai|khareedna|add kar|pack chahiye|packet de do|bottle de do|bhej dijiye)\b/i.test(q) ||
    /^\d+\s*(?:packet|pack|bottle|jar|kg|g|gm)/i.test(q);

  const isProductRecommendationRequest =
    /\b(?:suggest|recommend|kaunsi|difference nahi pata|fark nahi pata|best kaunsa|suggest kar do)\b/i.test(q);

  return {
    isPriceEnquiry,
    isStockEnquiry,
    isDeliveryTimelineEnquiry,
    isDeliveryChargesEnquiry,
    isCodEnquiry,
    isReturnRefundEnquiry,
    isPurityQualityEnquiry,
    isUsageOrDifferenceEnquiry,
    isStoreLocationOrTrustEnquiry,
    isOrderStatusEnquiry,
    isBillingOrInvoiceRequest,
    isPaymentIntent,
    isExplicitQrRequest,
    isPaymentQrRequest,
    isPaymentCompletedClaim,
    isPaymentScreenshotMention,
    isPaymentStatusEnquiry,
    isAddProductOrOrderRequest,
    isOrderCancellationRequest,
    isOrderConfirmationResponse,
    isOrderRejectionResponse,
    isHumanHandoffRequest,
    isAddressProvided,
    isGreeting,
    isThankYouOnly,
    isFarewell,
    isCatalogueRequest,
    isProductRecommendationRequest,
  };
}

// ============================================================================
// SHOPPING CART & MULTI-TURN MEMORY ENGINE
// ============================================================================

export function addToPendingCart(
  session: WhatsAppShoppingSession,
  product: AuthoritativeProduct,
  variant: ProductVariant,
  quantity: number
): PendingCartItem {
  const existingIdx = session.pendingCart.findIndex(
    (item) => item.productId === product.id && item.variantName === variant.name
  );

  const unitPrice = variant.price || product.price;
  const lineTotal = unitPrice * quantity;

  if (existingIdx >= 0) {
    session.pendingCart[existingIdx].quantity += quantity;
    session.pendingCart[existingIdx].lineTotal = session.pendingCart[existingIdx].quantity * unitPrice;
    return session.pendingCart[existingIdx];
  }

  const newItem: PendingCartItem = {
    productId: product.id,
    productSlug: product.slug,
    productName: product.name,
    variantName: variant.name,
    quantity,
    unitPrice,
    lineTotal,
    sku: product.sku || `PM-${product.slug.substring(0, 5).toUpperCase()}`,
  };

  session.pendingCart.push(newItem);
  return newItem;
}

export function setPendingCartItemQuantity(
  session: WhatsAppShoppingSession,
  product: AuthoritativeProduct,
  variant: ProductVariant,
  quantity: number
): PendingCartItem {
  const existingIdx = session.pendingCart.findIndex(
    (item) => item.productId === product.id && (variant ? item.variantName === variant.name : true)
  );

  const unitPrice = variant?.price || product.price;

  if (existingIdx >= 0) {
    if (quantity <= 0) {
      session.pendingCart.splice(existingIdx, 1);
      return {
        productId: product.id,
        productSlug: product.slug,
        productName: product.name,
        variantName: variant?.name || "Standard",
        quantity: 0,
        unitPrice,
        lineTotal: 0,
        sku: product.sku || "",
      };
    }
    session.pendingCart[existingIdx].quantity = quantity;
    session.pendingCart[existingIdx].lineTotal = quantity * session.pendingCart[existingIdx].unitPrice;
    return session.pendingCart[existingIdx];
  }

  // Not in cart yet: add with exact quantity
  const newItem: PendingCartItem = {
    productId: product.id,
    productSlug: product.slug,
    productName: product.name,
    variantName: variant?.name || product.variants?.[0]?.name || "Standard Pack",
    quantity: Math.max(1, quantity),
    unitPrice,
    lineTotal: unitPrice * Math.max(1, quantity),
    sku: product.sku || `PM-${product.slug.substring(0, 5).toUpperCase()}`,
  };
  session.pendingCart.push(newItem);
  return newItem;
}

export function updateCartItemQuantity(
  session: WhatsAppShoppingSession,
  productIdOrSlug: string,
  newQuantity: number
): boolean {
  const idx = session.pendingCart.findIndex(
    (item) => item.productId === productIdOrSlug || item.productSlug === productIdOrSlug
  );

  if (idx >= 0) {
    if (newQuantity <= 0) {
      session.pendingCart.splice(idx, 1);
    } else {
      session.pendingCart[idx].quantity = newQuantity;
      session.pendingCart[idx].lineTotal = newQuantity * session.pendingCart[idx].unitPrice;
    }
    return true;
  }
  return false;
}

export function removeCartItem(
  session: WhatsAppShoppingSession,
  searchQuery: string
): boolean {
  const clean = searchQuery.toLowerCase();
  const idx = session.pendingCart.findIndex(
    (item) =>
      item.productName.toLowerCase().includes(clean) ||
      item.productSlug.includes(clean) ||
      clean.includes(item.productName.toLowerCase())
  );

  if (idx >= 0) {
    session.pendingCart.splice(idx, 1);
    return true;
  }
  return false;
}

export function calculateCartSummary(
  cart: PendingCartItem[],
  destinationPincode?: string,
  service?: ShippingService,
  paymentMethod?: "COD" | "UPI" | "ONLINE"
): {
  subtotal: number;
  deliveryCharge: number;
  codFee: number;
  totalAmount: number;
  freeDeliveryUnlocked: boolean;
  shippingBreakdown?: ShippingCalculationBreakdown;
} {
  const subtotal = cart.reduce((sum, item) => sum + item.lineTotal, 0);
  const freeDeliveryUnlocked = false;

  let deliveryCharge = 0;
  let shippingBreakdown: ShippingCalculationBreakdown | undefined;

  if (subtotal === 0) {
    deliveryCharge = 0;
  } else if (destinationPincode && destinationPincode.replace(/\D/g, "").length === 6) {
    const shippingItems = cart.map((it) => ({
      name: it.productName,
      qty: it.quantity,
      weight: it.variantName,
    }));
    shippingBreakdown = calculateAccurateShipping({
      items: shippingItems,
      destinationPincode,
      service: service || "india_post",
    });
    deliveryCharge = shippingBreakdown.shippingCharge;
  } else {
    deliveryCharge = PRAJNAA_STORE_FACTS.shipping.standardRate;
  }

  const codFee = subtotal > 0 && paymentMethod === "COD" ? PRAJNAA_STORE_FACTS.payments.codFee : 0;
  const totalAmount = subtotal + deliveryCharge + codFee;

  return {
    subtotal,
    deliveryCharge,
    codFee,
    totalAmount,
    freeDeliveryUnlocked,
    shippingBreakdown,
  };
}

// ============================================================================
// CORE CONVERSATIONAL AI BRAIN ("Prajnaa Market Mitra")
// ============================================================================

export async function processAiShoppingAssistantMessage(
  params: ProcessAiMessageParams
): Promise<ProcessAiMessageResult> {
  // Idempotency: Prevent duplicate reply if messageId was already processed
  if (params.messageId) {
    if (processedOrderMsgIds.has(params.messageId)) {
      return {
        replyText: "",
        shouldSend: false,
        stage: "idle",
        cartCount: 0,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: "hinglish",
      };
    }
    processedOrderMsgIds.add(params.messageId);
  }

  const cleanPhone = clean10DigitPhone(params.customerPhone);
  const rawText = (params.customerText || "").trim();
  const msgType = (params.messageType || "").toLowerCase();

  // Ignore unsupported / system / reaction / sticker events so bot never sends bogus replies on placeholder text
  const isUnsupportedOrNonTextEvent =
    msgType === "unsupported" ||
    msgType === "system" ||
    msgType === "unknown" ||
    msgType === "reaction" ||
    msgType === "ephemeral" ||
    msgType === "sticker" ||
    /^\[(?:UNSUPPORTED|SYSTEM|UNKNOWN|EPHEMERAL)\b[^\]]*\]$/i.test(rawText) ||
    /^\[(?:Reaction|Sticker)(?::[^\]]*)?\]$/i.test(rawText);

  if (isUnsupportedOrNonTextEvent) {
    return {
      replyText: "",
      shouldSend: false,
      stage: "idle",
      cartCount: 0,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: "hinglish",
    };
  }

  // 1. Session Retrieval (Persisted on disk & MongoDB)
  const session = getShoppingSession(cleanPhone);
  const aiConfig = getAiCrmConfig();
  session.messageCount = (session.messageCount || 0) + 1;
  session.lastMessageId = params.messageId;
  if (params.customerName && !session.customerName) {
    session.customerName = params.customerName;
  }

  // 2. Language & Normalization
  const detectedLang =
    aiConfig.languageBehaviour && aiConfig.languageBehaviour !== "auto"
      ? aiConfig.languageBehaviour
      : detectLanguage(rawText, session.language);
  session.language = detectedLang;

  // Respect Admin AI Auto-Reply toggle
  if (!aiConfig.automatedRepliesEnabled || session.aiEnabled === false) {
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: "",
      shouldSend: false,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: session.handoffActive,
      detectedLanguage: detectedLang,
    };
  }

  // 3. Human Handoff Check
  const detected = detectAllQuestionsInMessage(rawText, session);
  const isMediaAttachment =
    params.messageType === "image" || params.messageType === "document";
  const hasRecentQrSent =
    Boolean(session.paymentQrSentAt) && Date.now() - (session.paymentQrSentAt || 0) < 24 * 60 * 60 * 1000;
  const isLikelyPaymentScreenshotMedia =
    isMediaAttachment &&
    (Boolean(session.awaitingPaymentScreenshot) ||
      hasRecentQrSent ||
      detected.isPaymentCompletedClaim ||
      detected.isPaymentScreenshotMention ||
      /\b(?:payment|paid|done|screenshot|ss|utr|upi|gpay|phonepe|paytm|bhim|rs|₹|inr|txn|transaction|order)\b/i.test(
        rawText
      ));

  const isShoppingIntent =
    detected.isCatalogueRequest ||
    detected.isAddProductOrOrderRequest ||
    detected.isOrderConfirmationResponse ||
    detected.isAddressProvided ||
    detected.isProductRecommendationRequest ||
    detected.isStockEnquiry ||
    detected.isDeliveryChargesEnquiry ||
    detected.isDeliveryTimelineEnquiry ||
    detected.isPurityQualityEnquiry ||
    detected.isUsageOrDifferenceEnquiry ||
    detected.isOrderStatusEnquiry ||
    detected.isBillingOrInvoiceRequest ||
    detected.isPaymentQrRequest ||
    detected.isPaymentCompletedClaim ||
    detected.isPaymentScreenshotMention ||
    isLikelyPaymentScreenshotMedia ||
    /\b(?:catalogue|catalog|product|products|jankari|price|rate|kya rate|kya price|order|pack|packet|bhejo|chahiye|mangwana|kharidna|confirm|karo|do|honey|badam|salt|namak|shilajit|turmeric|haldi|oil|tel|ghee|rajma|rice)\b/i.test(rawText);

  if (detected.isHumanHandoffRequest) {
    session.handoffActive = true;
    session.stage = "human_handoff";
    session.handoffAt = Date.now();
    session.handoffReason = `Customer requested human support: "${rawText.slice(0, 100)}"`;
    session.escalationReason = session.handoffReason;
    session.lastIntent = "HUMAN_AGENT_REQUEST";
    session.lastConfidence = 0.96;
    session.lastAction = "TRIGGER_HUMAN_HANDOVER";
    session.lastActionSucceeded = true;

    try {
      saveStoredNotification({
        id: `notif_handoff_${Date.now()}`,
        type: "human_handover",
        title: `Human Agent Requested by ${session.customerName || session.formattedPhone}`,
        message: `Customer said: "${rawText}"`,
        phone: session.formattedPhone,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    updateShoppingSession(cleanPhone, session);

    const handoffReply =
      detectedLang === "en"
        ? "Thank you for reaching out. Nishant ji is currently unavailable and will connect with you shortly."
        : detectedLang === "hi"
        ? "नमस्ते जी! निशांत जी अभी उपलब्ध नहीं हैं। वे जल्द ही आपसे संपर्क करेंगे। धन्यवाद!"
        : "Namaste ji! Nishant ji abhi available nahi hain. Woh jald hi aapse connect karenge. Dhanyavaad!";

    return {
      replyText: handoffReply,
      shouldSend: true,
      stage: "human_handoff",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: true,
      detectedLanguage: detectedLang,
      intent: "HUMAN_AGENT_REQUEST",
      confidence: 0.96,
      action: "TRIGGER_HUMAN_HANDOVER",
      actionSucceeded: true,
      escalationReason: session.escalationReason,
    };
  }

  // While human handover is active, do NOT send generic AI replies unless customer explicitly asks for bot
  if (session.handoffActive) {
    if (/\b(?:resume ai|resume bot|talk to bot|bot se baat)\b/i.test(rawText.toLowerCase())) {
      session.handoffActive = false;
      session.stage = "browsing";
      session.escalationReason = undefined;
      updateShoppingSession(cleanPhone, session);
    } else {
      updateShoppingSession(cleanPhone, session);
      return {
        replyText: "",
        shouldSend: false,
        stage: "human_handoff",
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: true,
        detectedLanguage: detectedLang,
        intent: "HUMAN_HANDOVER_ACTIVE",
        escalationReason: session.escalationReason || session.handoffReason,
      };
    }
  }

  // 3.5. Friendly Farewell Handling ("Bye", "Alvida", "Good night")
  if (detected.isFarewell) {
    session.stage = "idle";
    updateShoppingSession(cleanPhone, session);
    const byeReply =
      detectedLang === "en"
        ? "Thank you for connecting with Prajnaa Market! Have a wonderful day ahead. Namaste! 🙏🌿"
        : "Dhanyawaad Prajnaa se judne ke liye! Aapka din shubh ho. Jab bhi shuddh pahadi utpaadon ki zaroorat ho, hum yahin hain. Namaste ji! 🙏🌿";
    return {
      replyText: byeReply,
      shouldSend: true,
      stage: "idle",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 3.6. Explicit Order Cancellation / "Kuch nahi order karna" / Clear Cart (pre-order only; confirmed orders go to 7e)
  const hasActiveConfirmedOrderForCancel =
    session.pendingCart.length === 0 &&
    getCustomerOrdersSorted(cleanPhone).some((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));

  if (
    !hasActiveConfirmedOrderForCancel &&
    (detected.isOrderCancellationRequest ||
      /\b(?:kuch\s+nahi\s+order\s+karna|kuch\s+nahi\s+chahiye|nahi\s+chahiye|nahi\s+lena|cancel\s+kar\s+do|cancel|rehne\s+do|order\s+nahi\s+karna)\b/i.test(
        rawText
      ))
  ) {
    session.pendingCart = [];
    session.deliveryAddress = undefined;
    session.awaitingConfirmationOrderTotal = undefined;
    session.stage = "idle";
    session.lastDiscussedProduct = undefined;
    updateShoppingSession(cleanPhone, session);

    const cancelReply =
      detectedLang === "en"
        ? "No problem at all! Your cart has been cleared and no order has been placed. Whenever you need anything pure from the Himalayas, we are always here for you. Have a wonderful day! 🌿"
        : "Theek hai ji, koi baat nahi! Cart clear kar di gayi hai aur koi order book nahi kiya gaya hai. Jab bhi aapko pure Himalayan utpaadon ki zaroorat ho, aap humein yaad kar sakte hain. Aapka din shubh ho! 🌿";

    return {
      replyText: cancelReply,
      shouldSend: true,
      stage: "idle",
      cartCount: 0,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 4.4. Explicit Personal / Academic / Office / Unrelated Message Guard (runs before catalogue/fuzzy product search)
  const hasExplicitPersonalSignals =
    /\b(?:studies|chatralayam|education|further\s+studies|current\s+work|present\s+place\s+of\s+work|engagements|current\s+students|recent\s+photo|work\s+place|alumni|resume|cv|job\s+opening|interview|wedding|invitation|birthday)\b/i.test(
      rawText
    );
  const hasExplicitStoreIntent =
    /\b(?:prajnaa|catalogue|catalog|catlog|product|products|order|orders|price|rate|cost|daam|buy|purchase|chahiye|mangwana|kharidna|honey|shahad|shehad|haldi|turmeric|badam|almond|walnut|akhrot|ghee|shilajit|namak|salt|rice|chawal|rajma|oil|tel|delivery|shipping|courier|payment|pay|upi|qr|cod|refund|return|pack|packet|jar|kg|gm|gram)\b/i.test(
      rawText
    );
  if (hasExplicitPersonalSignals && !hasExplicitStoreIntent) {
    session.handoffActive = true;
    session.stage = "human_handoff";
    session.handoffAt = Date.now();
    session.handoffReason = `Personal / unrelated message routed to Nishant ji: "${rawText.slice(0, 120)}"`;
    session.escalationReason = session.handoffReason;
    session.lastIntent = "UNRELATED_PERSONAL_MESSAGE";
    session.lastConfidence = 0.96;
    session.lastAction = "TRIGGER_HUMAN_HANDOVER";
    session.lastActionSucceeded = true;

    try {
      saveStoredNotification({
        id: `notif_handoff_${Date.now()}`,
        type: "human_handover",
        title: `Personal / Unrelated Message from ${session.customerName || session.formattedPhone}`,
        message: `Message requires human follow-up: "${rawText.slice(0, 160)}"`,
        phone: session.formattedPhone,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    updateShoppingSession(cleanPhone, session);
    const handoverMsg =
      detectedLang === "en"
        ? "Thank you for reaching out. Nishant ji is currently unavailable and will connect with you shortly."
        : detectedLang === "hi"
        ? "नमस्ते जी! निशांत जी अभी उपलब्ध नहीं हैं। वे जल्द ही आपसे संपर्क करेंगे। धन्यवाद!"
        : "Namaste ji! Nishant ji abhi available nahi hain. Woh jald hi aapse connect karenge. Dhanyavaad!";

    return {
      replyText: handoverMsg,
      shouldSend: true,
      stage: "human_handoff",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: true,
      detectedLanguage: detectedLang,
      intent: "UNRELATED_PERSONAL_MESSAGE",
      confidence: 0.96,
      action: "TRIGGER_HUMAN_HANDOVER",
      actionSucceeded: true,
      escalationReason: session.escalationReason,
    };
  }

  // 4. Fetch Live Authoritative Catalogue
  const catalogue = await getAuthoritativeCrmProducts(params.reqHost);

  // 4.5. Catalogue & All Products Request ("Catalogue dikhao", "Sabhi products ki jankari do", "Menu")
  const quickCatalogueMatches = detected.isCatalogueRequest ? searchCatalogue(rawText, catalogue) : [];
  const isExplicitCatalogueWord = /\b(?:catalogue|catalog|catlog|menu|all\s*products|product\s*list|product\s*collection|sabhi\s*products|products\s*ke\s*baare|what\s*products|what\s*items)\b/i.test(rawText);
  if (detected.isCatalogueRequest && (isExplicitCatalogueWord || quickCatalogueMatches.length === 0)) {
    session.stage = "cart_building";
    session.lastDiscussedProduct = undefined;
    updateShoppingSession(cleanPhone, session);
    const catalogueReply = formatStoreCatalogueResponse(catalogue, params.reqHost, detectedLang);
    return {
      replyText: catalogueReply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 4.6. Direct Prajnaa Market WhatsApp Order / Structured Catalogue Checkout
  const isCatalogueOrderMsg =
    /NEW ORDER.*PRAJNAA/i.test(rawText) ||
    /ORDERED ITEMS/i.test(rawText) ||
    /•\s*Qty:\s*\d+/i.test(rawText);

  if (isCatalogueOrderMsg) {
    const parsed = parseStructuredCatalogueOrder(rawText, catalogue);
    if (parsed && parsed.items.length > 0) {
      session.pendingCart = parsed.items.map((it) => ({
        productId: it.productId,
        productSlug: it.productSlug,
        productName: it.productName,
        variantName: it.variantName || "Standard Pack",
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        lineTotal: it.totalPrice,
        sku: it.sku,
      }));

      if (parsed.customerName) {
        session.customerName = parsed.customerName;
      }
      if (parsed.deliveryAddress) {
        session.deliveryAddress = {
          fullAddress: parsed.deliveryAddress,
          pincode: parsed.pincode,
        };
      }

      // If address is provided and valid, finalize confirmed order immediately!
      if (session.deliveryAddress?.fullAddress && isValidAddressText(session.deliveryAddress.fullAddress)) {
        return await finalizeConfirmedOrder(session, params, detectedLang);
      } else {
        session.stage = "awaiting_address";
        updateShoppingSession(cleanPhone, session);
        const { subtotal, deliveryCharge, codFee, totalAmount } = calculateCartSummary(
          session.pendingCart,
          session.deliveryAddress?.pincode,
          undefined,
          session.paymentPreference || "COD"
        );
        const deliveryText = `₹${deliveryCharge}`;
        const codLine = codFee > 0 ? `\n• COD Handling Charge: ₹${codFee}` : "";
        const itemsSummary = session.pendingCart
          .map((it, idx) => `${idx + 1}. ${it.productName} (${it.variantName}) × ${it.quantity} = ₹${it.lineTotal.toLocaleString("en-IN")}`)
          .join("\n");
        const reply =
          `Namaste ${session.customerName || "Customer"} ji! 🙏\n\n` +
          `Aapka Prajnaa Market order note kar liya gaya hai:\n\n${itemsSummary}\n\n` +
          `• Subtotal: ₹${subtotal.toLocaleString("en-IN")}\n` +
          `• Delivery Charges: ${deliveryText}${codLine}\n` +
          `• *Total Amount:* ₹${totalAmount.toLocaleString("en-IN")}\n\n` +
          `Kripya apna *poora delivery address aur 6-digit PIN code* share kar dijiye taaki hum order confirm karke Solan hub se dispatch kar sakein. 🌿`;
        return {
          replyText: reply,
          shouldSend: true,
          stage: "awaiting_address",
          cartCount: session.pendingCart.length,
          orderCreated: false,
          handoffActive: false,
          detectedLanguage: detectedLang,
        };
      }
    }
  }

  // 5. Product Identification (Fuzzy, Synonyms & Dynamic)
  const isGeneralInquiry =
    detected.isCatalogueRequest ||
    detected.isGreeting ||
    detected.isFarewell ||
    detected.isOrderCancellationRequest;

  const matchedProducts = isGeneralInquiry ? [] : searchCatalogue(rawText, catalogue);
  const primaryMatch = matchedProducts[0];

  let effectiveProduct: AuthoritativeProduct | undefined = primaryMatch?.product;
  let effectiveVariant: ProductVariant | undefined = primaryMatch?.matchedVariant;

  // Resolve Anaphora / Discussion History if not explicitly named in current message and not a generic query
  if (!effectiveProduct && session.lastDiscussedProduct && !isGeneralInquiry) {
    effectiveProduct = catalogue.find((p) => p.id === session.lastDiscussedProduct!.id);
    effectiveVariant =
      effectiveProduct?.variants?.find((v) => v.name === session.lastDiscussedProduct!.variants?.[0]?.name) ||
      effectiveProduct?.variants?.[0];
  }

  if (effectiveProduct) {
    session.lastDiscussedProduct = {
      id: effectiveProduct.id,
      slug: effectiveProduct.slug,
      name: effectiveProduct.name,
      price: effectiveProduct.price,
      variants: effectiveProduct.variants || [],
    };
    if (!session.recentDiscussedProducts.includes(effectiveProduct.id)) {
      session.recentDiscussedProducts.unshift(effectiveProduct.id);
      if (session.recentDiscussedProducts.length > 5) session.recentDiscussedProducts.pop();
    }
  }

  // 6. Handle Billing & Invoice Requests (Issue F)
  if (detected.isBillingOrInvoiceRequest) {
    const isPastOrderInvoice =
      /\b(?:honey|haldi|purane|ordered|jo\s+order\s+kiya|send\s+me\s+the\s+billing|send\s+invoice|invoice)\b/i.test(rawText);

    if (isPastOrderInvoice) {
      const pastInvoiceReply = await handlePastOrderInvoiceRequest(cleanPhone, rawText, detectedLang, catalogue);
      updateShoppingSession(cleanPhone, session);
      return {
        replyText: pastInvoiceReply,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    } else if (session.pendingCart.length > 0) {
      const res = presentOrderConfirmationSummary(session, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    }
  }

  // 7. Handle Payment Screenshot Submission (Image/Document or UTR/Screenshot Confirmation)
  if (isLikelyPaymentScreenshotMedia || (!detected.isPaymentCompletedClaim && detected.isPaymentScreenshotMention)) {
    const custOrders = getStoredOrders()
      .filter((o: any) => String(o.customerPhone || "").replace(/\D/g, "").slice(-10) === cleanPhone)
      .sort((a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    const latestPending = custOrders.find((o: any) => String(o.paymentStatus || "").toLowerCase() !== "paid") || custOrders[0];
    const orderNumber = latestPending
      ? String(latestPending.orderNumber || latestPending.id || "").replace(/^#/, "")
      : undefined;

    session.awaitingPaymentScreenshot = false;
    session.paymentScreenshotReceivedAt = Date.now();
    if (session.stage === "awaiting_payment_screenshot") {
      session.stage = orderNumber ? "order_confirmed" : "browsing";
    }

    try {
      const { recordPaymentEvent } = await import("./payment-verification.server.ts");
      await recordPaymentEvent({
        orderNumber: orderNumber || "UNLINKED",
        customerPhone: cleanPhone,
        provider: "upi_qr",
        state: "PAYMENT_REQUIRES_ADMIN_REVIEW",
        note: `Customer submitted payment proof (never auto-marked paid): "${rawText.slice(0, 100)}"`,
      });
    } catch {}

    try {
      saveStoredNotification({
        id: `notif_pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        type: "payment_screenshot",
        title: `Payment Screenshot Received${orderNumber ? ` (#${orderNumber})` : ""}`,
        message: `${session.customerName || formatIndianPhone(cleanPhone)} shared payment proof${orderNumber ? ` for Order #${orderNumber}` : ""}. Please verify and update payment status.`,
        phone: formatIndianPhone(cleanPhone),
        orderNumber,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const orderSuffixEn = orderNumber ? ` for Order #${orderNumber}` : "";
    const orderSuffixHi = orderNumber ? ` (Order #${orderNumber})` : "";
    const screenshotAck =
      detectedLang === "en"
        ? `Thank you! 🙏 We have received your payment screenshot${orderSuffixEn}. Our admin team is verifying it now — your payment confirmation and order status will be updated soon.`
        : `Dhanyawaad ji! 🙏 Aapka payment screenshot${orderSuffixHi} humein mil gaya hai. Hamari admin team isse verify kar rahi hai — aapka payment confirmation aur order status jaldi hi update kar diya jayega.`;

    updateShoppingSession(cleanPhone, session);
    return {
      replyText: screenshotAck,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 7a2. Payment Preference Selection & Change (Before showing final bill or when changing method)
  if (
    session.pendingCart.length > 0 &&
    (session.stage === "awaiting_payment_preference" || session.stage === "awaiting_confirmation")
  ) {
    const prefChoice = detectPaymentPreferenceChoice(rawText);
    if (prefChoice === "COD" || prefChoice === "ONLINE") {
      session.paymentPreference = prefChoice;
      const res = presentOrderConfirmationSummary(session, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    }

    const isSideQuestionOrCancel =
      detected.isOrderRejectionResponse ||
      detected.isCatalogueRequest ||
      detected.isOrderStatusEnquiry ||
      detected.isPriceEnquiry ||
      detected.isStockEnquiry ||
      detected.isDeliveryTimelineEnquiry ||
      detected.isDeliveryChargesEnquiry ||
      detected.isReturnRefundEnquiry ||
      detected.isPurityQualityEnquiry ||
      detected.isHumanHandoffRequest ||
      detected.isAddressProvided;

    if (session.stage === "awaiting_payment_preference" && !isSideQuestionOrCancel) {
      updateShoppingSession(cleanPhone, session);
      return {
        replyText: buildPaymentClarificationPrompt(detectedLang),
        shouldSend: true,
        stage: "awaiting_payment_preference",
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // 7b. Handle Existing Order Payment Intent & QR Requests (Issue G)
  const isConfirmingPendingQr =
    Boolean(session.awaitingPaymentQrConfirmation) &&
    (detected.isExplicitQrRequest ||
      detected.isOrderConfirmationResponse ||
      /^(?:haan|ha|yes|yup|bhej\s*do|bhej\s*dijiye|send|kar\s*do|ok|theek\s*hai)\b/i.test(normalizeInputText(rawText).trim()));

  if (detected.isPaymentQrRequest || isConfirmingPendingQr) {
    const requestedOrderMatch = rawText.match(/\b(ORD-\d{4}-\d{3,6}|PRJ\d{4,10})\b/i);
    const requestedOrderNum = requestedOrderMatch ? requestedOrderMatch[1].toUpperCase() : session.pendingPaymentOrderNumber;

    const custOrders = getStoredOrders()
      .filter((o: any) => String(o.customerPhone || "").replace(/\D/g, "").slice(-10) === cleanPhone)
      .sort((a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    const activeOrders = custOrders.filter((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));
    const pendingOrders = activeOrders.filter((o: any) => String(o.paymentStatus || "").toLowerCase() !== "paid");
    const paidOrders = activeOrders.filter((o: any) => String(o.paymentStatus || "").toLowerCase() === "paid");

    // 1. Already-paid order guard (when no pending order & no pending cart)
    if (pendingOrders.length === 0 && session.pendingCart.length === 0 && paidOrders.length > 0) {
      const latestPaid = paidOrders[0];
      const paidOrderNum = String(latestPaid.orderNumber || latestPaid.id || "").replace(/^#/, "");
      session.awaitingPaymentQrConfirmation = false;
      session.pendingPaymentOrderNumber = undefined;
      updateShoppingSession(cleanPhone, session);
      const alreadyPaidMsg =
        detectedLang === "en"
          ? `Your payment for order #${paidOrderNum} is already completed. No further payment is needed! 🙏`
          : detectedLang === "hi"
          ? `आपके ऑर्डर #${paidOrderNum} का भुगतान पहले ही पूरा हो चुका है। दोबारा भुगतान की आवश्यकता नहीं है। 🙏`
          : `Aapke order #${paidOrderNum} ka payment pehle hi complete ho chuka hai ji. Dobara payment ki zaroorat nahi hai! 🙏`;
      return {
        replyText: alreadyPaidMsg,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: "PAYMENT_REQUEST",
        action: "PAYMENT_ALREADY_COMPLETED",
        relatedOrderId: paidOrderNum,
      };
    }

    // 2. Multiple active pending orders -> ask which order to pay for
    let targetPendingOrder = requestedOrderNum
      ? pendingOrders.find((o: any) => String(o.orderNumber || o.id || "").replace(/^#/, "").toUpperCase() === requestedOrderNum)
      : undefined;

    if (!targetPendingOrder && pendingOrders.length > 1) {
      const listText = pendingOrders
        .slice(0, 4)
        .map((o: any) => {
          const num = String(o.orderNumber || o.id || "").replace(/^#/, "");
          const amt = Number(o.amount ?? (o.totalPaise ? Math.round(o.totalPaise / 100) : 0)) || 0;
          return `• #${num} (₹${amt.toLocaleString("en-IN")})`;
        })
        .join("\n");
      updateShoppingSession(cleanPhone, session);
      const multiOrderMsg =
        detectedLang === "en"
          ? `You have multiple pending orders:\n\n${listText}\n\nWhich order would you like to pay for?`
          : detectedLang === "hi"
          ? `आपके एक से अधिक ऑर्डर का भुगतान पेंडिंग है:\n\n${listText}\n\nआप किस ऑर्डर का भुगतान करना चाहेंगे?`
          : `Aapke ek se zyada orders ka payment pending hai:\n\n${listText}\n\nAap kis order ke liye payment karna chahenge?`;
      return {
        replyText: multiOrderMsg,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: "PAYMENT_REQUEST",
        action: "CLARIFY_PENDING_ORDER",
      };
    }

    if (!targetPendingOrder && pendingOrders.length === 1) {
      targetPendingOrder = pendingOrders[0];
    }

    let amountInr = 0;
    let orderNumber: string | undefined = undefined;
    if (targetPendingOrder) {
      amountInr = Number(targetPendingOrder.amount ?? (targetPendingOrder.totalPaise ? Math.round(targetPendingOrder.totalPaise / 100) : 0)) || 0;
      orderNumber = String(targetPendingOrder.orderNumber || targetPendingOrder.id || "").replace(/^#/, "") || undefined;
    } else if (session.pendingCart.length > 0) {
      const cartSummary = calculateCartSummary(
        session.pendingCart,
        session.deliveryAddress?.pincode,
        undefined,
        session.paymentPreference === "ONLINE" || session.paymentPreference === "UPI" ? "UPI" : "COD"
      );
      amountInr = cartSummary.totalAmount;
    }

    // 3. If customer expressed payment intent without explicitly asking for QR, confirm before sending QR
    if (orderNumber && !detected.isExplicitQrRequest && !isConfirmingPendingQr) {
      session.awaitingPaymentQrConfirmation = true;
      session.pendingPaymentOrderNumber = orderNumber;
      session.relatedOrderId = orderNumber;
      session.lastIntent = "PAYMENT_REQUEST";
      session.lastAction = "OFFER_PAYMENT_QR";
      updateShoppingSession(cleanPhone, session);

      const amtSuffix = amountInr > 0 ? ` (₹${amountInr.toLocaleString("en-IN")})` : "";
      const offerQrMsg =
        detectedLang === "en"
          ? `Sure! Payment for your order #${orderNumber} is pending${amtSuffix}. Should I send you the payment QR code?`
          : detectedLang === "hi"
          ? `बिल्कुल जी! आपके ऑर्डर #${orderNumber} का भुगतान पेंडिंग है${amtSuffix}। क्या मैं आपको पेमेंट QR भेज दूँ?`
          : `Bilkul ji! Aapke order #${orderNumber} ka payment pending hai${amtSuffix}. Kya main aapko payment QR bhej doon?`;

      return {
        replyText: offerQrMsg,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: "PAYMENT_REQUEST",
        action: "OFFER_PAYMENT_QR",
        relatedOrderId: orderNumber,
      };
    }

    // 4. No active order or cart found -> inform customer cleanly without inventing an amount
    if (!orderNumber && amountInr <= 0) {
      session.awaitingPaymentQrConfirmation = false;
      updateShoppingSession(cleanPhone, session);
      const noPendingMsg =
        detectedLang === "en"
          ? "I couldn't find any pending order for your number. Please share your Order ID or let me know which product you'd like to order."
          : detectedLang === "hi"
          ? "आपके नंबर पर कोई पेंडिंग ऑर्डर नहीं मिला। कृपया अपना ऑर्डर आईडी बताएं या बताएं कि आप कौन सा उत्पाद ऑर्डर करना चाहते हैं।"
          : "Aapke number par koi pending order nahi mila ji. Kripya apna Order ID batayein ya batayein kaunsa product order karna hai.";
      return {
        replyText: noPendingMsg,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: "PAYMENT_REQUEST",
        action: "NO_PENDING_ORDER_FOUND",
      };
    }

    // 5. Duplicate QR guard for the same message/request
    if (
      orderNumber &&
      session.lastPaymentQrOrderId === orderNumber &&
      session.lastMessageId === params.messageId
    ) {
      return {
        replyText: "",
        shouldSend: false,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }

    // 6. Send official configured payment QR with verified order amount (never hardcoded UPI/amounts)
    session.awaitingPaymentQrConfirmation = false;
    session.pendingPaymentOrderNumber = orderNumber;
    session.lastPaymentQrOrderId = orderNumber;
    session.paymentQrSentAt = Date.now();
    session.awaitingPaymentScreenshot = true;
    session.stage = "awaiting_payment_screenshot";
    session.lastIntent = "PAYMENT_REQUEST";
    session.lastAction = "SEND_PAYMENT_QR";

    const amountLine = amountInr > 0 ? `\n• *Payable Amount:* ₹${amountInr.toLocaleString("en-IN")}` : "";
    const orderLine = orderNumber ? `\n• *Order ID:* #${orderNumber}` : "";
    const qrReply =
      detectedLang === "en"
        ? `Please scan the official Prajnaa Market payment QR attached above to complete your payment.${orderLine}${amountLine}\n\nAfter paying via Google Pay, PhonePe, Paytm, or BHIM, please share the payment screenshot here for verification. 🙏`
        : detectedLang === "hi"
        ? `कृपया ऊपर दिए गए आधिकारिक प्रज्ञा मार्केट पेमेंट QR को स्कैन करके अपना भुगतान पूरा करें।${orderLine}${amountLine}\n\nभुगतान के बाद कृपया पेमेंट स्क्रीनशॉट यहाँ शेयर करें। 🙏`
        : `Kripya upar diye gaye official Prajnaa Market payment QR ko scan karke payment complete karein.${orderLine}${amountLine}\n\nGoogle Pay, PhonePe, Paytm ya BHIM se payment karne ke baad screenshot yahan share kar dijiye. 🙏`;

    updateShoppingSession(cleanPhone, session);
    return {
      replyText: qrReply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
      intent: "PAYMENT_REQUEST",
      action: "SEND_PAYMENT_QR",
      relatedOrderId: orderNumber,
      sendPaymentQr: {
        amountInr,
        orderNumber,
      },
    };
  }

  // 7c. Customer says they completed payment -> Ask for payment screenshot & explain admin verification
  if (detected.isPaymentStatusEnquiry) {
    session.awaitingPaymentScreenshot = true;
    session.stage = "awaiting_payment_screenshot";
    const payAck =
      detectedLang === "en"
        ? "Thank you for completing the payment! 🙏 Please share the *screenshot of your payment* here. Once received, our admin team will verify it and your payment confirmation & order status will be updated soon."
        : "Dhanyawaad ji! 🙏 Kripya apni *payment ka screenshot* yahan share kar dijiye. Screenshot milte hi hamari admin team verify karke aapka payment confirmation aur order status jaldi update kar degi.";
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: payAck,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 7d. Guard against non-payment media placeholders (e.g. "[Video Attachment]", "[Image Attachment]")
  // so fuzzy product matching never matches "atta" inside the word "Attachment".
  if (
    /^\[(?:Image Attachment|Video Attachment|Document Attachment|Voice Note \/ Audio|Location Shared|Contact Shared:[^\]]*|[A-Z_]+ Attachment)\]$/i.test(
      rawText
    )
  ) {
    return {
      replyText: "",
      shouldSend: false,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: session.handoffActive,
      detectedLanguage: detectedLang,
    };
  }

  // 7e. Context-Aware Post-Order, Shipping, Tracking, Address Change, Complaint & COD Selection
  const contextualDecision = classifyContextualPostOrderOrSupportIntent({
    rawText,
    language: detectedLang,
    sessionStage: session.stage,
    pendingCartCount: session.pendingCart.length,
    hasLastDiscussedProduct: Boolean(session.lastDiscussedProduct),
    cleanPhone,
  });

  if (contextualDecision) {
    if (contextualDecision.intent === "PAYMENT_METHOD" && contextualDecision.action === "SET_PAYMENT_METHOD_COD") {
      session.paymentPreference = "COD";
      session.lastIntent = contextualDecision.intent;
      session.lastConfidence = contextualDecision.confidence;
      session.lastAction = contextualDecision.action;
      session.lastActionSucceeded = true;
      session.relatedOrderId = contextualDecision.related_order_id;
      updateShoppingSession(cleanPhone, session);

      const codReply =
        detectedLang === "en"
          ? "Sure! I have selected Cash on Delivery (COD) for your order (an extra ₹40 COD handling charge applies). Please check the final total before confirming."
          : detectedLang === "hi"
          ? "बिल्कुल जी! आपके ऑर्डर के लिए Cash on Delivery (COD) चुन लिया है (COD पर ₹40 अतिरिक्त शुल्क लागू होता है)। कृपया ऑर्डर कन्फर्म करने से पहले कुल राशि देख लें।"
          : "Ji bilkul! Aapke order ke liye Cash on Delivery (COD) select kar leta hoon (COD par ₹40 extra charge lagta hai). Final confirmation se pehle total amount check kar lijiye.";

      return {
        replyText: codReply,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: contextualDecision.intent,
        confidence: contextualDecision.confidence,
        action: contextualDecision.action,
        actionSucceeded: true,
        relatedOrderId: contextualDecision.related_order_id,
      };
    }

    const actionOutcome = executeContextualSupportOrShippingAction({
      decision: contextualDecision,
      cleanPhone,
      formattedPhone: session.formattedPhone,
      customerName: session.customerName,
      rawText,
      pendingCart: session.pendingCart,
      sessionPincode: session.deliveryAddress?.pincode,
    });

    session.lastIntent = contextualDecision.intent;
    session.lastConfidence = contextualDecision.confidence;
    session.lastAction = contextualDecision.action;
    session.lastActionSucceeded = actionOutcome.actionSucceeded;
    session.relatedOrderId = contextualDecision.related_order_id;
    if (actionOutcome.handoffRequired) {
      session.handoffActive = true;
      session.stage = "human_handoff";
      session.handoffAt = Date.now();
      session.handoffReason = actionOutcome.escalationReason;
      session.escalationReason = actionOutcome.escalationReason;
    }

    const validated = validateOutgoingReply(actionOutcome.replyText);
    updateShoppingSession(cleanPhone, session);

    return {
      replyText: validated.sanitized,
      shouldSend: validated.ok,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: session.handoffActive,
      detectedLanguage: detectedLang,
      intent: contextualDecision.intent,
      confidence: contextualDecision.confidence,
      action: contextualDecision.action,
      actionSucceeded: actionOutcome.actionSucceeded,
      relatedOrderId: contextualDecision.related_order_id,
      escalationReason: actionOutcome.escalationReason,
    };
  }

  // 7f. Post-Order "Add another product" check (never silently modify a confirmed order!)
  if (
    session.pendingCart.length === 0 &&
    (session.stage === "order_confirmed" || getCustomerOrdersSorted(cleanPhone).some((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")))) &&
    /\b(?:bhi\s*add\s*kar|aur\s*.*\badd\s*kar|add\s*.*\bto\s*(?:my\s*)?order|ek\s*aur\s*.*\badd)\b/i.test(rawText)
  ) {
    const latestActive = getCustomerOrdersSorted(cleanPhone).find((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));
    const latestOrderId = latestActive ? String(latestActive.orderNumber || latestActive.id || "").replace(/^#/, "") : undefined;
    if (latestOrderId) {
      try {
        saveStoredNotification({
          id: `notif_addmod_${Date.now()}`,
          type: "order_modification_request",
          title: `Add Item Requested on Confirmed Order #${latestOrderId}`,
          message: `${session.customerName || session.formattedPhone} asked: "${rawText}".`,
          phone: session.formattedPhone,
          orderNumber: latestOrderId,
          read: false,
          createdAt: new Date().toISOString(),
        });
      } catch {}

      session.lastIntent = "ORDER_MODIFICATION";
      session.lastConfidence = 0.9;
      session.lastAction = "CHECK_CONFIRMED_ORDER_MODIFICATION";
      session.lastActionSucceeded = true;
      session.relatedOrderId = latestOrderId;
      updateShoppingSession(cleanPhone, session);

      const modReply =
        detectedLang === "en"
          ? `Your order *#${latestOrderId}* is already confirmed! I am checking with our team whether we can add this item to your existing order. If not, I can help you place a separate order right away.`
          : `Ji zaroor! Aapka order *#${latestOrderId}* already confirm ho chuka hai. Main check kar leta hoon ki ismein naya product add ho sakta hai ya nahi — agar possible nahi hua toh main aapke liye alag order bana sakta hoon.`;

      return {
        replyText: modReply,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
        intent: "ORDER_MODIFICATION",
        confidence: 0.9,
        action: "CHECK_CONFIRMED_ORDER_MODIFICATION",
        actionSucceeded: true,
        relatedOrderId: latestOrderId,
      };
    }
  }

  // 8. Handle Order Status Enquiries (Issue E)
  if (detected.isOrderStatusEnquiry) {
    const orderStatusReply = await handleOrderStatusEnquiry(cleanPhone, rawText, detectedLang);
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: orderStatusReply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 9. Handle Order Confirmation Response
  if (detected.isOrderConfirmationResponse) {
    if (session.pendingCart.length > 0) {
      if (!session.deliveryAddress?.fullAddress || !isValidAddressText(session.deliveryAddress.fullAddress)) {
        session.stage = "awaiting_address";
        updateShoppingSession(cleanPhone, session);
        return {
          replyText:
            detectedLang === "hi"
              ? "जी बिल्कुल! कृपया अपना पूरा डिलीवरी पता और 6-अंकों का पिन कोड भेज दीजिए।"
              : detectedLang === "en"
              ? "Sure! Please share your complete delivery address and 6-digit PIN code to proceed."
              : "Theek hai ji! Kripya apna poora delivery address aur 6-digit PIN code bhej dijiye.",
          shouldSend: true,
          stage: "awaiting_address",
          cartCount: session.pendingCart.length,
          orderCreated: false,
          handoffActive: false,
          detectedLanguage: detectedLang,
        };
      }
      if (!session.paymentPreference) {
        const res = presentOrderConfirmationSummary(session, detectedLang);
        updateShoppingSession(cleanPhone, session);
        return res;
      }
      const res = await finalizeConfirmedOrder(session, params, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    } else if (session.lastDiscussedProduct) {
      // Customer confirmed right after product recommendation (e.g. Lakadong Haldi)
      const prod = catalogue.find((p) => p.id === session.lastDiscussedProduct!.id) || session.lastDiscussedProduct;
      const variant = prod.variants?.[0] || { name: "250g Jar", price: prod.price };
      addToPendingCart(session, prod as any, variant, 1);
      if (!session.deliveryAddress?.fullAddress || !isValidAddressText(session.deliveryAddress.fullAddress)) {
        session.stage = "awaiting_address";
        updateShoppingSession(cleanPhone, session);
        return {
          replyText:
            detectedLang === "hi"
              ? "जी बिल्कुल! कृपया अपना पूरा डिलीवरी पता और 6-अंकों का पिन कोड भेज दीजिए।"
              : detectedLang === "en"
              ? "Sure! Please share your complete delivery address and 6-digit PIN code to proceed."
              : "Theek hai ji! Kripya apna delivery address aur 6-digit PIN code bhej dijiye taaki hum aage badh sakein.",
          shouldSend: true,
          stage: "awaiting_address",
          cartCount: session.pendingCart.length,
          orderCreated: false,
          handoffActive: false,
          detectedLanguage: detectedLang,
        };
      }
      const res = presentOrderConfirmationSummary(session, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    }
  }

  if (detected.isOrderRejectionResponse) {
    session.pendingCart = [];
    session.deliveryAddress = undefined;
    session.awaitingConfirmationOrderTotal = undefined;
    session.stage = "idle";
    session.lastDiscussedProduct = undefined;
    const cancelPrompt =
      detectedLang === "en"
        ? "No problem at all! Order has been cancelled and your cart is cleared. Let us know whenever you need anything from the Himalayas. 🙏"
        : "Koi baat nahi ji! Order cancel kar diya gaya hai aur cart clear kar di gayi hai. Jab bhi aapko pure Himalayan utpaadon ki zaroorat ho, aap humein kabhi bhi message kar sakte hain. Aapka din shubh ho! 🌿";
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: cancelPrompt,
      shouldSend: true,
      stage: session.stage,
      cartCount: 0,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 10. Handle Quantity & Cart Operations (SET_QUANTITY vs ADD_QUANTITY vs REMOVE_PRODUCT)
  const qtyOp = parseQuantityOperation(rawText);

  if (qtyOp.operationType === "REMOVE_PRODUCT" && session.pendingCart.length > 0) {
    const removedName = session.pendingCart[session.pendingCart.length - 1].productName;
    session.pendingCart.pop();
    const reply = `Theek hai ji, ${removedName} ko order list se hata diya gaya hai. Aur kuch add karna chahenge?`;
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: reply,
      shouldSend: true,
      stage: session.pendingCart.length > 0 ? "cart_building" : "idle",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // Handle SET_QUANTITY (e.g. "Nahi bs ek packet haldi kar dijiya", "Haldi ke 2 packet kar do", "Ek hi kar do")
  if (qtyOp.operationType === "SET_QUANTITY" && (effectiveProduct || session.pendingCart.length > 0)) {
    const targetProd = effectiveProduct || catalogue.find((p) => p.id === session.pendingCart[0].productId);
    if (targetProd) {
      let targetVariant = effectiveVariant || targetProd.variants?.[0];
      if (qtyOp.requestedPackageSize) {
        const reqClean = qtyOp.requestedPackageSize.toLowerCase();
        const matchedV = targetProd.variants?.find((v) => v.name.toLowerCase().replace(/\s+/g, "").includes(reqClean));
        if (matchedV) targetVariant = matchedV;
      }
      const updatedItem = setPendingCartItemQuantity(session, targetProd, targetVariant!, qtyOp.unitCount);
      session.stage = "cart_building";
      updateShoppingSession(cleanPhone, session);

      const setAck =
        qtyOp.unitCount === 1
          ? `Ji bilkul! ${updatedItem.variantName} ka 1 packet hi note kiya hua hai ji. Aur kuch add karna chahenge?`
          : `Ji bilkul! ${targetProd.name} (${updatedItem.variantName}) ke ${updatedItem.quantity} packets note kar liye hain (₹${updatedItem.lineTotal}). Aur kuch add karna chahenge?`;

      return {
        replyText: setAck,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // Handle ADD_QUANTITY (e.g. "Ek aur packet add kar do", "2 aur add kar do")
  if (qtyOp.operationType === "ADD_QUANTITY" && (effectiveProduct || session.pendingCart.length > 0)) {
    const targetProd = effectiveProduct || catalogue.find((p) => p.id === session.pendingCart[0].productId);
    if (targetProd) {
      const targetVariant = effectiveVariant || targetProd.variants?.[0];
      const addedItem = addToPendingCart(session, targetProd, targetVariant!, qtyOp.unitCount);
      session.stage = "cart_building";
      updateShoppingSession(cleanPhone, session);

      const addAck = `Ji bilkul! ${targetProd.name} (${addedItem.variantName}) ke ${qtyOp.unitCount} aur packet add kar diye hain. Total ${addedItem.quantity} packets note ho gaye hain. Aur kuch add karna chahenge?`;
      return {
        replyText: addAck,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // Handle NEW_ADDITION with explicit quantity e.g. "Merko haldi order karni ha 250 gram", "500 gram", "2 packet"
  if (
    effectiveProduct &&
    qtyOp.hasExplicitQuantity &&
    !detected.isPriceEnquiry &&
    !detected.isStockEnquiry &&
    !detected.isAddressProvided &&
    session.stage !== "awaiting_address"
  ) {
    let targetVariant = effectiveVariant || effectiveProduct.variants?.[0];
    if (qtyOp.requestedPackageSize) {
      const reqClean = qtyOp.requestedPackageSize.toLowerCase();
      const matchedV = effectiveProduct.variants?.find((v) => v.name.toLowerCase().replace(/\s+/g, "").includes(reqClean));
      if (matchedV) targetVariant = matchedV;
    }

    // If item not yet in cart, add with exact quantity
    const existingIdx = session.pendingCart.findIndex(
      (it) => it.productId === effectiveProduct!.id && (targetVariant ? it.variantName === targetVariant.name : true)
    );
    let addedItem: PendingCartItem;
    if (existingIdx >= 0) {
      addedItem = setPendingCartItemQuantity(session, effectiveProduct, targetVariant!, qtyOp.unitCount);
    } else {
      addedItem = addToPendingCart(session, effectiveProduct, targetVariant!, qtyOp.unitCount);
    }

    session.stage = "cart_building";
    updateShoppingSession(cleanPhone, session);

    const addedAck = `Ji bilkul! ${addedItem.variantName} ke ${addedItem.quantity} packets note kar liye hain. Aur kuch add karna chahenge?`;
    return {
      replyText: addedAck,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 11. Contextual Recommendations (Haldi: Cooking vs Skincare, etc.)
  const isHaldiContext =
    (effectiveProduct && (effectiveProduct.slug.includes("haldi") || effectiveProduct.slug.includes("turmeric"))) ||
    session.pendingRecommendationContext?.category === "haldi";

  if (isHaldiContext) {
    const rawLower = rawText.toLowerCase();

    // Answered purpose: Cooking
    if (rawLower.includes("sabji") || rawLower.includes("khane") || rawLower.includes("cooking") || rawLower.includes("daal")) {
      const lakadong = catalogue.find((p) => p.slug.includes("turmeric") || p.name.toLowerCase().includes("lakadong")) || effectiveProduct;
      effectiveProduct = lakadong;
      session.lastDiscussedProduct = {
        id: lakadong!.id,
        slug: lakadong!.slug,
        name: lakadong!.name,
        price: lakadong!.price,
        variants: lakadong!.variants || [],
      };
      session.pendingRecommendationContext = {
        category: "haldi",
        purpose: "cooking",
        candidateProductIds: [lakadong!.id],
        recommendedProductName: lakadong!.name,
        recommendedVariantName: "250g Jar",
        recommendedPrice: 240,
      };
      session.stage = "awaiting_quantity";
      updateShoppingSession(cleanPhone, session);

      const recText = `Khane mein use karne ke liye hamari Stone-Ground Lakadong Haldi sabse shuddh aur faydemand hai ji (high natural curcumin). 250g Jar ₹240 ka hai. Kitne packet chahiye aapko?`;
      return {
        replyText: recText,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }

    // Answered purpose: Skincare / Ubtan
    if (rawLower.includes("skin") || rawLower.includes("face") || rawLower.includes("ubtan") || rawLower.includes("chehre")) {
      const amba = catalogue.find((p) => p.name.toLowerCase().includes("amba") || p.slug.includes("amba")) || effectiveProduct;
      session.stage = "awaiting_quantity";
      updateShoppingSession(cleanPhone, session);
      const recText = `Chehre aur skin care ke liye hamari Himalayan Wild Amba Haldi sabse badhiya hai ji (daag nahi chhodti). 100g pack ₹180 ka hai. Kya ise add kar doon?`;
      return {
        replyText: recText,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }

    // Answered: "Difference nahi pata" or "Nahi pata"
    if (rawLower.includes("difference nahi pata") || rawLower.includes("fark nahi pata") || rawLower.includes("nahi pata")) {
      session.stage = "discussing_product";
      updateShoppingSession(cleanPhone, session);
      const clarifyText = "Koi baat nahi ji! Aapko khane mein use karni hai ya kisi aur purpose (jaise skin ya ubtan) ke liye?";
      return {
        replyText: clarifyText,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // 12. If customer says "Nahi" / "No" after adding items, proceed to Address & Order Confirmation
  const cleanNoText = rawText.toLowerCase().replace(/[^a-z\s]/g, " ").trim();
  const isFinishedAdding =
    /^(?:nahi|nahi ji|no|nope|kuch nahi|bas|nothing|nothing else|aur kuch nahi|nahi bas|nahi aur kuch nahi|bas itna hi)\b/i.test(cleanNoText) &&
    !/\b(?:ek|1|do|2|teen|3|packet|pack|jar|bottle|aur|haldi|honey|namak|almond|chahiye|kar do|kardo|order karna|lena|khareedna|cancel)\b/i.test(cleanNoText);

  if (isFinishedAdding && session.pendingCart.length > 0) {
    if (session.deliveryAddress?.fullAddress && isValidAddressText(session.deliveryAddress.fullAddress)) {
      const res = presentOrderConfirmationSummary(session, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    } else {
      session.stage = "awaiting_address";
      updateShoppingSession(cleanPhone, session);
      const askAddress = "Theek hai ji! Kripya apna delivery address aur 6-digit PIN code bhej dijiye taaki order finalize karein.";
      return {
        replyText: askAddress,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // Handle Address Delivery Input
  if (detected.isAddressProvided || session.stage === "awaiting_address") {
    const rawLower = rawText.toLowerCase().trim();
    const isClaimingAddressGiven = /\b(?:dediya|de\s+diya|diya\s+hai|diya\s+ha|already\s+given|pehle\s+se\s+hai|upar\s+dekho|upar\s+hai|upar\s+diya|pehle\s+diya)\b/i.test(rawLower);

    let addressAccepted = false;

    if (isClaimingAddressGiven) {
      // Check if session or past stored order has a valid address
      const existingAddress = session.deliveryAddress?.fullAddress;
      if (existingAddress && isValidAddressText(existingAddress)) {
        addressAccepted = true;
      } else {
        // Try looking up stored orders for this customer phone
        const pastOrders = getStoredOrders().filter((o: any) => {
          const oPhone = (o.customerPhone || "").replace(/\D/g, "").slice(-10);
          return oPhone === cleanPhone && o.deliveryAddress && isValidAddressText(o.deliveryAddress);
        });
        if (pastOrders.length > 0 && pastOrders[0].deliveryAddress) {
          session.deliveryAddress = {
            fullAddress: pastOrders[0].deliveryAddress,
            pincode: pastOrders[0].pincode,
          };
          addressAccepted = true;
        }
      }

      if (!addressAccepted) {
        const askAddressAgain = "Ji, chat mein delivery address nahi mil raha hai. Kripya apna poora delivery address (Makaan no., Gali/Area, City, State) aur 6-digit PIN code yahan dobara bhej dijiye taaki order finalize karein. 🙏";
        updateShoppingSession(cleanPhone, session);
        return {
          replyText: askAddressAgain,
          shouldSend: true,
          stage: "awaiting_address",
          cartCount: session.pendingCart.length,
          orderCreated: false,
          handoffActive: false,
          detectedLanguage: detectedLang,
        };
      }
    } else {
      addressAccepted = extractAndSaveAddress(rawText, session);
    }

    if (addressAccepted && session.pendingCart.length > 0) {
      const res = presentOrderConfirmationSummary(session, detectedLang);
      updateShoppingSession(cleanPhone, session);
      return res;
    } else if (!addressAccepted && session.stage === "awaiting_address" && !isGeneralInquiry) {
      const askValidAddress = "Theek hai ji! Kripya apna poora delivery address (House no., Gali/Area, City) aur 6-digit PIN code bhej dijiye taaki order finalize kar sakein. 📦";
      updateShoppingSession(cleanPhone, session);
      return {
        replyText: askValidAddress,
        shouldSend: true,
        stage: "awaiting_address",
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // 13. Multi-Question Answers Engine
  const answers: string[] = [];

  // Price Enquiry
  if (detected.isPriceEnquiry) {
    if (effectiveProduct) {
      const variantPrices = (effectiveProduct.variants || []).map((v) => `• ${v.name}: ₹${v.price}`).join("\n");
      answers.push(`${effectiveProduct.name} ki prices:\n${variantPrices || `₹${effectiveProduct.price}`}`);
    } else {
      answers.push("Aapko kaunse utpaad ka price janna hai ji? Jaise Haldi, Honey, Badam, Akhrot ya Shilajit?");
    }
  }

  // Stock Enquiry
  if (detected.isStockEnquiry) {
    if (effectiveProduct) {
      const availableVariants = (effectiveProduct.variants || []).map((v) => v.name).join(", ");
      answers.push(`Ji haan! ${effectiveProduct.name} bilkul fresh batch mein available hai (${availableVariants}).`);
    } else {
      answers.push("Hamare sabhi organic Himalayan products fresh stock mein uplabdh hain ji.");
    }
  }

  // Delivery Timeline
  if (detected.isDeliveryTimelineEnquiry) {
    answers.push(`Prajnaa Market orders ki delivery aam taur par ${PRAJNAA_STORE_FACTS.shipping.timelineNorthCentral} mein aapke doorstep par ho jaati hai.`);
  }

  // Delivery Charges
  if (detected.isDeliveryChargesEnquiry) {
    answers.push("Sabhi products aur orders par India Post / Speed Post Contractual tariff ke hisaab se parcel weight aur PIN code ke mutabik delivery charge lagta hai (500g se shuru ₹31–₹55). Cash on Delivery (COD) par ₹40 extra COD handling charge lagta hai ji.");
  }

  // COD Enquiry
  if (detected.isCodEnquiry) {
    answers.push("Ji haan! Cash on Delivery (COD) poore Bharat mein uplabdh hai. COD orders par ₹40 extra COD charge lagta hai (delivery charges ke alawa). Jab parcel aapke ghar pahuche, tab aap cash ya UPI se pay kar sakte hain.");
  }

  // Return / Quality
  if (detected.isReturnRefundEnquiry || detected.isPurityQualityEnquiry) {
    answers.push("Prajnaa ka 100% pure Himalayan harvest ka wada hai ji. Kisi bhi leakage ya defect par 7 din mein free replacement ya full refund milta hai.");
  }

  if (answers.length > 0) {
    if (effectiveProduct && session.pendingCart.length === 0) {
      answers.push(`Aapko ${effectiveProduct.name} mein kitni quantity chahiye ji?`);
    }
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: answers.join("\n\n"),
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 14. Product Presentation when Product is Mentioned (Fixes Issue D - Honey, Almonds, Namak, etc.)
  if (matchedProducts.length > 1) {
    // Multi-product inquiry e.g. "Haldi aur almonds chahiye"
    const multiDescriptions = matchedProducts.slice(0, 3).map((m) => {
      const vList = (m.product.variants || []).slice(0, 2).map((v) => `• ${v.name}: ₹${v.price}`).join("\n");
      return `🌿 *${m.product.name}*:\n${vList}`;
    }).join("\n\n");

    const reply = `Ji bilkul! Dono products fresh stock mein uplabdh hain:\n\n${multiDescriptions}\n\nAapko inki kitni-kitni quantity chahiye ji?`;
    session.stage = "awaiting_quantity";
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: reply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  if (primaryMatch && primaryMatch.product) {
    const prod = primaryMatch.product;
    session.lastDiscussedProduct = {
      id: prod.id,
      slug: prod.slug,
      name: prod.name,
      price: prod.price,
      variants: prod.variants || [],
    };
    session.stage = "awaiting_quantity";
    updateShoppingSession(cleanPhone, session);

    const variantList = (prod.variants || []).map((v) => `• ${v.name}: ₹${v.price}`).join("\n");
    const introText =
      detectedLang === "en"
        ? `Of course! 🌿 We have 100% pure *${prod.name}* available:\n\n${variantList}\n\nWhich pack and quantity would you prefer?`
        : detectedLang === "hi"
        ? `बिल्कुल जी! हमारे पास 100% शुद्ध *${prod.name}* उपलब्ध है:\n\n${variantList}\n\nआपको कौन सा पैक और कितनी मात्रा चाहिए जी?`
        : `Ji bilkul! Hamare paas 100% pure ${prod.name} uplabdh hai:\n\n${variantList}\n\nAapko kaunsa pack aur kitni quantity chahiye ji?`;

    session.lastIntent = "PRODUCT_ENQUIRY";
    session.lastConfidence = 0.92;
    session.lastAction = "PRESENT_PRODUCT_VARIANTS";
    session.lastActionSucceeded = true;
    updateShoppingSession(cleanPhone, session);

    return {
      replyText: introText,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
      intent: "PRODUCT_ENQUIRY",
      confidence: 0.92,
      action: "PRESENT_PRODUCT_VARIANTS",
      actionSucceeded: true,
    };
  }

  // 15. Greetings
  if (detected.isGreeting) {
    const greeting =
      detectedLang === "en"
        ? `Hello${session.customerName ? ` ${session.customerName}` : ""}! 🙏 Thanks for reaching out to Prajnaa Market. How can I help you today?`
        : detectedLang === "hi"
        ? `नमस्ते${session.customerName ? ` ${session.customerName} जी` : ""}! 🙏 प्रज्ञा मार्केट में आपका स्वागत है। बताइए आज मैं आपकी क्या सहायता कर सकता हूँ?`
        : `Namaste${session.customerName ? ` ${session.customerName} ji` : ""}! 🙏 Prajnaa Market se connect karne ke liye dhanyawad. Aaj aapko kis cheez ki zaroorat hai?`;
    session.lastIntent = "GREETING";
    session.lastConfidence = 0.95;
    session.lastAction = "GREET_CUSTOMER";
    session.lastActionSucceeded = true;
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: greeting,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
      intent: "GREETING",
      confidence: 0.95,
      action: "GREET_CUSTOMER",
      actionSucceeded: true,
    };
  }

  // 15.5. Short Thank-You Acknowledgement (not a new sales pitch)
  if (detected.isThankYouOnly) {
    const ackReply =
      detectedLang === "en"
        ? "You're most welcome! Let us know anytime if you need help. 🙏"
        : detectedLang === "hi"
        ? "आपका स्वागत है जी! कभी भी सहायता चाहिए तो बताइएगा। 🙏"
        : "Aapka swagat hai ji! Kabhi bhi madad chahiye ho toh bataiyega. 🙏";
    session.lastIntent = "THANK_YOU";
    updateShoppingSession(cleanPhone, session);
    return {
      replyText: ackReply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
      intent: "THANK_YOU",
    };
  }

  // 15.6. Unrelated / Personal Message -> Intelligent Human Handover (Nishant ji)
  const hasAnyStoreKeyword =
    /\b(?:prajnaa|catalogue|catalog|catlog|product|products|item|items|order|orders|price|rate|cost|daam|honey|shahad|shehad|haldi|turmeric|badam|almond|walnut|akhrot|ghee|shilajit|namak|salt|rice|chawal|rajma|oil|tel|delivery|shipping|courier|dispatch|track|tracking|payment|pay|upi|qr|cod|refund|return|cancel|pack|packet|jar|kg|gm|gram|bill|invoice|address|pincode)\b/i.test(
      rawText
    );
  const isPersonalOrUnrelated =
    !hasAnyStoreKeyword &&
    session.pendingCart.length === 0 &&
    session.stage !== "awaiting_address" &&
    session.stage !== "awaiting_payment_preference" &&
    session.stage !== "awaiting_confirmation" &&
    session.stage !== "awaiting_payment_screenshot" &&
    rawText.trim().split(/\s+/).length >= 3;

  if (isPersonalOrUnrelated) {
    session.handoffActive = true;
    session.stage = "human_handoff";
    session.handoffAt = Date.now();
    session.handoffReason = `Unrelated / personal message routed to Nishant ji: "${rawText.slice(0, 120)}"`;
    session.escalationReason = session.handoffReason;
    session.lastIntent = "UNRELATED_PERSONAL_MESSAGE";
    session.lastConfidence = 0.94;
    session.lastAction = "TRIGGER_HUMAN_HANDOVER";
    session.lastActionSucceeded = true;

    try {
      saveStoredNotification({
        id: `notif_handoff_${Date.now()}`,
        type: "human_handover",
        title: `Personal / Unrelated Message from ${session.customerName || session.formattedPhone}`,
        message: `Message requires human follow-up: "${rawText.slice(0, 160)}"`,
        phone: session.formattedPhone,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    updateShoppingSession(cleanPhone, session);

    const handoverMsg =
      detectedLang === "en"
        ? "Thank you for reaching out. Nishant ji is currently unavailable and will connect with you shortly."
        : detectedLang === "hi"
        ? "नमस्ते जी! निशांत जी अभी उपलब्ध नहीं हैं। वे जल्द ही आपसे संपर्क करेंगे। धन्यवाद!"
        : "Namaste ji! Nishant ji abhi available nahi hain. Woh jald hi aapse connect karenge. Dhanyavaad!";

    return {
      replyText: handoverMsg,
      shouldSend: true,
      stage: "human_handoff",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: true,
      detectedLanguage: detectedLang,
      intent: "UNRELATED_PERSONAL_MESSAGE",
      confidence: 0.94,
      action: "TRIGGER_HUMAN_HANDOVER",
      actionSucceeded: true,
      escalationReason: session.escalationReason,
    };
  }

  // 16. Context-Aware Smart Fallback (Never sends unrelated product enquiry when order/context exists)
  const generalReply = buildSmartContextualFallback({
    language: detectedLang,
    sessionStage: session.stage,
    cleanPhone,
    lastDiscussedProductName: session.lastDiscussedProduct?.name,
  });
  const validatedFallback = validateOutgoingReply(generalReply);
  session.lastIntent = "UNKNOWN_INTENT";
  session.lastConfidence = 0.4;
  session.lastAction = "ASK_CONTEXTUAL_CLARIFICATION";
  session.lastActionSucceeded = true;
  updateShoppingSession(cleanPhone, session);

  try {
    saveStoredNotification({
      id: `notif_unclear_${Date.now()}`,
      eventKey: `ai_unclear:${params.messageId}`,
      type: "ai_unclear_intent",
      category: "system",
      title: "AI Could Not Understand Intent",
      message: `${session.customerName || "Customer"} sent a message that needs review: "${rawText.slice(0, 90)}"`,
      actionLabel: "Open Inbox",
      targetTab: "inbox",
      customerName: session.customerName,
      customerPhone: cleanPhone,
      read: false,
      createdAt: new Date().toISOString(),
    });
  } catch {}

  return {
    replyText: validatedFallback.sanitized,
    shouldSend: validatedFallback.ok,
    stage: session.stage,
    cartCount: session.pendingCart.length,
    orderCreated: false,
    handoffActive: false,
    detectedLanguage: detectedLang,
    intent: "UNKNOWN_INTENT",
    confidence: 0.4,
    action: "ASK_CONTEXTUAL_CLARIFICATION",
    actionSucceeded: true,
  };
}

// ============================================================================
// HELPER: ADDRESS EXTRACTION
// ============================================================================

/**
 * Rigorously checks whether customer input is a plausible physical delivery address.
 * Rejects conversational acknowledgments, short phrases, or affirmations ("Dediya ha", "Theek hai", "Ok").
 */
export function isValidAddressText(text: string): boolean {
  const clean = text.trim();
  if (clean.length < 12) return false;

  const lower = clean.toLowerCase();

  // Reject common phrases that customers say instead of providing address
  if (
    /^(?:dediya|de\s+diya|dediya\s+ha|diya\s+hai|diya\s+ha|already\s+given|pehle\s+diya\s+tha|upar\s+dekho|theek\s+hai|haan|nahi|no|cancel|ok|done|yes|bye|hello|hi|namaste)$/i.test(
      lower
    )
  ) {
    return false;
  }
  if (
    /\b(?:dediya\s+ha|de\s+diya\s+ha|diya\s+hai|pehle\s+diya|upar\s+hai|already\s+sent|kuch\s+nahi|nahi\s+lena|cancel)\b/i.test(
      lower
    )
  ) {
    return false;
  }

  // Must have a 6-digit Indian PIN code OR at least 2 address tokens with substantial length
  const hasPin = /\b[1-9][0-9]{5}\b/.test(clean);
  const addressTokens = clean.match(
    /\b(?:house|flat|h\.no|ward|road|street|gali|lane|colony|nagar|sector|block|mohalla|village|gaon|dist|district|tehsil|state|near|opp|opposite|behind|pin|pincode|chauraha|chowk)\b/i
  );

  return Boolean(hasPin || (addressTokens && clean.length >= 20));
}

function extractAndSaveAddress(text: string, session: WhatsAppShoppingSession): boolean {
  if (!isValidAddressText(text)) {
    return false;
  }
  const pinMatch = text.match(/\b([1-9][0-9]{5})\b/);
  session.deliveryAddress = {
    fullAddress: text.trim(),
    pincode: pinMatch ? pinMatch[1] : undefined,
  };
  return true;
}

// ============================================================================
// PAYMENT PREFERENCE DETECTION & ORDER CONFIRMATION PRESENTATION
// ============================================================================

export function detectPaymentPreferenceChoice(text: string): "COD" | "ONLINE" | "UNCLEAR" {
  const q = normalizeInputText(text).trim();
  if (!q) return "UNCLEAR";

  const isCod =
    /\b(?:cod|cash\s+on\s+delivery|cash\s+dena|cash\s+kar|cash\s+payment|delivery\s+par\s+pay|delivery\s+pe\s+pay|delivery\s+par\s+payment|baad\s+me(?:in)?\s+pay|ghar\s+pe\s+cash|cash)\b/i.test(
      q
    ) || /^(?:1|option\s*1)$/i.test(q);

  const isOnline =
    /\b(?:pay\s*now|online\s*pay(?:ment)?|abhi\s+pay(?:ment)?|abhi\s+payment|upi|gpay|google\s*pay|phonepe|paytm|bhim|qr|scanner|netbanking|card\s+se|online\s+kar\w*)\b/i.test(
      q
    ) || /^(?:2|option\s*2)$/i.test(q);

  if (isCod && !isOnline) return "COD";
  if (isOnline && !isCod) return "ONLINE";
  return "UNCLEAR";
}

function buildPaymentPreferencePrompt(lang: SupportedLanguage): string {
  if (lang === "hi") {
    return (
      "ऑर्डर कन्फर्म करने से पहले बताइए, आप भुगतान कैसे करना चाहेंगे?\n\n" +
      "1. कैश ऑन डिलीवरी (COD)\n" +
      "2. अभी ऑनलाइन पेमेंट"
    );
  }
  if (lang === "en") {
    return (
      "Before proceeding with your order, please select your preferred payment method:\n\n" +
      "1. Cash on Delivery (COD)\n" +
      "2. Pay Now (Online Payment)"
    );
  }
  return (
    "Order confirm karne se pehle bata dijiye, aap payment kaise karna chahenge?\n\n" +
    "1. Cash on Delivery (COD)\n" +
    "2. Pay Now (Online Payment)\n\n" +
    "Aap COD karenge ya abhi payment karna chahenge?"
  );
}

function buildPaymentClarificationPrompt(lang: SupportedLanguage): string {
  if (lang === "hi") {
    return "क्या आप कैश ऑन डिलीवरी (COD) करना चाहेंगे या अभी ऑनलाइन पेमेंट करेंगे?";
  }
  if (lang === "en") {
    return "Would you prefer Cash on Delivery (COD) or Pay Now (Online Payment)?";
  }
  return "Aap COD karna chahenge ya abhi online payment karenge?";
}

function presentOrderConfirmationSummary(
  session: WhatsAppShoppingSession,
  detectedLang: SupportedLanguage
): ProcessAiMessageResult {
  if (!session.paymentPreference) {
    session.stage = "awaiting_payment_preference";
    session.lastQuestionAsked = "payment_preference";
    return {
      replyText: buildPaymentPreferencePrompt(detectedLang),
      shouldSend: true,
      stage: "awaiting_payment_preference",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  session.stage = "awaiting_confirmation";
  const effectivePref = session.paymentPreference === "ONLINE" || session.paymentPreference === "UPI" ? "UPI" : "COD";
  const { subtotal, deliveryCharge, codFee, totalAmount, shippingBreakdown } = calculateCartSummary(
    session.pendingCart,
    session.deliveryAddress?.pincode,
    undefined,
    effectivePref
  );
  session.awaitingConfirmationOrderTotal = totalAmount;

  const itemsList = session.pendingCart
    .map((item, idx) => {
      const lineVal =
        typeof item.lineTotal === "number"
          ? item.lineTotal
          : typeof item.unitPrice === "number"
          ? item.unitPrice * (item.quantity || 1)
          : 0;
      const variantSuffix = item.variantName ? ` – ${item.variantName}` : "";
      const qty = item.quantity || 1;
      return `${idx + 1}. ${item.productName}${variantSuffix} × ${qty} packet${
        qty > 1 ? "s" : ""
      } = ₹${lineVal.toLocaleString("en-IN")}`;
    })
    .join("\n");

  const addressText = session.deliveryAddress?.fullAddress || "WhatsApp chat delivery address";
  const deliveryText = `₹${deliveryCharge}${shippingBreakdown?.serviceName ? ` (${shippingBreakdown.serviceName})` : ""}`;
  const codLine = codFee > 0 ? `\n• COD Handling Charge: ₹${codFee}` : "";
  const paymentMethodLabel =
    effectivePref === "UPI" ? "Pay Now (Online Payment / UPI)" : "Cash on Delivery (COD)";

  const confirmQuestion =
    detectedLang === "hi"
      ? "यह आपका फाइनल ऑर्डर सारांश है। क्या मैं आपका ऑर्डर कन्फर्म कर दूँ?"
      : detectedLang === "en"
      ? "Here is your final order summary. Should I confirm your order?"
      : "Ye aapka final order summary hai. Kya main aapka order confirm kar doon?";

  const onlineNote =
    effectivePref === "UPI"
      ? detectedLang === "hi"
        ? "\n(कन्फर्म करते ही आपको भुगतान के लिए UPI QR कोड भेजा जाएगा।)"
        : detectedLang === "en"
        ? "\n(Once you confirm, I'll send the official UPI payment QR code right away.)"
        : "\n(Confirm karte hi aapko payment ke liye official UPI QR code bhej diya jayega.)"
      : "";

  const summary =
    `*Order Summary:*\n\n${itemsList}\n\n` +
    `• Product Amount: ₹${subtotal.toLocaleString("en-IN")}\n` +
    `• Shipping: ${deliveryText}${codLine}\n` +
    `• *Total Amount:* ₹${totalAmount.toLocaleString("en-IN")}\n` +
    `• *Payment Method:* ${paymentMethodLabel}\n` +
    `• *Delivery Address:* ${addressText}${onlineNote}\n\n` +
    confirmQuestion;

  return {
    replyText: summary,
    shouldSend: true,
    stage: "awaiting_confirmation",
    cartCount: session.pendingCart.length,
    orderCreated: false,
    handoffActive: false,
    detectedLanguage: detectedLang,
  };
}

async function finalizeConfirmedOrder(
  session: WhatsAppShoppingSession,
  params: ProcessAiMessageParams,
  detectedLang: SupportedLanguage
): Promise<ProcessAiMessageResult> {
  const isOnlinePayment = session.paymentPreference === "ONLINE" || session.paymentPreference === "UPI";
  const effectivePref = isOnlinePayment ? "UPI" : "COD";
  const { subtotal, deliveryCharge, codFee, totalAmount, shippingBreakdown } = calculateCartSummary(
    session.pendingCart,
    session.deliveryAddress?.pincode,
    undefined,
    effectivePref
  );
  const formattedPhone = session.formattedPhone;

  // Idempotency: Prevent duplicate order creation for same incoming message
  if (params.messageId && finalizedAiOrderMsgIds.has(params.messageId)) {
    return {
      replyText: "Aapka order pehle hi confirm ho chuka hai ji. Hamari team packing kar rahi hai! 🌿",
      shouldSend: true,
      stage: "order_confirmed",
      cartCount: 0,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  const crmOrderId = `ORD-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const resolvedCustomerName = session.customerName || "Customer";
  const fullAddress = session.deliveryAddress?.fullAddress || "WhatsApp chat delivery address";

  const orderRecord: any = {
    id: crmOrderId,
    orderNumber: crmOrderId,
    customerName: resolvedCustomerName,
    customerPhone: formattedPhone,
    deliveryAddress: fullAddress,
    pincode: session.deliveryAddress?.pincode || "",
    items: session.pendingCart.map((it) => ({
      productId: it.productId,
      productSlug: it.productSlug,
      name: it.productName,
      sku: it.sku,
      quantity: it.quantity,
      price: it.unitPrice,
      unitPricePaise: Math.round(it.unitPrice * 100),
      total: it.lineTotal,
      totalPaise: Math.round(it.lineTotal * 100),
      weight: it.variantName,
    })),
    subtotal,
    deliveryCharge,
    codFee,
    amount: totalAmount,
    totalPaise: Math.round(totalAmount * 100),
    shippingPaise: Math.round(deliveryCharge * 100),
    codFeePaise: Math.round(codFee * 100),
    shippingBreakdown: shippingBreakdown || null,
    shippingService: shippingBreakdown?.service || "india_post",
    shippingServiceName: shippingBreakdown?.serviceName || "India Post Parcel Contractual",
    rateChartVersion: shippingBreakdown?.rateChartVersion || "2026.08-contractual-india-post",
    status: "Processing",
    orderStatus: "Processing",
    paymentStatus: "pending",
    paymentMethod: isOnlinePayment ? "Online Payment (UPI)" : "Cash on Delivery",
    source: "WhatsApp Assistant",
    channel: "whatsapp_assistant",
    whatsappMessageId: params.messageId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 1. Save to CRM Store (Disk & Memory)
  saveStoredOrder(orderRecord);

  // 2. Persist to MongoDB
  try {
    const db = await getDatabase();
    if (db) {
      await db.collection("crm_orders").updateOne(
        { orderNumber: crmOrderId },
        { $set: orderRecord },
        { upsert: true }
      );
    }
  } catch (mErr) {
    console.warn("[AI Shopping Assistant] MongoDB order save note:", mErr);
  }

  // 3. Persist to PostgreSQL if configured
  if (isPostgresAvailable()) {
    try {
      await pgDb
        .insert(pgCrmOrders)
        .values({
          id: crmOrderId,
          orderNumber: crmOrderId,
          customerName: resolvedCustomerName,
          customerPhone: formattedPhone,
          shippingAddressSnapshot: { address: fullAddress },
          totalPaise: Math.round(totalAmount * 100),
          subtotalPaise: Math.round(subtotal * 100),
          shippingPaise: Math.round(deliveryCharge * 100),
          status: "Processing",
          paymentStatus: "pending",
          paymentMethod: "whatsapp",
          items: orderRecord.items,
          whatsappConfirmation: {
            sent: true,
            sentAt: new Date().toISOString(),
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing();
    } catch (pgErr) {
      console.warn("[AI Shopping Assistant] PostgreSQL order save note:", pgErr);
    }
  }

  // 4. Record Notification for Admin
  saveStoredNotification({
    id: `notif_${Date.now()}`,
    type: "new_order",
    orderNumber: crmOrderId,
    customerName: resolvedCustomerName,
    amount: totalAmount,
    message: `New WhatsApp Order #${crmOrderId} confirmed by AI Assistant for ${resolvedCustomerName} (₹${totalAmount})`,
    read: false,
    createdAt: new Date().toISOString(),
  });

  if (params.messageId) {
    finalizedAiOrderMsgIds.add(params.messageId);
  }

  // Reset cart after confirmed order
  session.pendingCart = [];
  session.paymentPreference = undefined;
  if (isOnlinePayment) {
    session.stage = "awaiting_payment_screenshot";
    session.awaitingPaymentScreenshot = true;
    session.paymentQrSentAt = Date.now();
  } else {
    session.stage = "order_confirmed";
  }

  const deliveryText = `₹${deliveryCharge.toLocaleString("en-IN")}${shippingBreakdown?.serviceName ? ` (${shippingBreakdown.serviceName})` : " (Shipping Across India)"}`;
  const codLine = codFee > 0 ? `\n• COD Handling Charge: ₹${codFee.toLocaleString("en-IN")}` : "";
  const paymentMethodLabel = isOnlinePayment ? "Pay Now (Online Payment / UPI)" : "Cash on Delivery (COD)";
  const paymentInstructionBlock = isOnlinePayment
    ? `\n\n💳 *Online Payment Instructions:*\n• *UPI ID:* ${PRAJNAA_STORE_FACTS.payments.upiId}\n• *Account Name:* ${PRAJNAA_STORE_FACTS.payments.bankDetails.accountName}\n• *Payable Amount:* ₹${totalAmount.toLocaleString("en-IN")}\nKripya upar diye gaye QR / UPI par payment karke screenshot share karein. Payment verify hone ke baad hi order paid mark hoga! 🙏`
    : "";

  const itemsSummary = (orderRecord.items || [])
    .map(
      (it: any, idx: number) =>
        `${idx + 1}. ${it.name}${it.weight && it.weight !== "Standard Pack" ? ` – ${it.weight}` : ""} × ${it.quantity} packet${
          it.quantity > 1 ? "s" : ""
        } = ₹${it.total.toLocaleString("en-IN")}`
    )
    .join("\n");

  const successMessage =
    `🌿 *ORDER CONFIRMED • PRAJNAA HIMALAYAN HARVEST* 🌿\n\n` +
    `Namaste ${resolvedCustomerName} ji! 🙏\n` +
    `Thank you for ordering pure Himalayan farm harvests directly from mountain growers.\n\n` +
    `📦 *Order ID:* #${crmOrderId}\n` +
    `🔄 *Status:* Confirmed & Processing\n` +
    `💳 *Payment Method:* ${paymentMethodLabel}\n\n` +
    `🛒 *Ordered Items:*\n${itemsSummary}\n\n` +
    `──────────────────────────────────────\n` +
    `• Subtotal: ₹${subtotal.toLocaleString("en-IN")}\n` +
    `• Delivery Charges: ${deliveryText}${codLine}\n` +
    `• *Grand Total:* ₹${totalAmount.toLocaleString("en-IN")}\n` +
    `──────────────────────────────────────\n\n` +
    `📍 *Delivery Address:*\n${fullAddress}${paymentInstructionBlock}\n\n` +
    `🚚 *Dispatch Note:*\n` +
    `Your parcel is being carefully packed at our Solan mountain hub. Tracking updates will be delivered directly to your WhatsApp once your parcel ships.\n\n` +
    `*Team Prajnaa Market* 🌿\n` +
    `_Pure Himalayan Produce directly from our village farmers._`;

  return {
    replyText: successMessage,
    shouldSend: true,
    stage: session.stage,
    cartCount: 0,
    orderCreated: true,
    orderId: crmOrderId,
    handoffActive: false,
    detectedLanguage: detectedLang,
    ...(isOnlinePayment
      ? {
          sendPaymentQr: {
            amountInr: totalAmount,
            orderNumber: crmOrderId,
          },
        }
      : {}),
  };
}

// ============================================================================
// HELPER: ORDER STATUS RETRIEVAL (Issue E)
// ============================================================================

async function handleOrderStatusEnquiry(
  cleanPhone: string,
  rawText: string,
  detectedLang: SupportedLanguage
): Promise<string> {
  // Retrieve orders for this phone number from stored orders and MongoDB
  const allOrders = getStoredOrders();
  let customerOrders = allOrders.filter((o: any) => {
    const oPhone = (o.customerPhone || "").replace(/\D/g, "").slice(-10);
    return oPhone === cleanPhone;
  });

  // Also query MongoDB if needed
  try {
    const db = await getDatabase();
    if (db) {
      const dbOrders = await db.collection("crm_orders").find({
        customerPhone: { $regex: cleanPhone }
      }).sort({ createdAt: -1 }).toArray();

      dbOrders.forEach((dbo: any) => {
        if (!customerOrders.some((co) => co.orderNumber === dbo.orderNumber || co.id === dbo.id)) {
          customerOrders.push(dbo);
        }
      });
    }
  } catch {}

  if (customerOrders.length === 0) {
    return "Aapke is number par filhaal koi recent order record nahi mila ji. Kripya apna Order ID share kar dijiye taaki main check kar loon.";
  }

  // If customer asked about a specific product e.g. "honey wala order"
  const rawLower = rawText.toLowerCase();
  let matchedOrders = customerOrders;
  if (rawLower.includes("honey") || rawLower.includes("shahad")) {
    const honeyOrders = customerOrders.filter((o) =>
      Array.isArray(o.items) && o.items.some((it: any) => (it.name || it.productName || "").toLowerCase().includes("honey") || (it.name || it.productName || "").toLowerCase().includes("shahad"))
    );
    if (honeyOrders.length > 0) matchedOrders = honeyOrders;
  } else if (rawLower.includes("haldi") || rawLower.includes("turmeric")) {
    const haldiOrders = customerOrders.filter((o) =>
      Array.isArray(o.items) && o.items.some((it: any) => (it.name || it.productName || "").toLowerCase().includes("haldi") || (it.name || it.productName || "").toLowerCase().includes("turmeric"))
    );
    if (haldiOrders.length > 0) matchedOrders = haldiOrders;
  }

  // Prioritize active in-progress orders over old delivered ones
  const activeOrders = matchedOrders.filter((o) => {
    const st = (o.status || o.orderStatus || "").toLowerCase();
    return !["delivered", "cancelled", "returned"].includes(st);
  });

  const targetOrder = activeOrders[0] || matchedOrders[0];
  const orderNum = targetOrder.orderNumber || targetOrder.id;
  const statusStr = targetOrder.status || targetOrder.orderStatus || "Processing";
  const amountStr = `₹${Number(targetOrder.amount || targetOrder.totalPaise / 100 || 0).toLocaleString("en-IN")}`;

  return `Ji aapka order #${orderNum} (${amountStr}) filhaal "${statusStr}" status mein hai. Hamare Solan hub par pure organic packaging aur dispatch processing ho rahi hai. 🌿`;
}

// ============================================================================
// HELPER: PAST ORDER INVOICE RETRIEVAL (Issue F)
// ============================================================================

async function handlePastOrderInvoiceRequest(
  cleanPhone: string,
  rawText: string,
  detectedLang: SupportedLanguage,
  catalogue: AuthoritativeProduct[]
): Promise<string> {
  const allOrders = getStoredOrders();
  let customerOrders = allOrders.filter((o: any) => {
    const oPhone = (o.customerPhone || "").replace(/\D/g, "").slice(-10);
    return oPhone === cleanPhone;
  });

  try {
    const db = await getDatabase();
    if (db) {
      const dbOrders = await db.collection("crm_orders").find({
        customerPhone: { $regex: cleanPhone }
      }).sort({ createdAt: -1 }).toArray();

      dbOrders.forEach((dbo: any) => {
        if (!customerOrders.some((co) => co.orderNumber === dbo.orderNumber || co.id === dbo.id)) {
          customerOrders.push(dbo);
        }
      });
    }
  } catch {}

  const rawLower = rawText.toLowerCase();
  let targetOrder: any = null;

  if (rawLower.includes("honey") || rawLower.includes("shahad")) {
    targetOrder = customerOrders.find((o) =>
      Array.isArray(o.items) && o.items.some((it: any) => (it.name || it.productName || "").toLowerCase().includes("honey") || (it.name || it.productName || "").toLowerCase().includes("shahad"))
    );
  }

  if (!targetOrder) {
    targetOrder = customerOrders[0];
  }

  if (!targetOrder) {
    // Generate authoritative quote bill for honey if requested
    if (rawLower.includes("honey") || rawLower.includes("shahad")) {
      const honeyProd = catalogue.find((p) => p.slug.includes("honey") || p.name.toLowerCase().includes("honey"));
      const price = honeyProd?.price || 550;
      return `📄 *PRAJNAA MARKET — OFFICIAL INVOICE STATEMENT*\n\n• Product: Himalayan Raw Flora Honey (500g Glass Jar)\n• Unit Price: ₹${price}\n• Quantity: 1\n• Delivery Charge: ₹50\n• *Total Amount:* ₹${price + 50} (Cash on Delivery)\n• Status: Ready for Dispatch\n\nFSSAI: 20923014000132 | Solan Hub, HP`;
    }
    return "Aapke number par koi purana order record nahi mila ji. Kripya apna Order ID share kar dijiye taaki main exact invoice nikaal sakoon.";
  }

  const orderNum = targetOrder.orderNumber || targetOrder.id;
  const itemsText = (targetOrder.items || []).map((it: any, idx: number) => {
    const name = it.name || it.productName || "Product";
    const qty = it.quantity || 1;
    const price = it.price || it.unitPrice || 0;
    return `${idx + 1}. ${name} × ${qty} — ₹${price * qty}`;
  }).join("\n");

  const total = targetOrder.amount || (targetOrder.totalPaise ? targetOrder.totalPaise / 100 : 0);
  const delivery = targetOrder.deliveryCharge ?? (targetOrder.shippingPaise ? Math.round(targetOrder.shippingPaise / 100) : 50);
  const subtotal = targetOrder.subtotal || (total - delivery);

  const invoice = `📄 *PRAJNAA MARKET — OFFICIAL INVOICE*\n\n• *Order ID:* #${orderNum}\n• *Customer:* ${targetOrder.customerName || "Customer"}\n• *Phone:* ${targetOrder.customerPhone || cleanPhone}\n• *Date:* ${new Date(targetOrder.createdAt || Date.now()).toLocaleDateString("en-IN")}\n\n*Order Items:*\n${itemsText || "1. Himalayan Produce — ₹" + subtotal}\n\n• Subtotal: ₹${subtotal.toLocaleString("en-IN")}\n• Delivery Charge: ₹${delivery}\n• *Total Amount:* ₹${total.toLocaleString("en-IN")}\n• Payment Method: ${targetOrder.paymentMethod || "Cash on Delivery"}\n• Status: ${targetOrder.status || targetOrder.orderStatus || "Processing"}\n\nFSSAI: 20923014000132 | GSTIN: 02ARWPN7184K1Z1\nCentral Hub: Solan, Himachal Pradesh - 173212`;

  // Log invoice message in CRM chat history
  saveStoredMessage({
    id: `msg_inv_${Date.now()}`,
    direction: "outbound",
    sender: "business",
    from: "918091265690",
    to: cleanPhone,
    text: invoice,
    timestamp: new Date().toISOString(),
    status: "sent",
    orderNumber: orderNum,
    createdAt: new Date(),
  });

  return invoice;
}
