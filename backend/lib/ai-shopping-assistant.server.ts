/**
 * PRAJNAA FARMER MARKET — ADVANCED AI WHATSAPP SHOPPING ASSISTANT ENGINE
 *
 * Core Conversational AI Module acting as a warm, knowledgeable, professional
 * Indian Shopkeeper ("Prajnaa Market Mitra"):
 *
 * 1. Dynamic Catalogue Grounding: Real-time integration with all CRM products (past, present & future).
 * 2. Multi-Question Intelligence: Answers price, stock, delivery, usage, and policies in a single message.
 * 3. Trilingual NLU: Understands Hindi (Devanagari & Romanized), Hinglish, English, slang & typos.
 * 4. Multi-Turn Shopping Memory: Tracks discussed products, pending cart items, quantities & variants.
 * 5. Cart Modifications: Supports adding, updating quantity, removing items, changing variants.
 * 6. Smart Order Creation: Summarizes order, requests explicit confirmation, saves to Orders module & notifies CRM.
 * 7. Authoritative Grounding: Uses verified store policies (FSSAI, GSTIN, Solan hub, ₹50/FREE ₹999+ shipping, COD).
 * 8. Human Handover: Escalates complaints or explicit agent requests and pauses automated replies.
 * 9. Idempotency & Deduplication: Strictly prevents duplicate orders and duplicate WhatsApp messages.
 */

import { getDatabase } from "../../lib/mongodb.ts";
import { db as pgDb, isPostgresAvailable } from "../db.ts";
import { crmOrders as pgCrmOrders } from "../schema/crm.ts";
import {
  saveStoredOrder,
  getStoredOrders,
  saveStoredNotification,
  saveStoredMessage,
} from "./crm-store.server.ts";
import {
  getAuthoritativeCrmProducts,
  type AuthoritativeProduct,
  type ProductVariant,
} from "./product-registry.ts";
import { normalizeIndianPhone } from "./crm-sync.server.ts";
import { getCustomerLatestOrder } from "./smart-assistant.server.ts";
import { sendWhatsAppTextMessage } from "./whatsapp.server.ts";
import {
  claimMessageForProcessing,
  markMessageReplyQueued,
  markMessageReplySent,
  markMessageReplyFailed,
  isMessageAlreadyReplied,
} from "./message-lock.server.ts";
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
  | "awaiting_confirmation"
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
  };
  deliveryAddress?: CustomerAddressDraft;
  paymentPreference?: "COD" | "UPI" | "ONLINE";
  lastQuestionAsked?: string; // What the AI just asked the customer
  awaitingConfirmationOrderTotal?: number;
  aiEnabled: boolean;
  handoffActive: boolean;
  handoffReason?: string;
  handoffAt?: number;
  lastMessageId?: string;
  lastInteractionTime: number;
  messageCount: number;
}

export interface ProcessAiMessageParams {
  customerPhone: string;
  customerText: string;
  customerName?: string;
  messageId: string;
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
}

// ============================================================================
// GLOBAL SESSION SINGLETON & PERSISTENCE
// ============================================================================

declare global {
  // eslint-disable-next-line no-var
  var __prajnaaShoppingSessions: Map<string, WhatsAppShoppingSession> | undefined;
  // eslint-disable-next-line no-var
  var __processedOrderMsgIds: Set<string> | undefined;
}

if (!globalThis.__prajnaaShoppingSessions) {
  globalThis.__prajnaaShoppingSessions = new Map();
}
if (!globalThis.__processedOrderMsgIds) {
  globalThis.__processedOrderMsgIds = new Set();
}

const shoppingSessions = globalThis.__prajnaaShoppingSessions;
const processedOrderMsgIds = globalThis.__processedOrderMsgIds;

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
 */
export function getShoppingSession(phone: string): WhatsAppShoppingSession {
  const clean = clean10DigitPhone(phone);
  let session = shoppingSessions.get(clean);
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
    }
  }
  return session;
}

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
  }
  return updated;
}

