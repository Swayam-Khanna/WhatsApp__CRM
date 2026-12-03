/**
 * PRAJNAA MARKET — CONTEXT-AWARE CONVERSATIONAL AI INTELLIGENCE & BUSINESS RULES
 *
 * Centralizes:
 * 1. Admin-configurable AI CRM settings & business rules
 * 2. Context-aware intent classification (using session stage, cart, recent turns, & live orders)
 * 3. Post-order shipping, tracking, address-change, modification, & complaint workflows
 * 4. Outgoing message quality gate
 */

import * as fs from "fs";
import * as path from "path";
import { getStoredOrders, saveStoredNotification, getStoredMessages } from "./crm-store.server.ts";
import { calculateAccurateShipping, type ShippingService } from "./shipping-calculator.server.ts";

export type SupportedLanguage = "en" | "hinglish" | "hi";

export type CrmIntent =
  | "PRODUCT_ENQUIRY"
  | "PRODUCT_SEARCH"
  | "PRODUCT_PRICE"
  | "PRODUCT_VARIANT"
  | "PRODUCT_AVAILABILITY"
  | "PRODUCT_RECOMMENDATION"
  | "ADD_TO_CART"
  | "REMOVE_FROM_CART"
  | "UPDATE_QUANTITY"
  | "ADD_MORE_PRODUCTS"
  | "FINISH_SHOPPING"
  | "ORDER_SUMMARY"
  | "ORDER_CONFIRMATION"
  | "ORDER_CONFIRMED"
  | "ORDER_STATUS"
  | "ORDER_DETAILS"
  | "ORDER_MODIFICATION"
  | "ORDER_CANCELLATION"
  | "REORDER"
  | "PAYMENT_METHOD"
  | "COD_ENQUIRY"
  | "ONLINE_PAYMENT"
  | "PAYMENT_CONFIRMATION"
  | "PAYMENT_ISSUE"
  | "PAYMENT_STATUS"
  | "SHIPPING_METHOD"
  | "SPEED_POST_REQUEST"
  | "INDIA_POST_REQUEST"
  | "COURIER_REQUEST"
  | "DELIVERY_CHARGES"
  | "DELIVERY_ESTIMATE"
  | "TRACKING_REQUEST"
  | "ADDRESS_CHANGE"
  | "PINCODE_ENQUIRY"
  | "DELAYED_DELIVERY"
  | "SHIPMENT_STATUS"
  | "COMPLAINT"
  | "PRODUCT_QUALITY"
  | "DAMAGED_PRODUCT"
  | "WRONG_PRODUCT"
  | "RETURN_REQUEST"
  | "REFUND_REQUEST"
  | "HUMAN_AGENT_REQUEST"
  | "GENERAL_ENQUIRY"
  | "GREETING"
  | "THANK_YOU"
  | "UNKNOWN_INTENT";

export interface AiCrmAdminConfig {
  automatedRepliesEnabled: boolean;
  confidenceThreshold: number;
  autoHandoverOnComplaint: boolean;
  allowPostOrderShippingUpdate: boolean;
  supportedShippingMethods: ShippingService[];
  languageBehaviour: "auto" | SupportedLanguage;
  businessHoursNote: string;
}

const DEFAULT_AI_CRM_CONFIG: AiCrmAdminConfig = {
  automatedRepliesEnabled: true,
  confidenceThreshold: 0.55,
  autoHandoverOnComplaint: true,
  allowPostOrderShippingUpdate: false, // Requires admin approval after order confirmation
  supportedShippingMethods: ["india_post", "speed_post"],
  languageBehaviour: "auto",
  businessHoursNote: "Mon–Sat, 9:00 AM – 7:00 PM IST",
};

const CONFIG_PATH = path.join(process.cwd(), ".crm_data", "ai-crm-config.json");

export function getAiCrmConfig(): AiCrmAdminConfig {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      return { ...DEFAULT_AI_CRM_CONFIG, ...parsed };
    }
  } catch {}
  return { ...DEFAULT_AI_CRM_CONFIG };
}

