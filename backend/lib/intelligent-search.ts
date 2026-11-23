/**
 * PRAJNAA CRM & STOREFRONT — INTELLIGENT SEARCH ENGINE
 * Universal search, autocomplete, fuzzy matching, and multilingual alias resolution.
 * Supports Products, Orders, Customers, Inventory, and Invoices.
 */

export interface SearchScoreResult<T> {
  item: T;
  score: number;
  matchType: "exact" | "sku" | "prefix" | "word_prefix" | "substring" | "alias" | "fuzzy";
  matchedField: string;
  highlightSnippet?: string;
}

export interface ProductSearchRecord {
  id: string;
  name: string;
  slug?: string;
  category?: string;
  price: number;
  stock?: number | string;
  sku?: string;
  image?: string;
  origin?: string;
  variants?: Array<{ id?: string; name: string; price: number; weight_gm?: number }>;
  description?: string;
}

export interface OrderSearchRecord {
  id: string;
  orderNumber: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  orderStatus?: string;
  paymentStatus?: string;
  amount?: number;
  itemsCount?: number;
  subtotal?: number;
  discount?: number;
  shipping?: number;
  paymentMethod?: string;
  date?: string;
  time?: string;
  items?: Array<{ name: string; sku?: string; qty?: number; price?: number; total?: number; weight?: string }>;
  paymentReference?: string;
  shippingAddress?: string;
  [key: string]: any;
}

export interface CustomerSearchRecord {
  id: string;
  name: string;
  phone: string;
  whatsappNumber?: string;
  email?: string;
  city?: string;
  address?: any;
  location?: string;
  state?: string;
  lastMessageText?: string;
  ordersCount?: number;
  totalSpent?: number;
  totalOrders?: number;
  [key: string]: any;
}

export interface GlobalSearchResult {
  query: string;
  products: ProductSearchRecord[];
  orders: OrderSearchRecord[];
  customers: CustomerSearchRecord[];
  totalCount: number;
  suggestedCompletion?: string;
}

// ============================================================================
// 1. COMPREHENSIVE MULTILINGUAL & REGIONAL ALIAS DICTIONARY
// ============================================================================