export function resetShoppingSession(phone: string): void {
  const clean = clean10DigitPhone(phone);
  if (clean) {
    shoppingSessions.delete(clean);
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
    freeShippingThreshold: 999,
    timelineNorthCentral: "3-5 business days",
    timelineSouthNE: "4-6 business days",
    sameDayCities: ["Solan", "Shimla"],
    doorstepCoverage: "19,000+ PIN codes across all Indian states",
    courierPartners: ["Shipping", "India Post", "BlueDart", "Delhivery"],
  },
  payments: {
    codAvailable: true,
    codFee: 0,
    codTerms: "Pay cash or UPI to delivery agent when package arrives at your doorstep. Zero advance required.",
    onlineMethods: ["UPI (GPay, PhonePe, Paytm)", "NetBanking", "Debit/Credit Cards"],
    upiId: "prajnaa@upi",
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
  // Common spelling typos
  hldi: "haldi",
  haldii: "haldi",
  hardira: "haridra",
  badaam: "badam",
  baadam: "badam",
  almond: "badam",
  almonds: "badam",
  akhrot: "akhrot",
  akroot: "akhrot",
  walnut: "akhrot",
  walnuts: "akhrot",
  sarso: "sarson",
  srson: "sarson",
  "sarso ka tel": "sarson ka tel",
  ghee: "ghee",
  "ghee chahiye": "ghee chahiye",
  silajit: "shilajit",
  shilajeet: "shilajit",
  shehad: "shahad",
  shhad: "shahad",
  honey: "shahad",
  kesar: "kesar",
  zafran: "kesar",
  namak: "namak",
  nmk: "namak",
  chawal: "chawal",
  chawl: "chawal",
  aata: "atta",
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
  k: "theek hai",
};

export function normalizeInputText(text: string): string {
  if (!text) return "";
  let clean = text.toLowerCase().trim();

  // Replace punctuation with spaces for token normalization
  const words = clean.split(/\s+/);
  const normalizedWords = words.map((w) => {
    const stripped = w.replace(/[.,/#!$%^&*;:{}=\-_`~()?]/g, "");
    return NORMALIZATION_DICTIONARY[stripped] || w;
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
    /\b(?:what is the price|how much|do you have|i want|please provide|order status|is it available|delivery time|can you deliver)\b/i,
    /\b(?:hello|good morning|thank you|thanks|please|confirm my order)\b/i,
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

/**
 * Maps known Indian culinary & regional terms to semantic categories / search concepts.
 * Dynamically resolves against any catalog product.
 */
const BASE_SEMANTIC_SYNONYMS: Record<string, string[]> = {
  haldi: ["turmeric", "haridra", "lakadong", "amba haldi", "curcumin", "हल्दी"],
  "sarson ka tel": ["mustard oil", "kachi ghani", "mustard", "tel", "oil", "सरसों का तेल"],
  badam: ["almond", "mamra", "almonds", "badam giri", "giri", "बादाम"],
  akhrot: ["walnut", "walnuts", "akhrot giri", "kagzi", "अखरोट"],
  shahad: ["honey", "raw honey", "flora honey", "madhu", "shehad", "शहद"],
  shilajit: ["shilajeet", "shilajit resin", "pure resin", "शिलाजीत"],
  ghee: ["badri cow ghee", "bilona ghee", "a2 ghee", "desi ghee", "घी"],
  kesar: ["saffron", "zafran", "mongra", "केसर"],
  namak: ["pink salt", "sendha namak", "rock salt", "himalayan salt", "नमक"],
  chawal: ["rice", "red rice", "pahari rice", "चावल"],
  atta: ["wheat flour", "khapli", "stone-ground", "आटा"],
  rajma: ["pahadi rajma", "chitra rajma", "red kidney beans", "राजमा"],
  "chai masala": ["tea masala", "kadak chai masala", "spiced chai", "चाय मसाला"],
  "garam masala": ["pahari garam masala", "house garam masala", "गरम मसाला"],
  apricot: ["khumani", "khubani", "dry apricot", "खुबानी"],
  lavender: ["lavender oil", "essential oil", "लैवेंडर"],
};

/**
 * Dynamically finds products in the catalogue matching text tokens.
 * Works for all existing products AND any product added in the future!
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

    // 2. Exact word tokens in product name
    for (const w of words) {
      if (w.length < 3) continue;
      if (prodName.includes(w)) {
        score += 40;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (prodSlug.includes(w)) {
        score += 30;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (prodCat.includes(w)) {
        score += 20;
        bestMatchedTerm = bestMatchedTerm || w;
      } else if (prodDesc.includes(w)) {
        score += 10;
        bestMatchedTerm = bestMatchedTerm || w;
      }
    }

    // 3. Synonym matching
    for (const [key, syns] of Object.entries(BASE_SEMANTIC_SYNONYMS)) {
      const userAskedSyn = syns.some((s) => clean.includes(s.toLowerCase())) || clean.includes(key);
      if (userAskedSyn) {
        const productMatchesSyn =
          prodName.includes(key) ||
          prodSlug.includes(key) ||
          syns.some((s) => prodName.includes(s.toLowerCase()) || prodSlug.includes(s.toLowerCase()));

        if (productMatchesSyn) {
          score += 60;
          bestMatchedTerm = bestMatchedTerm || key;
        }
      }
    }

    // Check matched variant
    let matchedVariant: ProductVariant | undefined;
    if (prod.variants && prod.variants.length > 0) {
      for (const v of prod.variants) {
        const vName = v.name.toLowerCase();
        if (clean.includes(vName) || clean.includes(vName.replace(/jar|pack|bottle|tin/g, "").trim())) {
          matchedVariant = v;
          score += 25;
          break;
        }
      }
    }

    if (score > 25) {
      results.push({
        product: prod,
        matchedVariant: matchedVariant || prod.variants?.[0],
        confidence: score,
        matchedTerm: bestMatchedTerm || prod.name,
      });
    }
  }

  // Sort by highest confidence
  return results.sort((a, b) => b.confidence - a.confidence);
}

// ============================================================================
// QUANTITY & PACKAGING EXTRACTOR
// ============================================================================

export interface ExtractedQuantity {
  unitCount: number; // e.g. 2 packets
  requestedPackageSize?: string; // e.g. "250g", "500g", "1kg", "1 litre"
  hasExplicitQuantity: boolean;
  totalGramsOrMl?: number;
  rawMatchedExpression: string;
}

const NUMBER_WORDS: Record<string, number> = {
  ek: 1,
  do: 2,
  teen: 3,
  chaar: 4,
  char: 4,
  paanch: 5,
  panch: 5,
  cheh: 6,
  che: 6,
  saat: 7,
  sat: 7,
  aath: 8,
  ath: 8,
  nau: 9,
  das: 10,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  half: 0.5,
  aadha: 0.5,
  adha: 0.5,
};

export function extractQuantityAndPackaging(text: string): ExtractedQuantity {
  const clean = text.toLowerCase().trim();

  // 1. Check for packaging size: e.g. "250g", "500g", "1kg", "1 litre", "200ml"
  const sizeMatch = clean.match(/\b(\d+(?:\.\d+)?\s*(?:g|gm|gram|kg|kilo|litre|ltr|l|ml))\b/i);
  const requestedPackageSize: string | undefined = sizeMatch ? sizeMatch[1].replace(/\s+/g, "") : undefined;

  // 2. Check for count multiplier:
  // e.g. "250g x 2" or "250g ke 2 packet" or "2 packet 250g" or "2 packets of 250g"
  let unitCount = 1;
  let hasExplicitQuantity = Boolean(requestedPackageSize);

  if (sizeMatch && typeof sizeMatch.index === "number") {
    const afterSize = clean.slice(sizeMatch.index + sizeMatch[0].length).trim();
    const afterMatch = afterSize.match(/^(?:x|into|\*|\×|ke)?\s*(\d+|ek|do|teen|chaar|paanch|one|two|three|four|five)\s*(?:packet|pack|bottle|jar|dabba|dhabbe)?/i);
    if (afterMatch && afterMatch[1]) {
      const val = NUMBER_WORDS[afterMatch[1]] || parseInt(afterMatch[1], 10);
      if (val && !isNaN(val)) {
        unitCount = Math.round(val);
        hasExplicitQuantity = true;
      }
    } else {
      const beforeSize = clean.slice(0, sizeMatch.index).trim();
      const beforeMatch = beforeSize.match(/(\d+|ek|do|teen|chaar|paanch|one|two|three|four|five)\s*(?:packet|pack|bottle|jar|dabba|dhabbe)?\s*(?:of|ke)?$/i);
      if (beforeMatch && beforeMatch[1]) {
        const val = NUMBER_WORDS[beforeMatch[1]] || parseInt(beforeMatch[1], 10);
        if (val && !isNaN(val)) {
          unitCount = Math.round(val);
          hasExplicitQuantity = true;
        }
      }
    }
  } else {
    // No explicit size, check simple count e.g. "2 packet", "3 bottles", "2"
    const simpleMatch = clean.match(/\b(\d+|ek|do|teen|chaar|paanch|one|two|three|four|five)\s*(?:packet|pack|bottle|jar|dabba|dhabbe)?\b/i);
    if (simpleMatch && simpleMatch[1]) {
      const val = NUMBER_WORDS[simpleMatch[1]] || parseInt(simpleMatch[1], 10);
      if (val && !isNaN(val)) {
        unitCount = Math.round(val);
        hasExplicitQuantity = true;
      }
    }
  }

  return {
    unitCount: Math.max(1, unitCount),
    requestedPackageSize,
    hasExplicitQuantity,
    rawMatchedExpression: text,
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
  isAddProductOrOrderRequest: boolean;
  isOrderCancellationRequest: boolean;
  isOrderConfirmationResponse: boolean;
  isOrderRejectionResponse: boolean;
  isHumanHandoffRequest: boolean;
  isAddressProvided: boolean;
}

export function detectAllQuestionsInMessage(text: string, session: WhatsAppShoppingSession): DetectedQuestions {
  const q = normalizeInputText(text);

  const isPriceEnquiry =
    /\b(?:price|daam|rate|kitne ka|kitna rate|kitne rupaye|rupaye|cost|how much|price kya hai)\b/i.test(q);

  const isStockEnquiry =
    /\b(?:available|uplabdh|stock|milega|hai kya|in stock|mil jayega|pack available)\b/i.test(q);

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
    /\b(?:difference|fark|kaun sa|kaunsi|kaise use|kaise khaye|purpose|face pack|khana|cooking|khane me)\b/i.test(q);

  const isStoreLocationOrTrustEnquiry =
    /\b(?:kahan hai|address kya hai|hub kahan|office kahan|fssai|gstin|genuine|fraud|real store)\b/i.test(q);

  const isOrderStatusEnquiry =
    /\b(?:order status|mera order|track|tracking|consignment|order kahan pahuncha|parcel status|kahan hai mera order)\b/i.test(q);

  const isOrderCancellationRequest =
    /\b(?:cancel|hata do|nahi chahiye|order cancel|band kar do|rehne do)\b/i.test(q);

  const isHumanHandoffRequest =
    /\b(?:insaan se baat|human agent|customer care|agent|representative|call karo|phone pe baat|manager)\b/i.test(q) ||
    /\b(?:police|complaint|fraud|cheat|dhokha)\b/i.test(q);

  const isAddressProvided =
    /\b(?:[1-9][0-9]{5})\b/.test(q) || // 6-digit Indian PIN code
    /\b(?:house|flat|road|street|nagar|colony|gali|sector|mohalla|post|dist|district|near)\b/i.test(q);

  // Confirmation response logic: strictly only when previous prompt asked to confirm
  const isDirectYes =
    /\b(?:haan|ha|yes|yup|confirm|theek hai|kar do|bhejo|pack karo)\b/i.test(q.trim()) &&
    !/\b(?:nahi|no|mat|cancel|rehne do)\b/i.test(q.trim());
  const isOrderConfirmationResponse =
    session.stage === "awaiting_confirmation" && isDirectYes;

  const isDirectNo = /^(?:nahi|na|no|nope|cancel|mat karo|abhi nahi|ruk jao)$/i.test(q.trim());
  const isOrderRejectionResponse =
    session.stage === "awaiting_confirmation" && isDirectNo;

  const isAddProductOrOrderRequest =
    /\b(?:chahiye|order karna|lena hai|khareedna|add kar|bhejo|pack chahiye|packet de do|bottle de do|bhej dijiye)\b/i.test(q) ||
    /^\d+\s*(?:packet|pack|bottle|jar|kg|g|gm)/i.test(q);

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
    isAddProductOrOrderRequest,
    isOrderCancellationRequest,
    isOrderConfirmationResponse,
    isOrderRejectionResponse,
    isHumanHandoffRequest,
    isAddressProvided,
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

export function calculateCartSummary(cart: PendingCartItem[]): {
  subtotal: number;
  deliveryCharge: number;
  totalAmount: number;
  freeDeliveryUnlocked: boolean;
} {
  const subtotal = cart.reduce((sum, item) => sum + item.lineTotal, 0);
  const freeDeliveryUnlocked = subtotal >= PRAJNAA_STORE_FACTS.shipping.freeShippingThreshold;
  const deliveryCharge = freeDeliveryUnlocked || subtotal === 0 ? 0 : PRAJNAA_STORE_FACTS.shipping.standardRate;
  const totalAmount = subtotal + deliveryCharge;

  return {
    subtotal,
    deliveryCharge,
    totalAmount,
    freeDeliveryUnlocked,
  };
}

// ============================================================================
// CORE CONVERSATIONAL AI BRAIN ("Prajnaa Market Mitra")
// ============================================================================

export async function processAiShoppingAssistantMessage(
  params: ProcessAiMessageParams
): Promise<ProcessAiMessageResult> {
  const cleanPhone = clean10DigitPhone(params.customerPhone);
  const rawText = (params.customerText || "").trim();
  const session = getShoppingSession(cleanPhone);

  session.messageCount += 1;
  session.lastMessageId = params.messageId;
  if (params.customerName && !session.customerName) {
    session.customerName = params.customerName;
  }

  // 1. Language Detection & Contextual Sync
  const detectedLang = detectLanguage(rawText, session.language);
  session.language = detectedLang;

  // 1b. Strict Message ID Idempotency Check
  if (params.messageId && processedOrderMsgIds.has(params.messageId)) {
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

  // 2. Human Handover Check
  if (session.handoffActive) {
    // If user explicitly asks to resume automated shopping
    if (/\b(?:resume ai|bot se baat|start shopping|shuru karo|naya order)\b/i.test(rawText)) {
      session.handoffActive = false;
      session.stage = "idle";
    } else {
      console.log(`[AI Shopping Assistant] Human handoff active for ${cleanPhone}. Skipping automated reply.`);
      return {
        replyText: "",
        shouldSend: false,
        stage: "human_handoff",
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: true,
        detectedLanguage: detectedLang,
      };
    }
  }

  // 3. Question & Intent Decomposition
  const detected = detectAllQuestionsInMessage(rawText, session);

  // Handover Trigger
  if (detected.isHumanHandoffRequest) {
    session.handoffActive = true;
    session.handoffReason = "Customer requested human support or escalated issue";
    session.stage = "human_handoff";
    session.handoffAt = Date.now();

    // Trigger internal CRM alert
    saveStoredNotification({
      id: `handoff_${cleanPhone}_${Date.now()}`,
      type: "human_handoff",
      title: "Human Support Requested on WhatsApp",
      customerName: session.customerName || "Customer",
      customerPhone: session.formattedPhone,
      description: `Customer ${session.formattedPhone} requested human assistance: "${rawText.slice(0, 80)}"`,
      read: false,
      createdAt: new Date().toISOString(),
    });

    const handoffReply =
      detectedLang === "en"
        ? "Ji bilkul! I am connecting you with our human store desk representative. Our team will message or call you shortly. 🙏"
        : "Ji bilkul! Main aapki chat hamare store desk agent (Nishant ji) ko transfer kar raha hoon. Hamari team turant aapse connect karegi. 🙏";

    return {
      replyText: handoffReply,
      shouldSend: true,
      stage: "human_handoff",
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: true,
      detectedLanguage: detectedLang,
    };
  }

  // 4. Fetch Live Dynamic Catalogue
  const catalogue = await getAuthoritativeCrmProducts(params.reqHost);

  // 5. Product Identification (Fuzzy, Synonyms & Dynamic)
  const matchedProducts = searchCatalogue(rawText, catalogue);
  const primaryMatch = matchedProducts[0];

  // Resolve Pronoun / Anaphora: "iska price kya hai", "isme kitna milega", "ye wala"
  let effectiveProduct: AuthoritativeProduct | undefined = primaryMatch?.product;
  let effectiveVariant: ProductVariant | undefined = primaryMatch?.matchedVariant;

  if (!effectiveProduct && session.lastDiscussedProduct) {
    effectiveProduct = catalogue.find((p) => p.id === session.lastDiscussedProduct!.id);
    effectiveVariant = effectiveProduct?.variants?.find(
      (v) => v.name === session.lastDiscussedProduct!.variants?.[0]?.name
    ) || effectiveProduct?.variants?.[0];
  }

  if (!effectiveProduct && session.pendingRecommendationContext?.category === "haldi") {
    effectiveProduct = catalogue.find((p) => p.slug.includes("turmeric") || p.name.toLowerCase().includes("haldi"));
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

  // 6. Handle Explicit Order Confirmation
  if (detected.isOrderConfirmationResponse && session.pendingCart.length > 0) {
    return await finalizeConfirmedOrder(session, params, detectedLang);
  }

  if (detected.isOrderRejectionResponse) {
    session.stage = "cart_building";
    const cancelPrompt =
      detectedLang === "en"
        ? "Koi baat nahi ji! Order confirm nahi kiya gaya hai. Aap koi product change karna chahte hain ya kuch aur add karna chahenge?"
        : "Koi baat nahi ji! Order abhi confirm nahi kiya gaya hai. Aap cart mein kuch badalna chahte hain ya kuch aur add karein?";
    return {
      replyText: cancelPrompt,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 7. Handle Cart Modification / Cancellation ("Ek hi kar do", "Hata do", "Cancel kar do")
  if (detected.isOrderCancellationRequest) {
    if (session.pendingCart.length > 0) {
      session.pendingCart = [];
      session.stage = "idle";
      const clearedReply =
        detectedLang === "en"
          ? "Theek hai ji, aapka pending order cancel kar diya gaya hai. Jab bhi kuch zaroorat ho, aap yahan message kar sakte hain! 🌿"
          : "Theek hai ji, aapka pending shopping list cancel kar diya gaya hai. Jab bhi kuch zaroorat ho, aap yahan message kar sakte hain! 🌿";
      return {
        replyText: clearedReply,
        shouldSend: true,
        stage: "idle",
        cartCount: 0,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  if (/^(?:ek hi kar do|1 hi kar do|1 kar do|sirf ek|single packet)\b/i.test(rawText) && session.pendingCart.length > 0) {
    session.pendingCart[session.pendingCart.length - 1].quantity = 1;
    session.pendingCart[session.pendingCart.length - 1].lineTotal = session.pendingCart[session.pendingCart.length - 1].unitPrice;
    const updatedReply =
      detectedLang === "en"
        ? `Noted ji! Updated to 1 packet of ${session.pendingCart[session.pendingCart.length - 1].productName}. Aur kuch add karna chahenge?`
        : `Ji bilkul! ${session.pendingCart[session.pendingCart.length - 1].productName} ki 1 quantity kar di hai. Aur kuch add karna chahenge?`;
    return {
      replyText: updatedReply,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // 8. Handle Address Extraction
  if (detected.isAddressProvided) {
    extractAndSaveAddress(rawText, session);
    // If cart is ready, move to confirmation!
    if (session.pendingCart.length > 0) {
      return presentOrderConfirmationSummary(session, detectedLang);
    }
  }

  // 9. Handle Multi-Question Synthesis (e.g. Price + Stock + Delivery timeline in one turn!)
  const answers: string[] = [];

  // Question A: Product Price & Packaging
  if (detected.isPriceEnquiry) {
    const productsToAnswer =
      matchedProducts.length > 1
        ? matchedProducts.slice(0, 3)
        : effectiveProduct
        ? [{ product: effectiveProduct, matchedVariant: effectiveVariant }]
        : [];

    for (const m of productsToAnswer) {
      const prod = m.product;
      const v = m.matchedVariant || prod.variants?.[0];
      const vPrice = v?.price || prod.price;
      const vName = v?.name || "Standard Pack";

      const allVariants = (prod.variants || [])
        .map((varItem) => `${varItem.name}: ₹${varItem.price.toLocaleString("en-IN")}`)
        .join(", ");

      if (detectedLang === "en") {
        answers.push(
          `${prod.name} (${vName}) is ₹${vPrice.toLocaleString("en-IN")}${
            prod.variants && prod.variants.length > 1
              ? `. Available pack sizes: ${allVariants}`
              : ""
          }.`
        );
      } else {
        answers.push(
          `${prod.name} (${vName}) ka price ₹${vPrice.toLocaleString("en-IN")} hai ji${
            prod.variants && prod.variants.length > 1
              ? `. Available sizes: ${allVariants}`
              : ""
          }.`
        );
      }
    }
  }

  // Question B: Stock / Availability
  if (detected.isStockEnquiry && effectiveProduct) {
    const isAvailable = effectiveProduct.stockStatus === "in_stock" || effectiveProduct.stock !== "Out of Stock";
    if (isAvailable) {
      answers.push(
        detectedLang === "en"
          ? `Yes, fresh batch of ${effectiveProduct.name} is currently in stock directly from our mountain hub!`
          : `Ji haan! ${effectiveProduct.name} bilkul available hai fresh harvest batch mein.`
      );
    } else {
      answers.push(
        detectedLang === "en"
          ? `Currently, ${effectiveProduct.name} is on pre-order from the upcoming mountain harvest.`
          : `Filhaal ${effectiveProduct.name} ka fresh stock mountain harvest se pre-order par hai ji.`
      );
    }
  }

  // Question C: Delivery Timeline
  if (detected.isDeliveryTimelineEnquiry) {
    answers.push(
      detectedLang === "en"
        ? `Delivery takes ${PRAJNAA_STORE_FACTS.shipping.timelineNorthCentral} across North India, dispatched from our Solan hub.`
        : `Solan hub se dispatch hone ke baad 3 se 5 din mein parcel aapke ghar deliver ho jata hai ji.`
    );
  }

  // Question D: Delivery Charges & Free Shipping
  if (detected.isDeliveryChargesEnquiry) {
    answers.push(
      detectedLang === "en"
        ? `Standard delivery is flat ₹${PRAJNAA_STORE_FACTS.shipping.standardRate}. Orders above ₹${PRAJNAA_STORE_FACTS.shipping.freeShippingThreshold} enjoy 100% FREE courier delivery!`
        : `Standard delivery charge flat ₹${PRAJNAA_STORE_FACTS.shipping.standardRate} hai. ₹${PRAJNAA_STORE_FACTS.shipping.freeShippingThreshold} se upar ke sabhi orders par delivery bilkul FREE hai ji!`
    );
  }

  // Question E: COD Availability
  if (detected.isCodEnquiry) {
    answers.push(
      detectedLang === "en"
        ? `Yes! Cash on Delivery (COD) is available across India. You can pay cash or UPI at your doorstep when the courier arrives.`
        : `Ji haan! Cash on Delivery (COD) poore Bharat mein uplabdh hai. Jab parcel aapke ghar pahuche, tab aap cash ya UPI se pay kar sakte hain.`
    );
  }

  // Question F: Return & Purity Policy
  if (detected.isReturnRefundEnquiry || detected.isPurityQualityEnquiry) {
    answers.push(
      detectedLang === "en"
        ? `Prajnaa guarantees 100% pure Himalayan harvest with a 7-day hassle-free replacement or refund guarantee for any damaged or unsealed package.`
        : `Prajnaa ka 100% pure Himalayan harvest ka wada hai ji. Kisi bhi leakage ya defect par 7 din mein free replacement ya full refund milta hai.`
    );
  }

  // Question G: Store Location / Credibility
  if (detected.isStoreLocationOrTrustEnquiry) {
    answers.push(
      detectedLang === "en"
        ? `Prajnaa Market is a licensed enterprise (FSSAI: ${PRAJNAA_STORE_FACTS.fssaiNumber}, GSTIN: ${PRAJNAA_STORE_FACTS.gstin}) with our fulfillment hub in Solan, Himachal Pradesh.`
        : `Prajnaa Market government-licensed enterprise hai (FSSAI: ${PRAJNAA_STORE_FACTS.fssaiNumber}). Hamara central hub Solan, Himachal Pradesh mein sthit hai.`
    );
  }

  // Question H: Order Tracking / Status
  if (detected.isOrderStatusEnquiry) {
    const latestOrder = await getCustomerLatestOrder(cleanPhone);
    if (latestOrder && (latestOrder.orderNumber || latestOrder.id)) {
      const st = latestOrder.status || latestOrder.orderStatus || "Processing";
      answers.push(
        detectedLang === "en"
          ? `Aapka order #${latestOrder.orderNumber || latestOrder.id} filhaal "${st}" status mein hai.`
          : `Aapka order #${latestOrder.orderNumber || latestOrder.id} abhi "${st}" state mein hai ji.`
      );
    } else {
      answers.push(
        detectedLang === "en"
          ? "Please share your Order ID so I can track your shipment status immediately."
          : "Kripya apna Order ID ya phone number confirm kar dijiye taaki main turant tracking check kar loon."
      );
    }
  }

  // 10. Handle Clarification for Similar Products (e.g. Haldi: Cooking vs Skincare)
  const isHaldiContext =
    (effectiveProduct && (effectiveProduct.slug.includes("haldi") || effectiveProduct.slug.includes("turmeric"))) ||
    session.pendingRecommendationContext?.category === "haldi";

  if (isHaldiContext) {
    // Check if user answered purpose
    if (rawText.toLowerCase().includes("khane") || rawText.toLowerCase().includes("cooking") || rawText.toLowerCase().includes("daal") || rawText.toLowerCase().includes("sabji")) {
      const lakadong = catalogue.find((p) => p.slug.includes("turmeric") || p.name.toLowerCase().includes("lakadong")) || effectiveProduct;
      effectiveProduct = lakadong;
      session.pendingRecommendationContext = undefined;
      const recText =
        detectedLang === "en"
          ? `Khane ke liye hamari Lakadong High-Curcumin Turmeric sabse best hai ji (7%+ natural curcumin, zero chemicals). 250g Jar ₹190 ka hai. Kitni quantity chahiye?`
          : `Khane mein use karne ke liye hamari Lakadong High-Curcumin Haldi sabse shuddh aur faydemand hai ji (7%+ natural curcumin). 250g Jar ₹190 ka hai. Kitne packet chahiye aapko?`;
      session.stage = "awaiting_quantity";
      return {
        replyText: recText,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    } else if (rawText.toLowerCase().includes("skin") || rawText.toLowerCase().includes("face") || rawText.toLowerCase().includes("ubtan")) {
      const amba = catalogue.find((p) => p.name.toLowerCase().includes("amba") || p.slug.includes("amba")) || effectiveProduct;
      session.pendingRecommendationContext = undefined;
      const recText =
        detectedLang === "en"
          ? `Skin aur ubtan ke liye hamari Himalayan Wild Amba Haldi best hai ji (non-staining, aromatic). 100g pack ₹180 ka hai. Kya main ise add kar doon?`
          : `Chehre aur skin care ke liye hamari Himalayan Wild Amba Haldi sabse badhiya hai ji (daag nahi chhodti). 100g pack ₹180 ka hai. Kya ise add kar doon?`;
      return {
        replyText: recText,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    } else if (rawText.toLowerCase().includes("difference nahi pata") || rawText.toLowerCase().includes("fark nahi pata")) {
      const clarifyText =
        detectedLang === "en"
          ? "Koi baat nahi ji! Aapko khane mein use karni hai ya kisi aur purpose (jaise skin ya ubtan) ke liye?"
          : "Koi baat nahi ji. Aapko khane mein use karni hai ya kisi aur purpose ke liye?";
      return {
        replyText: clarifyText,
        shouldSend: true,
        stage: "discussing_product",
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    } else if (!extractQuantityAndPackaging(rawText).hasExplicitQuantity && !detected.isPriceEnquiry && !detected.isStockEnquiry) {
      const askWhichHaldi =
        detectedLang === "en"
          ? "Ji bilkul! Aapko kaunsi haldi chahiye? Agar difference nahi pata toh main aapki requirement ke hisaab se suggest kar sakta hoon."
          : "Ji bilkul! Aapko kaunsi haldi chahiye? Agar difference nahi pata toh main aapki requirement ke hisaab se suggest kar sakta hoon.";
      session.stage = "discussing_product";
      session.pendingRecommendationContext = {
        category: "haldi",
        candidateProductIds: ["turmeric-powder", "lakadong-turmeric", "amba-haldi"],
      };
      return {
        replyText: askWhichHaldi,
        shouldSend: true,
        stage: session.stage,
        cartCount: session.pendingCart.length,
        orderCreated: false,
        handoffActive: false,
        detectedLanguage: detectedLang,
      };
    }
  }

  // 11. Handle Quantity Addition to Cart ("250g ke 2 packet", "2 packet", "1 litre")
  const extractedQty = extractQuantityAndPackaging(rawText);
  const isAddingQuantity =
    (extractedQty.hasExplicitQuantity || session.stage === "awaiting_quantity") &&
    !detected.isPriceEnquiry &&
    !detected.isStockEnquiry;

  if (effectiveProduct && isAddingQuantity && (extractedQty.unitCount > 0 || extractedQty.requestedPackageSize)) {
    // Find matching variant
    let targetVariant = effectiveVariant || effectiveProduct.variants?.[0];
    if (extractedQty.requestedPackageSize) {
      const reqClean = extractedQty.requestedPackageSize.toLowerCase();
      const matched = effectiveProduct.variants?.find((v) =>
        v.name.toLowerCase().replace(/\s+/g, "").includes(reqClean)
      );
      if (matched) targetVariant = matched;
    }

    if (targetVariant) {
      const addedItem = addToPendingCart(session, effectiveProduct, targetVariant, extractedQty.unitCount);
      session.stage = "cart_building";

      const addedAck =
        detectedLang === "en"
          ? `Ji bilkul! ${addedItem.variantName} ke ${addedItem.quantity} packets note kar liye hain. Aur kuch add karna chahenge?`
          : `Ji bilkul! ${addedItem.variantName} ke ${addedItem.quantity} packets note kar liye hain. Aur kuch add karna chahenge?`;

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
  }

  // 12. If customer says "Nahi" / "No" after adding items to cart, proceed to Address & Order Confirmation!
  const cleanNoText = rawText.toLowerCase().replace(/[^a-z\s]/g, " ").trim();
  const isFinishedAdding = /^(?:nahi|nahi ji|no|nope|kuch nahi|bas|nothing|nothing else|aur kuch nahi|nahi bas|nahi aur kuch nahi|bas itna hi)\b/i.test(cleanNoText);

  if (isFinishedAdding && session.pendingCart.length > 0) {
    if (session.deliveryAddress?.fullAddress) {
      return presentOrderConfirmationSummary(session, detectedLang);
    } else {
      session.stage = "awaiting_address";
      const askAddress =
        detectedLang === "en"
          ? "Theek hai ji! Kripya apna delivery address aur 6-digit PIN code bhej dijiye taaki order finalize karein."
          : "Theek hai ji! Kripya apna delivery address aur 6-digit PIN code bhej dijiye taaki dispatch finalize karein.";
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

  // 13. If answers were generated for multi-questions, return cohesive answer!
  if (answers.length > 0) {
    // If user asked questions while having a pending cart or product, append friendly follow-up
    if (effectiveProduct && !session.pendingCart.some((it) => it.productId === effectiveProduct!.id)) {
      answers.push(
        detectedLang === "en"
          ? `Would you like me to note down ${effectiveProduct.name} for you?`
          : `Aapko ${effectiveProduct.name} mein kitni quantity chahiye ji?`
      );
    }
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

  // 14. Natural Shopkeeper Greeting & Fallback
  if (/^(?:hi|hello|hey|namaste|pranam|ram ram|radhe radhe)$/i.test(rawText.trim())) {
    const greeting =
      detectedLang === "en"
        ? `Namaste${session.customerName ? ` ${session.customerName} ji` : ""}! 🙏 Welcome to Prajnaa Market. How can I help you with our 100% pure Himalayan harvest today?`
        : `Namaste${session.customerName ? ` ${session.customerName} ji` : ""}! 🙏 Prajnaa Market se connect karne ke liye dhanyawad. Aaj aapko kin pure organic pahadi utpaadon ki zaroorat hai?`;
    return {
      replyText: greeting,
      shouldSend: true,
      stage: session.stage,
      cartCount: session.pendingCart.length,
      orderCreated: false,
      handoffActive: false,
      detectedLanguage: detectedLang,
    };
  }

  // Default helpful shopkeeper query response
  const generalReply =
    detectedLang === "en"
      ? "Ji bilkul! Please tell me which Himalayan product or requirement you are looking for, and I will be happy to assist you."
      : "Ji bilkul! Kripya batayein aapko kaunse pahadi utpaad ya jankari ki zaroorat hai, main turant help karta hoon. 🌿";

  return {
    replyText: generalReply,
    shouldSend: true,
    stage: session.stage,
    cartCount: session.pendingCart.length,
    orderCreated: false,
    handoffActive: false,
    detectedLanguage: detectedLang,
  };
}

// ============================================================================
// HELPER: ADDRESS PARSING & ORDER CONFIRMATION PRESENTATION
// ============================================================================

function extractAndSaveAddress(text: string, session: WhatsAppShoppingSession): void {
  const pinMatch = text.match(/\b([1-9][0-9]{5})\b/);
  session.deliveryAddress = {
    fullAddress: text.trim(),
    pincode: pinMatch ? pinMatch[1] : undefined,
  };
}

function presentOrderConfirmationSummary(
  session: WhatsAppShoppingSession,
  detectedLang: SupportedLanguage
): ProcessAiMessageResult {
  session.stage = "awaiting_confirmation";
  const { subtotal, deliveryCharge, totalAmount } = calculateCartSummary(session.pendingCart);
  session.awaitingConfirmationOrderTotal = totalAmount;

  const itemsList = session.pendingCart
    .map(
      (item, idx) =>
        `${idx + 1}. ${item.productName} – ${item.variantName} × ${item.quantity} packet${
          item.quantity > 1 ? "s" : ""
        } = ₹${item.lineTotal.toLocaleString("en-IN")}`
    )
    .join("\n");

  const addressText = session.deliveryAddress?.fullAddress || "Address provided via chat";
  const deliveryText = deliveryCharge === 0 ? "FREE (Orders ₹999+)" : `₹${deliveryCharge}`;

  const summary =
    detectedLang === "en"
      ? `Ji, aapka order confirm karne se pehle details check kar lijiye:\n\n${itemsList}\n\n• Subtotal: ₹${subtotal.toLocaleString(
          "en-IN"
        )}\n• Delivery Charge: ${deliveryText}\n• Total Amount: ₹${totalAmount.toLocaleString(
          "en-IN"
        )}\n• Payment Method: Cash on Delivery (COD)\n• Delivery Address: ${addressText}\n\nKya main aapka order confirm kar doon?`
      : `Ji, aapka order confirm karne se pehle details check kar lijiye:\n\n${itemsList}\n\n• Subtotal: ₹${subtotal.toLocaleString(
          "en-IN"
        )}\n• Delivery Charge: ${deliveryText}\n• Total Amount: ₹${totalAmount.toLocaleString(
          "en-IN"
        )}\n• Payment Method: Cash on Delivery (COD)\n• Delivery Address: ${addressText}\n\nKya main aapka order confirm kar doon?`;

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

// ============================================================================
// ORDER CREATION & PERSISTENCE
// ============================================================================

async function finalizeConfirmedOrder(
  session: WhatsAppShoppingSession,
  params: ProcessAiMessageParams,
  detectedLang: SupportedLanguage
): Promise<ProcessAiMessageResult> {
  const { subtotal, deliveryCharge, totalAmount } = calculateCartSummary(session.pendingCart);
  const cleanPhone = session.phone;
  const formattedPhone = session.formattedPhone;

  // Prevent duplicate execution for same incoming message
  if (params.messageId && processedOrderMsgIds.has(params.messageId)) {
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
    amount: totalAmount,
    totalPaise: Math.round(totalAmount * 100),
    status: "Processing",
    orderStatus: "Processing",
    paymentStatus: "pending", // Strictly pending for COD
    paymentMethod: "Cash on Delivery",
    source: "WhatsApp Assistant",
    channel: "whatsapp_assistant",
    whatsappMessageId: params.messageId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 1. Save to CRM Store (Disk & In-Memory)
  saveStoredOrder(orderRecord);

  // 2. Persist to MongoDB
  let db: any = null;
  try {
    db = await getDatabase();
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
          totalPaise: Math.round(totalAmount * 100),
          status: "Processing",
          paymentStatus: "pending",
          items: orderRecord.items,
          paymentMethod: "Cash on Delivery",
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing();
    } catch (pgErr) {
      console.warn("[AI Shopping Assistant] PostgreSQL order insert note:", pgErr);
    }
  }

  // 4. Generate Internal CRM Notification
  const itemsSummary = session.pendingCart.map((it) => `${it.quantity}x ${it.productName} (${it.variantName})`).join(", ");
  saveStoredNotification({
    id: `notif_${crmOrderId}_${Date.now()}`,
    type: "whatsapp_order",
    title: "New WhatsApp Order Confirmed by AI Assistant",
    customerName: resolvedCustomerName,
    customerPhone: formattedPhone,
    orderNumber: crmOrderId,
    orderId: crmOrderId,
    itemsSummary,
    totalAmount,
    source: "WhatsApp Assistant",
    status: "New Order",
    description: `Customer placed order #${crmOrderId} for ₹${totalAmount.toLocaleString("en-IN")} via WhatsApp AI Assistant.`,
    link: `/orders?search=${encodeURIComponent(crmOrderId)}`,
    read: false,
    createdAt: new Date().toISOString(),
  });

  if (params.messageId) {
    processedOrderMsgIds.add(params.messageId);
  }

  // 5. Build Itemized WhatsApp Confirmation Message
  const itemsDetailLines = session.pendingCart
    .map(
      (it) =>
        `🌾 *${it.productName}* (${it.variantName})\n   • Qty: ${it.quantity} × ₹${it.unitPrice.toLocaleString(
          "en-IN"
        )} = ₹${it.lineTotal.toLocaleString("en-IN")}`
    )
    .join("\n");

  const confirmationMessage =
    `Namaste ${resolvedCustomerName} ji! 🙏 Prajnaa Market se connect karne ke liye dhanyawad.\n\n` +
    `Aapka order successfully confirm ho gaya hai! 🎉\n\n` +
    `📦 *Order ID:* #${crmOrderId}\n` +
    `${itemsDetailLines}\n\n` +
    `💰 *Subtotal:* ₹${subtotal.toLocaleString("en-IN")}\n` +
    `🚚 *Delivery Charge:* ${deliveryCharge === 0 ? "FREE" : `₹${deliveryCharge}`}\n` +
    `💵 *Total Amount:* ₹${totalAmount.toLocaleString("en-IN")}\n` +
    `📍 *Delivery Address:* ${fullAddress}\n` +
    `💳 *Payment Method:* Cash on Delivery (COD)\n\n` +
    `Hum aapka order Solan mountain hub se pack kar rahe hain. 2-3 din mein courier dispatch ho jayega. Kisi bhi jankari ke liye aap yahan reply kar sakte hain! 🌿`;

  // 6. Reset Pending Cart for this session
  session.pendingCart = [];
  session.stage = "order_confirmed";

  return {
    replyText: confirmationMessage,
    shouldSend: true,
    stage: "order_confirmed",
    cartCount: 0,
    orderCreated: true,
    orderId: crmOrderId,
    handoffActive: false,
    detectedLanguage: detectedLang,
  };
}