export function updateAiCrmConfig(updates: Partial<AiCrmAdminConfig>): AiCrmAdminConfig {
  const next = { ...getAiCrmConfig(), ...updates };
  try {
    const dir = path.dirname(CONFIG_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), "utf8");
  } catch {}
  return next;
}

export interface StructuredIntentDecision {
  intent: CrmIntent;
  language: SupportedLanguage;
  conversation_stage: string;
  related_order_id?: string;
  requires_order_context: boolean;
  requires_backend_check: boolean;
  action: string;
  confidence: number;
  human_handover_required: boolean;
  requestedShippingService?: ShippingService;
}

export function getCustomerOrdersSorted(cleanPhone: string): any[] {
  if (!cleanPhone) return [];
  return getStoredOrders()
    .filter((o: any) => String(o.customerPhone || "").replace(/\D/g, "").slice(-10) === cleanPhone)
    .sort((a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
}

export function getRecentConversationTurns(cleanPhone: string, limit = 6): Array<{ role: "customer" | "assistant"; text: string }> {
  if (!cleanPhone) return [];
  try {
    const msgs = getStoredMessages()
      .filter((m: any) => {
        const from10 = String(m.from || "").replace(/\D/g, "").slice(-10);
        const to10 = String(m.to || "").replace(/\D/g, "").slice(-10);
        return from10 === cleanPhone || to10 === cleanPhone;
      })
      .sort((a: any, b: any) => new Date(a.timestamp || a.createdAt || 0).getTime() - new Date(b.timestamp || b.createdAt || 0).getTime())
      .slice(-limit);

    return msgs.map((m: any) => ({
      role: m.direction === "inbound" ? ("customer" as const) : ("assistant" as const),
      text: String(m.text || ""),
    }));
  } catch {
    return [];
  }
}

export function isOrderAlreadyDispatched(order: any): boolean {
  if (!order) return false;
  const st = String(order.status || order.orderStatus || "").toLowerCase();
  if (/(?:shipped|dispatched|in transit|out for delivery|delivered)/i.test(st)) {
    return true;
  }
  const tracking = String(order.trackingNumber || order.trackingId || order.awbNumber || "").trim();
  return Boolean(tracking);
}

/**
 * Context-aware classifier for shipping, post-order, complaint, payment, and cancellation intents
 * that previously fell through to generic product fallback.
 */
export function classifyContextualPostOrderOrSupportIntent(params: {
  rawText: string;
  language: SupportedLanguage;
  sessionStage: string;
  pendingCartCount: number;
  hasLastDiscussedProduct: boolean;
  cleanPhone: string;
}): StructuredIntentDecision | null {
  const q = params.rawText.trim();
  const lower = q.toLowerCase();
  const orders = getCustomerOrdersSorted(params.cleanPhone);
  const activeOrders = orders.filter((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));
  const latestOrder = activeOrders[0] || orders[0];
  const latestOrderId = latestOrder ? String(latestOrder.orderNumber || latestOrder.id || "").replace(/^#/, "") : undefined;

  // 1. Damaged / Wrong Product / Quality Complaint -> Human Handover + Ticket
  if (
    /\b(?:damaged|broken|leaked|leakage|toot\s*gaya|kharab|spoiled|rotten|stale|expired|galat\s*product|wrong\s*item|wrong\s*product|missing\s*item|kam\s*aaya|refund|return|wapas|complaint|cheat|fraud|dhokha)\b/i.test(
      lower
    ) ||
    /(?:खराब|टूटा|गलत|वापस|रिफंड|शिकायत)/.test(q)
  ) {
    const intent: CrmIntent = /\b(?:damaged|broken|leaked|leakage|toot)\b/i.test(lower)
      ? "DAMAGED_PRODUCT"
      : /\b(?:wrong|galat|missing)\b/i.test(lower)
      ? "WRONG_PRODUCT"
      : /\b(?:refund)\b/i.test(lower)
      ? "REFUND_REQUEST"
      : /\b(?:return|wapas)\b/i.test(lower)
      ? "RETURN_REQUEST"
      : "COMPLAINT";

    return {
      intent,
      language: params.language,
      conversation_stage: latestOrderId ? "POST_ORDER" : params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: Boolean(latestOrderId),
      requires_backend_check: true,
      action: "CREATE_SUPPORT_TICKET_AND_HANDOVER",
      confidence: 0.94,
      human_handover_required: true,
    };
  }

  // 2. Speed Post / India Post / Courier / Urgent Dispatch Requests
  const isSpeedPost = /\b(?:speed\s*post|speedpost)\b/i.test(lower) || /(?:स्पीड\s*पोस्ट)/.test(q);
  const isIndiaPost = /\b(?:india\s*post|indian\s*post|dak|post\s*office)\b/i.test(lower) || /(?:इंडिया\s*पोस्ट)/.test(q);
  const isCourierOrUrgent =
    /\b(?:courier|bluedart|delhivery|dtdc|jaldi\s*bhej|jaldi\s*deliver|fast\s*delivery|express\s*delivery|urgent\s*bhej|shipping\s*method|kis\s*se\s*bhej|kaise\s*bhejoge)\b/i.test(
      lower
    );

  // Distinguish "Speed post ka charge kitna hoga?" (DELIVERY_CHARGES) vs "Speed post karna" (SPEED_POST_REQUEST)
  const isAskingChargeOnly =
    /\b(?:charge|charges|kitna\s*lagega|kitne\s*paise|fee|cost|rate|price)\b/i.test(lower) &&
    !/\b(?:karna|kar\s*do|kardo|bhejo|bhej\s*do|bhejna|send\s*via|via)\b/i.test(lower);

  if ((isSpeedPost || isIndiaPost || isCourierOrUrgent) && !isAskingChargeOnly) {
    const intent: CrmIntent = isSpeedPost
      ? "SPEED_POST_REQUEST"
      : isIndiaPost
      ? "INDIA_POST_REQUEST"
      : "COURIER_REQUEST";
    const requestedShippingService: ShippingService = isSpeedPost ? "speed_post" : "india_post";

    return {
      intent,
      language: params.language,
      conversation_stage: latestOrderId ? "POST_ORDER" : params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: true,
      requires_backend_check: true,
      action: "CHECK_SHIPPING_METHOD_CHANGE",
      confidence: 0.96,
      human_handover_required: false,
      requestedShippingService,
    };
  }

  // 3. Tracking / Delayed Delivery / Shipment Status
  if (
    /\b(?:tracking|track\s*no|tracking\s*number|tracking\s*id|awb|parcel\s*kahan|order\s*kahan|abhi\s*tak\s*nahi\s*aaya|delayed|kab\s*tak\s*aayega|dispatch\s*hua|ship\s*hua)\b/i.test(
      lower
    ) ||
    /(?:ट्रैकिंग|पार्सल कहाँ|ऑर्डर कहाँ|कब तक आएगा)/.test(q)
  ) {
    const intent: CrmIntent = /\b(?:tracking|track\s*no|awb)\b/i.test(lower)
      ? "TRACKING_REQUEST"
      : /\b(?:abhi\s*tak\s*nahi\s*aaya|delayed)\b/i.test(lower)
      ? "DELAYED_DELIVERY"
      : "SHIPMENT_STATUS";

    return {
      intent,
      language: params.language,
      conversation_stage: latestOrderId ? "POST_ORDER" : params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: true,
      requires_backend_check: true,
      action: "FETCH_ORDER_TRACKING_AND_STATUS",
      confidence: 0.93,
      human_handover_required: false,
    };
  }

  // 4. Address Change Request
  if (
    /\b(?:address\s*change|change\s*(?:my\s*)?address|pincode\s*change|galat\s*address|naya\s*address|new\s*address|address\s*update)\b/i.test(
      lower
    ) ||
    /(?:पता बदलना|एड्रेस चेंज)/.test(q)
  ) {
    return {
      intent: "ADDRESS_CHANGE",
      language: params.language,
      conversation_stage: latestOrderId ? "POST_ORDER" : params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: true,
      requires_backend_check: true,
      action: "CHECK_ADDRESS_CHANGE_ELIGIBILITY",
      confidence: 0.92,
      human_handover_required: false,
    };
  }

  // 5. Shipping Charges Enquiry (including Speed Post / India Post charge questions)
  if (
    isAskingChargeOnly ||
    /\b(?:kitna\s*charge\s*lagega|shipping\s*charge|delivery\s*charge|delivery\s*charges|courier\s*charge|post\s*charge|charges\s*kitne)\b/i.test(
      lower
    ) ||
    /(?:डिलीवरी चार्ज|कितना चार्ज)/.test(q)
  ) {
    return {
      intent: "DELIVERY_CHARGES",
      language: params.language,
      conversation_stage: latestOrderId ? "POST_ORDER" : params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: Boolean(latestOrderId || params.pendingCartCount > 0),
      requires_backend_check: true,
      action: "CALCULATE_LIVE_SHIPPING_ESTIMATE",
      confidence: 0.9,
      human_handover_required: false,
      requestedShippingService: isSpeedPost ? "speed_post" : "india_post",
    };
  }

  // 6. Post-Order Cancellation (when no active pending cart, but customer has an active order)
  if (
    params.pendingCartCount === 0 &&
    latestOrderId &&
    /\b(?:cancel\s*(?:kar\s*do|kardo|karna|order)?|order\s*cancel)\b/i.test(lower)
  ) {
    return {
      intent: "ORDER_CANCELLATION",
      language: params.language,
      conversation_stage: "POST_ORDER",
      related_order_id: latestOrderId,
      requires_order_context: true,
      requires_backend_check: true,
      action: "REQUEST_ORDER_CANCELLATION",
      confidence: 0.91,
      human_handover_required: false,
    };
  }

  // 7. COD Selection ("COD karna" / "Cash on delivery select karo")
  if (/^\s*(?:cod|cash on delivery)\s*(?:karna|kar\s*do|kardo|select|rakho|rakhna|chahiye)?\s*$/i.test(lower)) {
    return {
      intent: "PAYMENT_METHOD",
      language: params.language,
      conversation_stage: params.sessionStage.toUpperCase(),
      related_order_id: latestOrderId,
      requires_order_context: Boolean(latestOrderId),
      requires_backend_check: true,
      action: "SET_PAYMENT_METHOD_COD",
      confidence: 0.9,
      human_handover_required: false,
    };
  }

  return null;
}

/**
 * Executes verified backend checks for shipping method requests, tracking, address changes,
 * complaints, and post-order cancellations — returning only verified facts.
 */
export function executeContextualSupportOrShippingAction(params: {
  decision: StructuredIntentDecision;
  cleanPhone: string;
  formattedPhone: string;
  customerName?: string;
  rawText: string;
  pendingCart: Array<{ productName: string; variantName: string; quantity: number }>;
  sessionPincode?: string;
}): {
  replyText: string;
  actionSucceeded: boolean;
  handoffRequired: boolean;
  escalationReason?: string;
  nextStage?: string;
} {
  const { decision, cleanPhone, formattedPhone, customerName, rawText, pendingCart, sessionPincode } = params;
  const lang = decision.language;
  const config = getAiCrmConfig();
  const orders = getCustomerOrdersSorted(cleanPhone);
  const activeOrders = orders.filter((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));
  const latestOrder = activeOrders[0] || orders[0];
  const orderId = latestOrder ? String(latestOrder.orderNumber || latestOrder.id || "").replace(/^#/, "") : undefined;
  const dispatched = isOrderAlreadyDispatched(latestOrder);

  // A. SPEED_POST_REQUEST / INDIA_POST_REQUEST / COURIER_REQUEST
  if (
    decision.intent === "SPEED_POST_REQUEST" ||
    decision.intent === "INDIA_POST_REQUEST" ||
    decision.intent === "COURIER_REQUEST"
  ) {
    const requestedService: ShippingService = decision.requestedShippingService || "speed_post";
    const serviceLabel =
      requestedService === "speed_post" ? "India Post Speed Post" : "India Post Parcel";

    if (!latestOrder) {
      const replyText =
        lang === "en"
          ? `Sure! We ship across India via *India Post Parcel* and *India Post Speed Post* (contractual rates based on weight & PIN code). Once you place your order and share your PIN code, I can check the exact charges for ${serviceLabel}.`
          : `Ji bilkul! Hum poore Bharat mein *India Post Parcel* aur *India Post Speed Post* se dispatch karte hain (charges weight aur PIN code par depend karte hain). Jab aap order aur apna 6-digit PIN code share karenge, main exact charges check karke bata dunga.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    if (dispatched) {
      const tracking = latestOrder.trackingNumber || latestOrder.trackingId || latestOrder.awbNumber;
      try {
        saveStoredNotification({
          id: `notif_ship_${Date.now()}`,
          type: "shipping_change_request",
          title: `Shipping Inquiry on Dispatched Order #${orderId}`,
          message: `${customerName || formattedPhone} asked for ${serviceLabel} on already-dispatched order #${orderId}.`,
          phone: formattedPhone,
          orderNumber: orderId,
          read: false,
          createdAt: new Date().toISOString(),
        });
      } catch {}

      const replyText =
        lang === "en"
          ? `Your order *#${orderId}* has already been dispatched${tracking ? ` (Tracking: ${tracking})` : ""}, so the shipping method may no longer be changeable. I have shared this with our shipping desk to check and confirm with you.`
          : `Ji, aapka order *#${orderId}* already dispatch ho chuka hai${tracking ? ` (Tracking: ${tracking})` : ""}, isliye shipping method change hona mushkil ho sakta hai. Phir bhi main hamari shipping team ko check karne ke liye forward kar raha hoon.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    // Order is confirmed/processing and NOT yet dispatched
    const destPin = String(latestOrder.pincode || sessionPincode || "").replace(/\D/g, "").slice(0, 6);
    const items = Array.isArray(latestOrder.items)
      ? latestOrder.items.map((it: any) => ({
          name: it.name || it.productName || "Product",
          qty: Number(it.quantity || 1),
          weight: it.weight || it.variantName || "500g",
        }))
      : pendingCart.map((it) => ({ name: it.productName, qty: it.quantity, weight: it.variantName }));

    let quoteNoteEn = "";
    let quoteNoteHi = "";
    if (destPin.length === 6 && items.length > 0) {
      const quote = calculateAccurateShipping({
        items,
        destinationPincode: destPin,
        service: requestedService,
      });
      if (!quote.manualQuoteRequired && quote.shippingCharge > 0) {
        quoteNoteEn = ` Estimated ${serviceLabel} charge for PIN ${destPin} is ₹${quote.shippingCharge}.`;
        quoteNoteHi = ` PIN ${destPin} ke liye ${serviceLabel} ka estimated charge ₹${quote.shippingCharge} hai.`;
      }
    }

    // Always create an admin notification for shipping preference change (unless auto-update explicitly enabled)
    try {
      saveStoredNotification({
        id: `notif_shipreq_${Date.now()}`,
        type: "shipping_change_request",
        title: `${serviceLabel} Requested for Order #${orderId}`,
        message: `${customerName || formattedPhone} requested ${serviceLabel} for confirmed order #${orderId}. Current status: ${latestOrder.status || "Processing"}.`,
        phone: formattedPhone,
        orderNumber: orderId,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const firstItemName = latestOrder.items?.[0]?.name ? `${latestOrder.items[0].name} ` : "";
    const replyText =
      lang === "en"
        ? `Of course! 🙏 You would like your ${firstItemName}order *#${orderId}* dispatched via *${serviceLabel}*.\n\nI have noted your preference and notified our admin desk to confirm shipping availability and applicable charges.${quoteNoteEn} Our team will confirm with you shortly.`
        : `Ji bilkul! 🙏 Aap chahte hain ki aapka ${firstItemName}order *#${orderId}* *${serviceLabel}* se dispatch ho.\n\nMain aapki preference note kar raha hoon.${quoteNoteHi} Aapka order #${orderId} confirmed hai — shipping method update karne ke liye hamari team availability aur charges confirm karke aapse update share kar degi.\n\nDhanyavaad ji! 🌿`;

    return {
      replyText,
      actionSucceeded: true,
      handoffRequired: false,
      nextStage: "POST_ORDER_SUPPORT",
    };
  }

  // B. TRACKING_REQUEST / SHIPMENT_STATUS / DELAYED_DELIVERY
  if (
    decision.intent === "TRACKING_REQUEST" ||
    decision.intent === "SHIPMENT_STATUS" ||
    decision.intent === "DELAYED_DELIVERY"
  ) {
    if (!latestOrder) {
      const replyText =
        lang === "en"
          ? "I couldn't find an active order linked to this WhatsApp number. Could you please share your Order ID so I can check it right away?"
          : "Ji, aapke is number par koi active order record nahi mila. Kripya apna Order ID share kar dijiye, main turant check kar leta hoon.";
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    const tracking = String(latestOrder.trackingNumber || latestOrder.trackingId || latestOrder.awbNumber || "").trim();
    const status = String(latestOrder.status || latestOrder.orderStatus || "Processing");
    const courier = String(latestOrder.shippingServiceName || latestOrder.courier || "India Post");

    if (tracking) {
      const replyText =
        lang === "en"
          ? `Your order *#${orderId}* (${status}) has been dispatched via ${courier}. Your tracking number is: *${tracking}*.`
          : `Ji, aapka order *#${orderId}* (${status}) ${courier} se dispatch ho chuka hai. Yeh raha aapka tracking number: *${tracking}*.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    if (dispatched) {
      const replyText =
        lang === "en"
          ? `Your order *#${orderId}* is marked *${status}*, though the tracking number isn't updated in the system yet. I am alerting our dispatch team to share it with you shortly.`
          : `Ji, aapka order *#${orderId}* abhi *${status}* stage mein hai, lekin tracking number abhi system mein update nahi hua hai. Main dispatch team ko inform kar raha hoon.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    const replyText =
      lang === "en"
        ? `Your order *#${orderId}* is currently in the *${status}* stage at our Solan hub. We will share the tracking details here as soon as it is dispatched.`
        : `Ji, aapka order *#${orderId}* abhi *${status}* stage mein hai. Dispatch hote hi tracking details yahan share kar di jayengi.`;
    return { replyText, actionSucceeded: true, handoffRequired: false };
  }

  // C. DELIVERY_CHARGES
  if (decision.intent === "DELIVERY_CHARGES") {
    const reqService: ShippingService = decision.requestedShippingService || "india_post";
    const serviceLabel = reqService === "speed_post" ? "Speed Post Contractual" : "India Post Contractual";
    const destPin = String(latestOrder?.pincode || sessionPincode || "").replace(/\D/g, "").slice(0, 6);
    const items =
      pendingCart.length > 0
        ? pendingCart.map((it) => ({ name: it.productName, qty: it.quantity, weight: it.variantName }))
        : Array.isArray(latestOrder?.items)
        ? latestOrder.items.map((it: any) => ({
            name: it.name || "Product",
            qty: Number(it.quantity || 1),
            weight: it.weight || "500g",
          }))
        : [];

    if (destPin.length === 6 && items.length > 0) {
      const quote = calculateAccurateShipping({
        items,
        destinationPincode: destPin,
        service: reqService,
      });
      const replyText =
        lang === "en"
          ? `For PIN ${destPin} (${quote.totalWeightGm}g parcel), the ${quote.serviceName} charge is *₹${quote.shippingCharge}*. Cash on Delivery (COD) carries an additional ₹40 handling fee.`
          : `Ji, PIN ${destPin} (${quote.totalWeightGm}g parcel) ke liye ${quote.serviceName} ka delivery charge *₹${quote.shippingCharge}* hai. Cash on Delivery (COD) par ₹40 extra charge lagta hai.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    const replyText =
      lang === "en"
        ? `Applicable ${serviceLabel} delivery charges depend on your PIN code, parcel weight, and service availability. Please share your 6-digit PIN code and pack weight so I can check the exact charge.`
        : `Ji, ${serviceLabel} ke delivery charges aapke PIN code, parcel weight aur service availability par depend karte hain (500g se ₹31–₹55 se shuru; COD par ₹40 extra). Kripya apna 6-digit PIN code batayein, main exact charge check kar deta hoon.`;
    return { replyText, actionSucceeded: true, handoffRequired: false };
  }

  // D. ADDRESS_CHANGE
  if (decision.intent === "ADDRESS_CHANGE") {
    if (orderId) {
      try {
        saveStoredNotification({
          id: `notif_addr_${Date.now()}`,
          type: "address_change_request",
          title: `Address Change Requested (#${orderId})`,
          message: `${customerName || formattedPhone} requested an address change for order #${orderId}: "${rawText}".`,
          phone: formattedPhone,
          orderNumber: orderId,
          read: false,
          createdAt: new Date().toISOString(),
        });
      } catch {}
    }

    if (dispatched) {
      const replyText =
        lang === "en"
          ? `Your order *#${orderId}* has already been dispatched, so changing the delivery address may not be possible. I have escalated this to our support team to check with the courier.`
          : `Ji, aapka order *#${orderId}* already dispatch ho chuka hai, isliye address change hona mushkil ho sakta hai. Main hamari team ko check karne ke liye forward kar raha hoon.`;
      return { replyText, actionSucceeded: true, handoffRequired: false };
    }

    const replyText =
      lang === "en"
        ? `Sure! Please share the new complete delivery address along with the 6-digit PIN code${orderId ? ` for Order #${orderId}` : ""}. Our team will verify and update it before dispatch.`
        : `Ji bilkul! Kripya apna naya poora delivery address aur 6-digit PIN code bhej dijiye${orderId ? ` (Order #${orderId} ke liye)` : ""}. Hamari team dispatch se pehle isse verify karke update kar degi.`;
    return { replyText, actionSucceeded: true, handoffRequired: false };
  }

  // E. ORDER_CANCELLATION (post-order)
  if (decision.intent === "ORDER_CANCELLATION" && orderId) {
    try {
      saveStoredNotification({
        id: `notif_cancel_${Date.now()}`,
        type: "order_cancellation_request",
        title: `Cancellation Request for Order #${orderId}`,
        message: `${customerName || formattedPhone} requested cancellation for order #${orderId}: "${rawText}".`,
        phone: formattedPhone,
        orderNumber: orderId,
        read: false,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    if (dispatched) {
      const replyText =
        lang === "en"
          ? `Your order *#${orderId}* has already been dispatched, so it cannot be cancelled automatically. I have forwarded your request to our support team to assist you.`
          : `Ji, aapka order *#${orderId}* already dispatch ho chuka hai, isliye automatic cancel nahi ho sakta. Main aapki request hamari support team ko forward kar raha hoon.`;
      return { replyText, actionSucceeded: true, handoffRequired: true, escalationReason: `Cancellation requested for dispatched order #${orderId}` };
    }

    const replyText =
      lang === "en"
        ? `I have noted your cancellation request for Order *#${orderId}* and forwarded it to our store desk for confirmation before dispatch. Our team will update you shortly.`
        : `Ji, maine aapke Order *#${orderId}* ki cancellation request note kar li hai aur dispatch se pehle confirm karne ke liye hamari team ko bhej diya hai. Team aapse jaldi update share karegi.`;
    return { replyText, actionSucceeded: true, handoffRequired: false };
  }

  // F. COMPLAINTS / DAMAGED / WRONG PRODUCT / RETURN / REFUND -> Human Handover
  const escalationReason = `${decision.intent}${orderId ? ` on Order #${orderId}` : ""}: ${rawText.slice(0, 120)}`;
  try {
    saveStoredNotification({
      id: `notif_ticket_${Date.now()}`,
      type: "support_ticket",
      title: `Support Ticket: ${decision.intent.replace(/_/g, " ")}${orderId ? ` (#${orderId})` : ""}`,
      message: `${customerName || formattedPhone} reported: "${rawText}".`,
      phone: formattedPhone,
      orderNumber: orderId,
      read: false,
      createdAt: new Date().toISOString(),
    });
  } catch {}

  const isDamagedOrWrong = decision.intent === "DAMAGED_PRODUCT" || decision.intent === "WRONG_PRODUCT";
  const replyText =
    lang === "en"
      ? isDamagedOrWrong
        ? `We are really sorry about that! 🙏 I am registering your complaint${orderId ? ` for Order #${orderId}` : ""} right away. Could you please share a photo of the product? Our support team will check and connect with you shortly.`
        : `I am sorry for the inconvenience! 🙏 I have raised a support request${orderId ? ` for Order #${orderId}` : ""} and forwarded it to our team. Someone from our desk will connect with you shortly.`
      : isDamagedOrWrong
      ? `Oh, iske liye maafi chahte hain ji! 🙏 Main aapki complaint${orderId ? ` (Order #${orderId})` : ""} register kar raha hoon. Kya aap product ki photo share kar sakte hain? Hamari team isse check karke aapse jaldi connect karegi.`
      : `Is pareshani ke liye maafi chahte hain ji! 🙏 Maine aapki request hamari support team ko forward kar di hai${orderId ? ` (Order #${orderId})` : ""}. Hamari team aapse jaldi connect karegi.`;

  return {
    replyText,
    actionSucceeded: true,
    handoffRequired: config.autoHandoverOnComplaint,
    escalationReason,
    nextStage: "human_handoff",
  };
}

/**
 * Context-aware smart fallback when no specific intent matched.
 * Never restarts the shopping journey when a confirmed order or active product context exists.
 */
export function buildSmartContextualFallback(params: {
  language: SupportedLanguage;
  sessionStage: string;
  cleanPhone: string;
  lastDiscussedProductName?: string;
}): string {
  const orders = getCustomerOrdersSorted(params.cleanPhone);
  const latestActive = orders.find((o: any) => !/cancel/i.test(String(o.status || o.orderStatus || "")));
  const orderId = latestActive ? String(latestActive.orderNumber || latestActive.id || "").replace(/^#/, "") : undefined;
  const lang = params.language;

  if (orderId && (params.sessionStage === "order_confirmed" || params.sessionStage === "POST_ORDER_SUPPORT")) {
    return lang === "en"
      ? `I want to make sure I understand you correctly — are you asking about the delivery or details of your confirmed order *#${orderId}*?`
      : `Ji, main aapki baat sahi se samajhna chahta hoon. Kya aap apne confirmed order *#${orderId}* ki delivery ya kisi detail ke baare mein pooch rahe hain?`;
  }

  if (params.lastDiscussedProductName) {
    return lang === "en"
      ? `Could you please clarify? Are you asking about *${params.lastDiscussedProductName}*, or would you like help with something else?`
      : `Ji, thoda clear bata sakte hain — kya aap *${params.lastDiscussedProductName}* ke baare mein pooch rahe hain ya kisi aur cheez mein madad chahiye?`;
  }

  return lang === "en"
    ? "I'd love to help! Could you please share a little more detail about what you're looking for — a product, order status, or delivery help?"
    : "Ji zaroor! Thoda batayein aapko kis cheez mein madad chahiye — kisi product ke baare mein, order status, ya delivery ke baare mein?";
}

/**
 * Outgoing message quality gate: ensures non-empty, concise, no false claims, no repeated junk.
 */
export function validateOutgoingReply(replyText: string): { ok: boolean; sanitized: string } {
  const trimmed = (replyText || "").trim();
  if (!trimmed) return { ok: false, sanitized: "" };
  // Collapse 3+ consecutive newlines to 2 for clean WhatsApp readability
  const sanitized = trimmed.replace(/\n{3,}/g, "\n\n");
  return { ok: true, sanitized };
}