export const PRODUCT_ALIASES: Record<string, string[]> = {
  // Turmeric / Haldi
  haldi: ["turmeric", "lakadong", "haridra", "haldi powder", "turmeric powder", "हल्दी", "lakadong haldi", "curcumin", "prajnaa haldi"],
  turmeric: ["haldi", "lakadong", "haridra", "turmeric powder", "हल्दी", "curcumin"],
  lakadong: ["haldi", "turmeric", "lakadong haldi", "lakadong turmeric", "high curcumin haldi"],

  // Honey / Shahad
  honey: ["shahad", "shehad", "madhu", "raw honey", "flora honey", "wild honey", "शहद", "himalayan honey", "pure honey", "prajnaa honey"],
  shahad: ["honey", "shehad", "madhu", "raw honey", "flora honey", "शहद"],
  shehad: ["honey", "shahad", "madhu", "raw honey", "शहद"],

  // Almonds / Badam
  almonds: ["almond", "badam", "badaam", "mamra", "mamra badam", "giri", "बादाम", "california badam", "organic almonds", "dry fruits"],
  almond: ["almonds", "badam", "badaam", "mamra", "बादाम"],
  badam: ["almond", "almonds", "badaam", "mamra", "mamra giri", "बादाम"],
  mamra: ["mamra badam", "mamra almonds", "badam", "almonds"],

  // Walnuts / Akhrot
  walnuts: ["walnut", "akhrot", "akroot", "akrot", "akhrot giri", "अखरोट", "dry fruits", "kashmiri akhrot"],
  walnut: ["walnuts", "akhrot", "akroot", "अखरोट"],
  akhrot: ["walnut", "walnuts", "akroot", "akrot", "giri", "अखरोट"],

  // Salt / Namak
  salt: ["namak", "sendha namak", "sendha", "rock salt", "pink salt", "himalayan pink salt", "kala namak", "black salt", "नमक", "lahori namak"],
  namak: ["salt", "sendha", "sendha namak", "rock salt", "pink salt", "kala namak", "black salt", "नमक"],
  sendha: ["sendha namak", "rock salt", "pink salt", "namak", "salt", "vrat namak", "सेंधा नमक"],

  // Oil / Sarson
  oil: ["sarson", "sarson tel", "mustard oil", "kachi ghani", "tel", "oil", "cold pressed oil", "सरसों का तेल", "almond oil", "badam tel"],
  sarson: ["mustard oil", "sarson ka tel", "kachi ghani", "cold pressed mustard oil", "tel", "oil", "सरसों"],
  mustard: ["sarson", "sarson ka tel", "mustard oil", "kachi ghani"],

  // Tea / Chai / Chai Masala
  chai: ["chai masala", "tea", "tea masala", "spiced tea", "masala chai", "चाय", "prajnaa tea", "green tea", "pahadi chai"],
  tea: ["chai", "chai masala", "green tea", "kahwa", "tea masala", "चाय"],
  masala: ["chai masala", "garam masala", "spices", "masala", "मसाला", "haldi"],

  // Apricot / Khubani
  apricot: ["apricots", "khubani", "khumani", "chuli", "chulli", "dried apricots", "खुबानी"],
  khubani: ["apricot", "apricots", "khumani", "chuli", "खुबानी"],

  // Shilajit / Minerals
  shilajit: ["silajit", "shilajeet", "pure shilajit", "himalayan shilajit", "resin", "शिलाजीत"],

  // Ghee / Dairy
  ghee: ["desi ghee", "a2 ghee", "bilona ghee", "cow ghee", "badri cow ghee", "घी"],

  // Saffron / Kesar
  kesar: ["saffron", "keshar", "zafran", "kashmiri kesar", "केसर"],
  saffron: ["kesar", "zafran", "kashmiri saffron", "केसर"],

  // Cardamom / Elaichi
  elaichi: ["cardamom", "green cardamom", "choti elaichi", "badi elaichi", "इलायची"],
  cardamom: ["elaichi", "green cardamom", "black cardamom", "इलायची"],

  // Chilli / Mirch
  mirch: ["chilli", "red chilli", "lal mirch", "pahadi mirch", "मिर्च"],
  chilli: ["mirch", "red chilli", "chili", "chilli powder", "मिर्च"],

  // Rice / Chawal / Red Rice
  rice: ["chawal", "red rice", "pahadi rice", "basmati", "चावल"],
  chawal: ["rice", "red rice", "pahadi chawal", "चावल"],
};

// ============================================================================
// 2. LEVENSHTEIN DISTANCE & FUZZY SPELLING TOLERANCE
// ============================================================================

export function calculateLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = Array.from({ length: lb + 1 }, (_, i) => i);
  let curr = new Array(lb + 1);

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const charA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1,      // insertion
        prev[j] + 1,          // deletion
        prev[j - 1] + cost    // substitution
      );
    }
    const temp = prev;
    prev = curr;
    curr = temp;
  }

  return prev[lb];
}

export const levenshteinDistance = calculateLevenshtein;

// ============================================================================
// 3. INTELLIGENT MATCH SCORER
// ============================================================================

export function scoreSearchMatch(
  targetText: string,
  query: string,
  options?: {
    aliases?: string[];
    isSkuOrId?: boolean;
    fieldName?: string;
  }
): { score: number; matchType: SearchScoreResult<any>["matchType"] } {
  const target = (targetText || "").trim().toLowerCase();
  const q = (query || "").trim().toLowerCase();

  if (!target || !q) return { score: 0, matchType: "substring" };

  // 1. Exact Match (Highest priority)
  if (target === q) {
    return { score: 1000, matchType: "exact" };
  }

  // 2. Exact SKU or ID Match
  if (options?.isSkuOrId && (target === q || target.replace(/[^a-z0-9]/g, "") === q.replace(/[^a-z0-9]/g, ""))) {
    return { score: 950, matchType: "sku" };
  }

  // 3. Starts-with Prefix Match (e.g. "alm" in "Almonds")
  if (target.startsWith(q)) {
    // Reward closer length ratio (e.g. "almo" on "almond" scores higher than on "almond butter extra long")
    const lengthRatio = q.length / target.length;
    return { score: 850 + Math.round(lengthRatio * 50), matchType: "prefix" };
  }

  // 4. Word Prefix Match (e.g. "alm" in "Himalayan Organic Almonds")
  const words = target.split(/[\s\-_/(),]+/);
  for (const word of words) {
    if (word.startsWith(q)) {
      return { score: 750, matchType: "word_prefix" };
    }
  }

  // 5. Substring Match (e.g. "oil" in "Mustard Oil")
  if (target.includes(q)) {
    return { score: 550, matchType: "substring" };
  }

  // 6. Multilingual & Alias Match (e.g. "badam" on Almonds or "tur" on Haldi)
  if (options?.aliases && options.aliases.length > 0) {
    for (const alias of options.aliases) {
      const aliasLower = alias.toLowerCase();
      if (aliasLower === q) {
        return { score: 700, matchType: "alias" };
      }
      if (aliasLower.startsWith(q)) {
        return { score: 650, matchType: "alias" };
      }
      if (aliasLower.includes(q)) {
        return { score: 450, matchType: "alias" };
      }
    }
  }

  // Check reverse alias lookup from dictionary
  for (const [key, aliases] of Object.entries(PRODUCT_ALIASES)) {
    const isKeyMatch = key.startsWith(q) || key.includes(q);
    const isAliasMatch = aliases.some((a) => a.startsWith(q) || a.includes(q));

    if (isKeyMatch || isAliasMatch) {
      if (target.includes(key) || aliases.some((a) => target.includes(a))) {
        return { score: 620, matchType: "alias" };
      }
    }
  }

  // 7. Spelling Tolerance / Fuzzy Matching (Levenshtein Distance)
  // Only apply for queries of 3+ chars to prevent noisy collisions on 1-2 char inputs
  if (q.length >= 3) {
    // Check against individual words
    for (const word of words) {
      if (word.length >= 3) {
        const maxAllowedDist = q.length <= 4 ? 1 : 2;
        const dist = calculateLevenshtein(q, word);
        if (dist <= maxAllowedDist) {
          return { score: 350 - dist * 50, matchType: "fuzzy" };
        }
      }
    }

    // Check fuzzy match against whole target if lengths are close
    if (Math.abs(target.length - q.length) <= 2) {
      const dist = calculateLevenshtein(q, target);
      if (dist <= 2) {
        return { score: 320 - dist * 50, matchType: "fuzzy" };
      }
    }
  }

  return { score: 0, matchType: "substring" };
}

// ============================================================================
// 4. PRODUCT SEARCH & RANKING
// ============================================================================

export function searchProductsIntelligent<T extends ProductSearchRecord>(
  products: T[],
  query: string,
  limit = 20
): SearchScoreResult<T>[] {
  const cleanQ = (query || "").trim().toLowerCase();
  if (!cleanQ || cleanQ.length < 2) return [];

  const results: SearchScoreResult<T>[] = [];

  for (const p of products) {
    let bestScore = 0;
    let bestType: SearchScoreResult<T>["matchType"] = "substring";
    let bestField = "name";

    // 1. Check Name
    const nameScore = scoreSearchMatch(p.name, cleanQ, { fieldName: "name" });
    if (nameScore.score > bestScore) {
      bestScore = nameScore.score;
      bestType = nameScore.matchType;
      bestField = "name";
    }

    // 2. Check SKU / ID
    if (p.sku || p.id) {
      const skuScore = scoreSearchMatch(p.sku || p.id, cleanQ, { isSkuOrId: true, fieldName: "sku" });
      if (skuScore.score > bestScore) {
        bestScore = skuScore.score;
        bestType = skuScore.matchType;
        bestField = "sku";
      }
    }

    // 3. Check Category
    if (p.category) {
      const catScore = scoreSearchMatch(p.category, cleanQ, { fieldName: "category" });
      if (catScore.score * 0.8 > bestScore) {
        bestScore = Math.round(catScore.score * 0.8);
        bestType = catScore.matchType;
        bestField = "category";
      }
    }

    // 4. Check Variants
    if (p.variants && p.variants.length > 0) {
      for (const v of p.variants) {
        const vScore = scoreSearchMatch(v.name, cleanQ, { fieldName: "variant" });
        if (vScore.score * 0.9 > bestScore) {
          bestScore = Math.round(vScore.score * 0.9);
          bestType = vScore.matchType;
          bestField = `variant (${v.name})`;
        }
      }
    }

    // 5. Check Origin
    if (p.origin) {
      const origScore = scoreSearchMatch(p.origin, cleanQ, { fieldName: "origin" });
      if (origScore.score * 0.7 > bestScore) {
        bestScore = Math.round(origScore.score * 0.7);
        bestType = origScore.matchType;
        bestField = "origin";
      }
    }

    if (bestScore > 0) {
      results.push({
        item: p,
        score: bestScore,
        matchType: bestType,
        matchedField: bestField,
      });
    }
  }

  // Sort descending by relevance score, then alphabetically
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.item.name.localeCompare(b.item.name);
  });

  return results.slice(0, limit);
}

// ============================================================================
// 5. ORDER SEARCH & RANKING
// ============================================================================

export function searchOrdersIntelligent<T extends OrderSearchRecord>(
  orders: T[],
  query: string,
  limit = 20
): SearchScoreResult<T>[] {
  const cleanQ = (query || "").trim().toLowerCase();
  if (!cleanQ || cleanQ.length < 2) return [];

  const cleanNumQ = cleanQ.replace(/\D/g, "");
  const results: SearchScoreResult<T>[] = [];

  for (const o of orders) {
    let bestScore = 0;
    let bestType: SearchScoreResult<T>["matchType"] = "substring";
    let bestField = "orderNumber";

    // 1. Order Number / ID
    const ordNumClean = (o.orderNumber || o.id || "").toLowerCase();
    const ordScore = scoreSearchMatch(ordNumClean, cleanQ, { isSkuOrId: true });
    if (ordScore.score > bestScore) {
      bestScore = ordScore.score;
      bestType = ordScore.matchType;
      bestField = "orderNumber";
    }

    // 2. Customer Name
    const nameScore = scoreSearchMatch(o.customerName || "", cleanQ);
    if (nameScore.score > bestScore) {
      bestScore = nameScore.score;
      bestType = nameScore.matchType;
      bestField = "customerName";
    }

    // 3. Customer Phone
    const phoneClean = (o.customerPhone || "").replace(/\D/g, "");
    if (cleanNumQ.length >= 3 && phoneClean.includes(cleanNumQ)) {
      const phoneScore = phoneClean.endsWith(cleanNumQ) ? 800 : 600;
      if (phoneScore > bestScore) {
        bestScore = phoneScore;
        bestType = "substring";
        bestField = "customerPhone";
      }
    }

    // 4. Products in Order
    if (o.items && o.items.length > 0) {
      for (const it of o.items) {
        const itemScore = scoreSearchMatch(it.name, cleanQ);
        if (itemScore.score * 0.85 > bestScore) {
          bestScore = Math.round(itemScore.score * 0.85);
          bestType = itemScore.matchType;
          bestField = `item (${it.name})`;
        }
        if (it.sku) {
          const skuScore = scoreSearchMatch(it.sku, cleanQ, { isSkuOrId: true });
          if (skuScore.score * 0.9 > bestScore) {
            bestScore = Math.round(skuScore.score * 0.9);
            bestType = skuScore.matchType;
            bestField = `sku (${it.sku})`;
          }
        }
      }
    }

    // 5. Status & Payment
    const statusScore = scoreSearchMatch(o.orderStatus || "", cleanQ);
    if (statusScore.score * 0.7 > bestScore) {
      bestScore = Math.round(statusScore.score * 0.7);
      bestType = statusScore.matchType;
      bestField = "orderStatus";
    }

    // 6. Payment Reference / Transaction ID
    if (o.paymentReference) {
      const refScore = scoreSearchMatch(o.paymentReference, cleanQ, { isSkuOrId: true });
      if (refScore.score > bestScore) {
        bestScore = refScore.score;
        bestType = refScore.matchType;
        bestField = "paymentReference";
      }
    }

    if (bestScore > 0) {
      results.push({
        item: o,
        score: bestScore,
        matchType: bestType,
        matchedField: bestField,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

// ============================================================================
// 6. CUSTOMER SEARCH & RANKING
// ============================================================================

export function searchCustomersIntelligent<T extends CustomerSearchRecord>(
  customers: T[],
  query: string,
  limit = 20
): SearchScoreResult<T>[] {
  const cleanQ = (query || "").trim().toLowerCase();
  if (!cleanQ || cleanQ.length < 2) return [];

  const cleanNumQ = cleanQ.replace(/\D/g, "");
  const results: SearchScoreResult<T>[] = [];

  for (const c of customers) {
    let bestScore = 0;
    let bestType: SearchScoreResult<T>["matchType"] = "substring";
    let bestField = "name";

    // 1. Customer Name
    const nameScore = scoreSearchMatch(c.name, cleanQ);
    if (nameScore.score > bestScore) {
      bestScore = nameScore.score;
      bestType = nameScore.matchType;
      bestField = "name";
    }

    // 2. Phone / WhatsApp
    const phoneClean = (c.phone || c.whatsappNumber || "").replace(/\D/g, "");
    if (cleanNumQ.length >= 3 && phoneClean.includes(cleanNumQ)) {
      const phoneScore = phoneClean.endsWith(cleanNumQ) ? 850 : 650;
      if (phoneScore > bestScore) {
        bestScore = phoneScore;
        bestType = "substring";
        bestField = "phone";
      }
    }

    // 3. Email
    if (c.email) {
      const emailScore = scoreSearchMatch(c.email, cleanQ);
      if (emailScore.score * 0.8 > bestScore) {
        bestScore = Math.round(emailScore.score * 0.8);
        bestType = emailScore.matchType;
        bestField = "email";
      }
    }

    // 4. Address / City / Location
    const rawAddr = (c as any).address;
    const addrStr = typeof rawAddr === "object" && rawAddr ? Object.values(rawAddr).join(" ") : String(rawAddr || "");
    const locationCombined = [
      (c as any).location,
      c.city,
      addrStr,
      (c as any).state,
    ]
      .filter(Boolean)
      .join(" ");

    if (locationCombined) {
      const cityScore = scoreSearchMatch(locationCombined, cleanQ);
      if (cityScore.score * 0.7 > bestScore) {
        bestScore = Math.round(cityScore.score * 0.7);
        bestType = cityScore.matchType;
        bestField = "address";
      }
    }

    // 5. Customer ID
    if (c.id) {
      const idScore = scoreSearchMatch(c.id, cleanQ, { isSkuOrId: true });
      if (idScore.score > bestScore) {
        bestScore = idScore.score;
        bestType = idScore.matchType;
        bestField = "id";
      }
    }

    if (bestScore > 0) {
      results.push({
        item: c,
        score: bestScore,
        matchType: bestType,
        matchedField: bestField,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

// ============================================================================
// 7. AUTOCOMPLETE GHOST COMPLETION PREDICTOR
// ============================================================================

export function computeAutocompleteGhostSuffix(
  paramA: string,
  paramB: string | string[]
): string {
  let query = "";
  let candidates: string[] = [];

  if (Array.isArray(paramB)) {
    query = paramA || "";
    candidates = paramB;
  } else if (typeof paramB === "string") {
    const sA = (paramA || "").trim();
    const sB = (paramB || "").trim();
    // If one is clearly a multi-word or longer title and the other is a short prefix
    if (sA.length <= sB.length) {
      query = sA;
      candidates = [sB];
    } else {
      query = sB;
      candidates = [sA];
    }
  }

  const q = query.trim().toLowerCase();
  if (!q || q.length < 2) return "";

  // 1. Find candidate starting with query
  for (const c of candidates) {
    if (!c) continue;
    const cLower = c.trim().toLowerCase();
    if (cLower.startsWith(q)) {
      return c.slice(q.length);
    }
    // Check word-start prefix
    const words = c.split(/\s+/);
    for (const w of words) {
      if (w.toLowerCase().startsWith(q)) {
        return w.slice(q.length);
      }
    }
  }

  // 2. Check alias prefix
  for (const [key, aliases] of Object.entries(PRODUCT_ALIASES)) {
    if (key.startsWith(q)) {
      return key.slice(q.length);
    }
    for (const a of aliases) {
      if (a.toLowerCase().startsWith(q)) {
        return a.slice(q.length);
      }
    }
  }

  return "";
}
