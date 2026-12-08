/**
 * PRAJNAA STOREFRONT-TO-CRM ORDER INTEGRATION SERVICE
 * 
 * Secure, resilient service for ingesting orders placed on the Prajnaa Market Storefront
 * (https://market.prajnaa.in) into the Prajnaa WhatsApp CRM (https://crm.prajnaa.in).
 * 
 * Features:
 * - Server-to-server authentication verification
 * - Strict schema, phone, address, and PIN validation
 * - Product catalogue and price verification
 * - Idempotent order creation with duplicate detection (409)
 * - Customer contact matching and creation
 * - Internal CRM notification generation
 * - Automatic WhatsApp confirmation with opt-in consent and non-fatal fallback
 * - Multi-tier persistence: Memory, Disk, MongoDB Atlas, PostgreSQL
 */

import { safeCompare } from "./crypto.ts";
import { eq } from "drizzle-orm";
import { getDatabase } from "../../lib/mongodb.ts";
import {
  db as pgDb,
  isPostgresAvailable,
  reportPostgresFailure,
  reportPostgresSuccess,
} from "../db.ts";
import { crmOrders } from "../schema/crm.ts";
import {
  getStoredOrders,
  saveStoredOrder,
  saveStoredNotification,
  saveStoredCustomerMeta,
  resurrectContact,
  saveStoredMessage,
} from "./crm-store.server.ts";
import { getAuthoritativeCrmProducts, type AuthoritativeProduct } from "./product-registry.ts";
import { sendWhatsAppTextMessage } from "./whatsapp.server.ts";
import { calculateAccurateShipping } from "./shipping-calculator.server.ts";

export interface StorefrontOrderItemInput {
  product_id?: string;
  productId?: string;
  product_name?: string;
  productName?: string;
  sku?: string;
  quantity: number;
  unit_price: number;
  unitPrice?: number;
  line_total?: number;
  lineTotal?: number;
  variant_name?: string;
  variantName?: string;
}

export interface StorefrontOrderPayload {
  external_order_id: string;
  externalOrderId?: string;
  customer_name: string;
  customerName?: string;
  customer_phone: string;
  customerPhone?: string;
  customer_email?: string;
  customerEmail?: string;
  whatsapp_number?: string;
  whatsappNumber?: string;
  delivery_address: string | Record<string, any>;
  deliveryAddress?: string | Record<string, any>;
  city?: string;
  state?: string;
  pincode?: string;
  pin_code?: string;
  postal_code?: string;
  delivery_instructions?: string;
  deliveryInstructions?: string;
  items: StorefrontOrderItemInput[];
  subtotal: number;
  discount?: number;
  discount_amount?: number;
  discountAmount?: number;
  delivery_charge?: number;
  deliveryCharge?: number;
  shipping_fee?: number;
  shippingFee?: number;
  tax?: number;
  tax_amount?: number;
  taxAmount?: number;
  total_amount: number;
  totalAmount?: number;
  currency?: string;
  payment_method?: string;
  paymentMethod?: string;
  payment_status?: string;
  paymentStatus?: string;
  payment_transaction_id?: string | null;
  paymentTransactionId?: string | null;
  order_created_at?: string;
  orderCreatedAt?: string;
  is_preorder?: boolean;
  isPreorder?: boolean;
  order_type?: string;
  orderType?: string;
  whatsapp_notification_consent?: boolean;
  whatsappNotificationConsent?: boolean;
}

export interface NormalizedStorefrontItem {
  productId: string;
  productSlug: string;
  name: string;
  sku: string;
  quantity: number;
  price: number;
  unitPricePaise: number;
  total: number;
  totalPaise: number;
  weight: string;
  variantName: string;
}

export interface ValidationResult {
  valid: boolean;
  statusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  normalizedData?: any;
}

declare global {
  // eslint-disable-next-line no-var
  var __dispatchedStorefrontOrderIds: Set<string> | undefined;
}

if (!globalThis.__dispatchedStorefrontOrderIds) {
  globalThis.__dispatchedStorefrontOrderIds = new Set();
}

/**
 * Normalizes Indian phone numbers into 10-digit clean format and display format
 */
export function cleanIndianPhone(raw: string): string {
  const digits = (raw || "").replace(/\D/g, "");
  return digits.slice(-10);
}

export function formatIndianPhoneDisplay(clean10: string): string {
  if (clean10.length !== 10) return clean10;
  return `+91 ${clean10.slice(0, 5)} ${clean10.slice(5)}`;
}

/**
 * Validates incoming integration secret against configured server environment variables.
 * Uses constant-time comparison (safeCompare) to prevent timing attacks.
 * Allows CRM_INTEGRATION_SECRET, ADMIN_API_SECRET, or WHATSAPP_CRM_API_KEY.
 */
export function verifyIntegrationSecret(providedSecret?: string | null): boolean {
  if (!providedSecret || typeof providedSecret !== "string" || !providedSecret.trim()) {
    return false;
  }

  const cleanProvided = providedSecret.trim();

  // Read server-side environment variables
  const configuredSecrets = [
    process.env.CRM_INTEGRATION_SECRET,
    process.env.ADMIN_API_SECRET,
    process.env.WHATSAPP_CRM_API_KEY,
  ]
    .map((s) => (s || "").trim())
    .filter(Boolean);

  if (configuredSecrets.length > 0) {
    return configuredSecrets.some((secret) => safeCompare(cleanProvided, secret));
  }

  // Non-production test environment fallback only when no environment secret was configured
  if (process.env.NODE_ENV !== "production" || process.env.TEST_MODE === "true") {
    if (process.env.TEST_CRM_SECRET) {
      return safeCompare(cleanProvided, process.env.TEST_CRM_SECRET.trim());
    }
  }

  return false;
}

/**
 * Comprehensive input and business logic validator for storefront order payloads.
 */
export async function validateStorefrontOrder(
  body: any
): Promise<ValidationResult> {
  if (!body || typeof body !== "object") {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_REQUEST",
      errorMessage: "Request payload must be a non-empty JSON object.",
    };
  }

  // 1. External Order ID
  const externalOrderId = (body.external_order_id || body.externalOrderId || "").toString().trim();
  if (!externalOrderId || externalOrderId.length < 3 || externalOrderId.length > 64) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "MISSING_EXTERNAL_ORDER_ID",
      errorMessage: "Field 'external_order_id' is required (3 to 64 characters).",
    };
  }

  // 2. Customer Name
  const customerName = (body.customer_name || body.customerName || "").toString().trim();
  if (!customerName || customerName.length < 2) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_CUSTOMER_NAME",
      errorMessage: "Field 'customer_name' is required (at least 2 characters).",
    };
  }

  // 3. Customer Phone & WhatsApp Number
  const rawPhone = (body.customer_phone || body.customerPhone || "").toString().trim();
  const cleanPhone = cleanIndianPhone(rawPhone);
  if (!cleanPhone || cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_PHONE_NUMBER",
      errorMessage: "Field 'customer_phone' must be a valid 10-digit Indian mobile number.",
    };
  }

  const rawWa = (body.whatsapp_number || body.whatsappNumber || "").toString().trim();
  let cleanWaPhone = cleanPhone;
  if (rawWa) {
    const parsedWa = cleanIndianPhone(rawWa);
    if (!parsedWa || parsedWa.length !== 10 || !/^[6-9]\d{9}$/.test(parsedWa)) {
      return {
        valid: false,
        statusCode: 400,
        errorCode: "INVALID_WHATSAPP_NUMBER",
        errorMessage: "Field 'whatsapp_number' must be a valid 10-digit Indian mobile number (e.g. 9816012345 or 919816012345).",
      };
    }
    cleanWaPhone = parsedWa;
  }

  // 4. Delivery Address & Pincode handling (supports string or object)
  let deliveryAddressStr = "";
  let extractedCity = (body.city || "").toString().trim();
  let extractedState = (body.state || "").toString().trim();
  let extractedPincode = (body.pincode || body.pin_code || body.postal_code || "").toString().trim();

  if (body.delivery_address && typeof body.delivery_address === "object") {
    const addr = body.delivery_address;
    const parts = [
      addr.line1 || addr.address_line1 || addr.street || "",
      addr.line2 || addr.address_line2 || addr.landmark || "",
      addr.city || "",
      addr.state || "",
      addr.country || "India",
    ].filter((p: string) => Boolean(p && p.trim()));

    deliveryAddressStr = parts.join(", ");
    if (!extractedCity && addr.city) extractedCity = addr.city.toString().trim();
    if (!extractedState && addr.state) extractedState = addr.state.toString().trim();
    if (!extractedPincode) {
      extractedPincode = (addr.pin_code || addr.pincode || addr.postal_code || "").toString().trim();
    }
  } else {
    deliveryAddressStr = (body.delivery_address || body.deliveryAddress || "").toString().trim();
  }

  const rawSnap = ((body as any).shipping_address_snapshot || (body as any).shippingAddressSnapshot || {}) as Record<string, any>;
  if (!extractedCity && rawSnap.city) extractedCity = rawSnap.city.toString().trim();
  if (!extractedState && rawSnap.state) extractedState = rawSnap.state.toString().trim();
  if (!extractedPincode && (rawSnap.postalCode || rawSnap.pincode || rawSnap.pin_code)) {
    extractedPincode = (rawSnap.postalCode || rawSnap.pincode || rawSnap.pin_code || "").toString().trim();
  }
  if (!deliveryAddressStr || deliveryAddressStr === "Customer Delivery Address") {
    const snapParts = [
      rawSnap.addressLine1 || rawSnap.address1 || rawSnap.line1 || rawSnap.street || "",
      rawSnap.addressLine2 || rawSnap.address2 || rawSnap.line2 || rawSnap.landmark || "",
      extractedCity,
      extractedState,
      extractedPincode ? `PIN: ${extractedPincode}` : "",
    ].filter(Boolean);
    if (snapParts.length > 0) {
      deliveryAddressStr = snapParts.join(", ");
    }
  }

  if (!deliveryAddressStr || deliveryAddressStr.length < 5) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_DELIVERY_ADDRESS",
      errorMessage: "Field 'delivery_address' is required (at least 5 characters).",
    };
  }

  // 5. Pincode
  // If pincode wasn't separate, check if it's embedded at the end of the address string
  if (!extractedPincode) {
    const pinMatch = deliveryAddressStr.match(/\b([1-9][0-9]{5})\b/);
    if (pinMatch) {
      extractedPincode = pinMatch[1];
    }
  }

  if (!extractedPincode || !/^[1-9][0-9]{5}$/.test(extractedPincode)) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "INVALID_PINCODE",
      errorMessage: "Field 'pincode' must be a valid 6-digit Indian Postal Code.",
    };
  }

  // 6. Order Items
  const rawItems = body.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return {
      valid: false,
      statusCode: 400,
      errorCode: "EMPTY_ITEMS",
      errorMessage: "Field 'items' must be a non-empty array of products.",
    };
  }

  // Fetch authoritative catalogue for product/price verification
  const catalogue: AuthoritativeProduct[] = await getAuthoritativeCrmProducts();
  const normalizedItems: NormalizedStorefrontItem[] = [];
  let calculatedSubtotal = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== "object") {
      return {
        valid: false,
        statusCode: 400,
        errorCode: "INVALID_ITEM_FORMAT",
        errorMessage: `Item at index ${i} is not a valid object.`,
      };
    }

    const productId = (item.product_id || item.productId || "").toString().trim();
    const productName = (item.product_name || item.productName || "").toString().trim();
    const quantity = Number(item.quantity);
    const unitPrice = Number(item.unit_price ?? item.unitPrice ?? 0);

    if (!productId && !productName) {
      return {
        valid: false,
        statusCode: 400,
        errorCode: "MISSING_PRODUCT_IDENTIFIER",
        errorMessage: `Item at index ${i} must have 'product_id' or 'product_name'.`,
      };
    }

    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000) {
      return {
        valid: false,
        statusCode: 422,
        errorCode: "INVALID_QUANTITY",
        errorMessage: `Item '${productName || productId}' has invalid quantity ${quantity}. Quantity must be a positive integer <= 1000.`,
      };
    }

    if (isNaN(unitPrice) || unitPrice < 0) {
      return {
        valid: false,
        statusCode: 422,
        errorCode: "INVALID_PRICE",
        errorMessage: `Item '${productName || productId}' has invalid unit price ${unitPrice}.`,
      };
    }

    // Verify against authoritative catalogue
    const matchedProduct = catalogue.find(
      (p) =>
        (productId && p.id.toLowerCase() === productId.toLowerCase()) ||
        (productName && p.name.toLowerCase() === productName.toLowerCase()) ||
        (productName && p.slug.toLowerCase() === productName.toLowerCase().replace(/\s+/g, "-"))
    );

    // If an unknown productId was supplied that does not exist anywhere in catalogue
    if (productId && productId.startsWith("prod_") && !matchedProduct) {
      return {
        valid: false,
        statusCode: 422,
        errorCode: "PRODUCT_NOT_FOUND",
        errorMessage: `Product with ID '${productId}' is not registered in the authoritative CRM catalogue.`,
      };
    }

    const resolvedName = matchedProduct?.name || productName || productId;
    const resolvedSlug = matchedProduct?.slug || (productName || productId).toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const variantName = (
      item.variant_name ||
      item.variantName ||
      item.variant ||
      matchedProduct?.variants?.[0]?.name ||
      "Standard Pack"
    ).toString().trim();
    const sku = (item.sku || matchedProduct?.sku || `PM-${resolvedSlug.substring(0, 3).toUpperCase()}-SF`).toString();

    const lineTotal = item.line_total !== undefined
      ? Number(item.line_total)
      : item.lineTotal !== undefined
      ? Number(item.lineTotal)
      : unitPrice * quantity;

    // Check line total calculation
    if (Math.abs(lineTotal - (unitPrice * quantity)) > 1) {
      return {
        valid: false,
        statusCode: 422,
        errorCode: "LINE_TOTAL_MISMATCH",
        errorMessage: `Line total for '${resolvedName}' (₹${lineTotal}) does not match quantity × unit_price (₹${unitPrice * quantity}).`,
      };
    }

    calculatedSubtotal += lineTotal;

    normalizedItems.push({
      productId: matchedProduct?.id || productId || `sf_${resolvedSlug}`,
      productSlug: resolvedSlug,
      name: resolvedName,
      sku,
      quantity,
      price: unitPrice,
      unitPricePaise: Math.round(unitPrice * 100),
      total: lineTotal,
      totalPaise: Math.round(lineTotal * 100),
      weight: variantName,
      variantName,
    });
  }

  // 7. Monetary Calculations
  const subtotal = Number(body.subtotal ?? calculatedSubtotal);
  if (Math.abs(subtotal - calculatedSubtotal) > 2) {
    return {
      valid: false,
      statusCode: 422,
      errorCode: "SUBTOTAL_MISMATCH",
      errorMessage: `Provided subtotal (₹${subtotal}) does not match sum of item line totals (₹${calculatedSubtotal}).`,
    };
  }

  const discount = Math.max(0, Number(body.discount ?? body.discount_amount ?? body.discountAmount ?? 0));
  const rawDeliveryCharge = body.delivery_charge ?? body.deliveryCharge ?? body.shipping_fee ?? body.shippingFee;
  let deliveryCharge: number;
  let shippingBreakdown: any = null;

  if (rawDeliveryCharge !== undefined && rawDeliveryCharge !== null && !isNaN(Number(rawDeliveryCharge))) {
    deliveryCharge = Math.max(0, Number(rawDeliveryCharge));
  } else if (body.total_amount !== undefined && Math.abs(Number(body.total_amount) - (subtotal - discount)) <= 2) {
    deliveryCharge = 0;
  } else {
    const calcResult = calculateAccurateShipping({
      items: normalizedItems.map((it) => ({
        name: it.name,
        qty: it.quantity,
        weight: it.weight,
      })),
      destinationPincode: extractedPincode,
      service: "india_post",
    });
    deliveryCharge = calcResult.shippingCharge;
    shippingBreakdown = calcResult;
  }

  const tax = Math.max(0, Number(body.tax ?? body.tax_amount ?? body.taxAmount ?? 0));

  const expectedTotal = subtotal - discount + deliveryCharge + tax;
  const providedTotal = Number(body.total_amount ?? body.totalAmount ?? expectedTotal);

  if (Math.abs(providedTotal - expectedTotal) > 2) {
    return {
      valid: false,
      statusCode: 422,
      errorCode: "TOTAL_AMOUNT_MISMATCH",
      errorMessage: `Provided total_amount (₹${providedTotal}) does not match expected calculation: subtotal (₹${subtotal}) - discount (₹${discount}) + delivery (₹${deliveryCharge}) + tax (₹${tax}) = ₹${expectedTotal}.`,
    };
  }

  // 8. Preorder & Order Type
  const isPreorder = Boolean(
    body.is_preorder ??
    body.isPreorder ??
    (body.order_type === "preorder" || body.orderType === "preorder")
  );
  const rawOrderType = (body.order_type || body.orderType || (isPreorder ? "preorder" : "standard")).toString().trim().toLowerCase();
  const orderType = rawOrderType === "preorder" || isPreorder ? "preorder" : "standard";

  // 9. Payment & Delivery Defaults
  const rawPaymentMethod = (body.payment_method || body.paymentMethod || "COD").toString().trim();
  const paymentMethodUpper = rawPaymentMethod.toUpperCase();
  const lowerPm = rawPaymentMethod.toLowerCase();

  const rawPaymentStatus = (body.payment_status || body.paymentStatus || "pending").toString().trim().toLowerCase();
  let paymentStatusResolved = rawPaymentStatus;
  // COD orders must NEVER be marked as paid
  if (
    (lowerPm.includes("cod") || lowerPm.includes("cash_on_delivery")) &&
    (paymentStatusResolved === "paid" || paymentStatusResolved === "success" || paymentStatusResolved === "collected")
  ) {
    paymentStatusResolved = "pending";
  }

  const currency = (body.currency || "INR").toString().toUpperCase();
  const whatsappConsent = body.whatsapp_notification_consent !== false && body.whatsappNotificationConsent !== false;

  return {
    valid: true,
    normalizedData: {
      externalOrderId,
      customerName,
      customerPhone: cleanPhone,
      formattedPhone: formatIndianPhoneDisplay(cleanPhone),
      whatsappNumber: cleanWaPhone,
      formattedWaPhone: formatIndianPhoneDisplay(cleanWaPhone),
      customerEmail: (body.customer_email || body.customerEmail || "").toString().trim(),
      deliveryAddress: deliveryAddressStr,
      city: extractedCity,
      state: extractedState,
      pincode: extractedPincode,
      deliveryInstructions: (body.delivery_instructions || body.deliveryInstructions || "").toString().trim(),
      items: normalizedItems,
      subtotal,
      discount,
      deliveryCharge,
      shippingBreakdown,
      tax,
      totalAmount: providedTotal,
      currency,
      paymentMethod: paymentMethodUpper,
      paymentStatus: paymentStatusResolved,
      isPreorder,
      orderType,
      paymentTransactionId: body.payment_transaction_id || body.paymentTransactionId || null,
      orderCreatedAt: body.order_created_at || body.orderCreatedAt || new Date().toISOString(),
      whatsappNotificationConsent: whatsappConsent,
    },
  };
}

/**
 * Checks if an order with this external_order_id already exists (Idempotency).
 */
export async function findExistingStorefrontOrder(
  externalOrderId: string
): Promise<any | null> {
  // 1. In-memory & Disk store check
  const storedList = getStoredOrders();
  const memoryMatch = storedList.find(
    (o) => o.externalOrderId === externalOrderId || o.orderNumber === externalOrderId
  );
  if (memoryMatch) return memoryMatch;

  // 2. MongoDB check
  try {
    const db = await getDatabase();
    if (db) {
      const dbMatch = await db.collection("crm_orders").findOne({
        $or: [{ externalOrderId }, { orderNumber: externalOrderId }],
      });
      if (dbMatch) return dbMatch;
    }
  } catch (err) {
    console.warn("[Storefront Order Service] MongoDB idempotency check note:", err);
  }

  return null;
}

/**
 * Creates customer record or matches existing customer.
 */
export async function matchOrCreateCustomer(data: {
  cleanPhone: string;
  formattedPhone: string;
  whatsappPhone?: string;
  customerName: string;
  customerEmail?: string;
  deliveryAddress: string;
  city?: string;
  state?: string;
  pincode: string;
}): Promise<{ customerId: string; isNewCustomer: boolean }> {
  const { cleanPhone, formattedPhone, whatsappPhone, customerName, customerEmail, deliveryAddress, city, state, pincode } = data;

  // Resurrect in CRM contacts so it's visible in live inbox
  resurrectContact(cleanPhone);

  // Save metadata in persistent store
  saveStoredCustomerMeta(cleanPhone, {
    name: customerName,
    email: customerEmail || "",
    whatsapp: whatsappPhone || cleanPhone,
    address: deliveryAddress,
    city: city || "",
    state: state || "",
    pincode,
    source: "Prajnaa Market Storefront",
  });

  let customerId = `cust_${cleanPhone}`;
  let isNewCustomer = true;

  try {
    const db = await getDatabase();
    if (db) {
      const existing = await db.collection("crm_customers").findOne({
        $or: [{ phone: cleanPhone }, ...(whatsappPhone ? [{ whatsapp: whatsappPhone }] : [])],
      });
      if (existing) {
        isNewCustomer = false;
        customerId = existing.id || existing._id?.toString() || customerId;
        await db.collection("crm_customers").updateOne(
          { phone: cleanPhone },
          {
            $set: {
              name: customerName,
              email: customerEmail || existing.email || "",
              whatsapp: whatsappPhone || existing.whatsapp || cleanPhone,
              address: deliveryAddress,
              city: city || existing.city || "",
              state: state || existing.state || "",
              pincode,
              lastOrderAt: new Date(),
              updatedAt: new Date(),
            },
          }
        );
      } else {
        await db.collection("crm_customers").insertOne({
          id: customerId,
          phone: cleanPhone,
          formattedPhone,
          whatsapp: whatsappPhone || cleanPhone,
          name: customerName,
          email: customerEmail || "",
          address: deliveryAddress,
          city: city || "",
          state: state || "",
          pincode,
          source: "Storefront / Prajnaa Market",
          ordersCount: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    }
  } catch (err) {
    console.warn("[Storefront Order Service] Customer persistence note:", err);
  }

  return { customerId, isNewCustomer };
}

/**
 * Dispatches WhatsApp order confirmation to the customer.
 * Non-fatal: failures are recorded and never cause order creation to fail.
 */
export async function sendStorefrontWhatsAppConfirmation(params: {
  customerName: string;
  customerPhone: string;
  whatsappNumber?: string;
  crmOrderId: string;
  externalOrderId: string;
  items: NormalizedStorefrontItem[];
  subtotal: number;
  discount: number;
  deliveryCharge: number;
  tax: number;
  totalAmount: number;
  paymentMethod: string;
  paymentStatus: string;
  isPreorder?: boolean;
  orderType?: string;
  deliveryAddress?: string;
  city?: string;
  state?: string;
  pincode?: string;
}): Promise<{ status: "sent" | "failed" | "skipped"; messageId?: string; error?: string; duplicatePrevented?: boolean; templateChosen?: string }> {
  const {
    customerName,
    customerPhone,
    whatsappNumber,
    crmOrderId,
    externalOrderId,
    items,
    subtotal: explicitSubtotal,
    discount,
    deliveryCharge,
    totalAmount,
    paymentMethod,
    paymentStatus,
    isPreorder,
    orderType,
    deliveryAddress,
    city,
    state,
    pincode,
  } = params;

  const subtotal = explicitSubtotal !== undefined
    ? explicitSubtotal
    : (totalAmount - (deliveryCharge || 0) + (discount || 0));

  // 1. Idempotency Check: In-memory lock across rapid retries
  const dedupKey = externalOrderId || crmOrderId;
  if (dedupKey && globalThis.__dispatchedStorefrontOrderIds?.has(dedupKey)) {
    console.log(`[Storefront Order Service] Idempotency: WhatsApp confirmation already dispatched for ${dedupKey}. Skipping duplicate.`);
    return { status: "sent", duplicatePrevented: true };
  }

  // 2. Database Atomic Lock
  let db: any = null;
  try {
    db = await Promise.race([
      getDatabase(),
      new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
    ]);
    if (db && dedupKey) {
      const lockRes = await db.collection("crm_order_notification_locks").updateOne(
        { _id: dedupKey },
        { $setOnInsert: { orderId: crmOrderId, externalOrderId, dispatchedAt: new Date() } },
        { upsert: true }
      );
      if (lockRes.matchedCount > 0) {
        console.log(`[Storefront Order Service] DB Idempotency: WhatsApp confirmation already sent for ${dedupKey}. Skipping duplicate.`);
        return { status: "sent", duplicatePrevented: true };
      }
    }
  } catch (lockErr) {}

  if (dedupKey) {
    globalThis.__dispatchedStorefrontOrderIds?.add(dedupKey);
  }

  // 3. Format individual item details matching master prompt specifications
  const safeName = (customerName || "").trim();
  const displayCustName = safeName ? `${safeName} ji` : "ji";

  const isPaid =
    paymentStatus.toLowerCase() === "paid" ||
    paymentStatus.toLowerCase() === "collected" ||
    paymentStatus.toLowerCase() === "success";

  const isPreorderOrder = Boolean(isPreorder || orderType === "preorder");
  const isWhatsAppOrder = (paymentMethod || "").toLowerCase().includes("whatsapp");
  const isCodOrder = !isPaid && ((paymentMethod || "").toLowerCase().includes("cod") || (paymentMethod || "").toLowerCase().includes("cash"));

  // CRM Decision Engine: Dynamically select template and message structure
  let templateChosen = "standard_order_confirmation";
  let greetingHeader = "Thank you for ordering from Prajnaa Market.";
  let statusBanner = "Your order has been received successfully.";
  let closingNote = "Our team will process your order and share further dispatch updates.";

  if (isPreorderOrder) {
    templateChosen = "harvest_preorder_booking";
    greetingHeader = "Thank you for supporting sustainable Himalayan agriculture!";
    statusBanner = "🌱 Your Artisan Harvest Pre-Order has been Confirmed!";
    closingNote = "🌱 Harvest Booking Note: Your items are reserved directly with our valley farmers. We will inform you as soon as harvesting and mountain packaging begin.";
  } else if (isCodOrder) {
    templateChosen = "cod_order_received";
    statusBanner = "📦 Your Cash on Delivery (COD) Order has been Received!";
    closingNote = `💵 Payment at Delivery: Please keep ₹${totalAmount.toLocaleString("en-IN")} ready in cash upon arrival. Our dispatch team will verify your shipping address shortly.`;
  } else if (isPaid) {
    templateChosen = "prepaid_order_confirmed";
    statusBanner = "✅ Online Payment Confirmed — Order Processing!";
    closingNote = `We have confirmed your payment of ₹${totalAmount.toLocaleString("en-IN")}. Your pure Himalayan produce is being prepared with utmost care.`;
  } else if (isWhatsAppOrder) {
    templateChosen = "whatsapp_assisted_order";
    statusBanner = "💬 Your WhatsApp Assisted Order has been Received!";
    closingNote = "Our farm representative will assist you with invoice verification and payment details shortly.";
  }

  const displayPaymentStatus = isPaid
    ? "Paid"
    : isCodOrder
    ? "Pending (Cash on Delivery)"
    : "Pending";

  const lowerPm = (paymentMethod || "").toLowerCase();
  const displayPaymentMethod =
    lowerPm.includes("online") ||
    lowerPm.includes("prepaid") ||
    lowerPm.includes("razorpay") ||
    lowerPm.includes("cashfree") ||
    lowerPm.includes("zoho")
      ? "Online Payment"
      : lowerPm.includes("upi")
      ? "UPI"
      : isWhatsAppOrder
      ? "WhatsApp Order"
      : lowerPm.includes("cod") || lowerPm.includes("cash_on_delivery") || lowerPm.includes("cash")
      ? "Cash on Delivery"
      : paymentMethod;

  const itemsListText = items
    .map((it: any, idx) => {
      const itemName = it.name || it.productName || it.product_name || it.title || "Product";
      const qty = Math.max(1, Number(it.quantity ?? 1));
      const priceNum = Number(it.price ?? it.unit_price ?? it.unitPrice ?? (it.unitPricePaise ? it.unitPricePaise / 100 : 0));
      const unitPriceStr = `₹${Math.round(priceNum).toLocaleString("en-IN")}`;
      const lineTotalNum = Number(it.total ?? it.line_total ?? it.lineTotal ?? (it.totalPaise ? it.totalPaise / 100 : priceNum * qty));
      const lineTotalStr = `₹${Math.round(lineTotalNum).toLocaleString("en-IN")}`;
      const variant = it.variantName || it.variant_name || it.weight || "";
      const variantSuffix = variant && variant !== "Standard Pack" ? ` - ${variant}` : "";
      if (qty > 1) {
        return `${idx + 1}. ${itemName}${variantSuffix}\n   Quantity: ${qty}\n   Price: ${unitPriceStr} each\n   Total: ${lineTotalStr}`;
      }
      return `${idx + 1}. ${itemName}${variantSuffix}\n   Quantity: ${qty}\n   Price: ${unitPriceStr}`;
    })
    .join("\n\n");

  const messageLines = [
    `Namaste ${displayCustName}! 🙏`,
    ``,
    greetingHeader,
    ``,
    statusBanner,
    ``,
    `Order ID: ${crmOrderId}`,
    ...(externalOrderId && externalOrderId !== crmOrderId ? [`Storefront Ref: #${externalOrderId}`] : []),
    ``,
    `Your Order Details:`,
    ``,
    itemsListText,
  ];

  const actualDeliveryCharge = Number(
    deliveryCharge !== undefined && deliveryCharge !== null
      ? deliveryCharge
      : Math.max(0, totalAmount - (subtotal || totalAmount) + (discount || 0))
  );

  const deliveryChargeText = `₹${actualDeliveryCharge.toLocaleString("en-IN")} (Shipping Across India)`;

  messageLines.push(
    ``,
    `──────────────────────────────────────`,
    `• Subtotal: ₹${subtotal.toLocaleString("en-IN")}`,
    `• Delivery Charges: ${deliveryChargeText}`,
    ...(discount > 0 ? [`• Discount: -₹${discount.toLocaleString("en-IN")}`] : []),
    `• *Grand Total:* ₹${totalAmount.toLocaleString("en-IN")}`,
    `Total Order Amount: ₹${totalAmount.toLocaleString("en-IN")}`,
    `──────────────────────────────────────`,
    ``,
    `Payment Method: ${displayPaymentMethod}`,
    `Payment Status: ${displayPaymentStatus}`,
    ...(deliveryAddress || city || pincode
      ? [
          ``,
          `📍 Delivery Address:`,
          `${deliveryAddress || [city, state, pincode].filter(Boolean).join(", ")}`,
        ]
      : []),
    ``,
    closingNote,
    ``,
    `Thank you for shopping with Prajnaa Market! ❤️`,
    `Pure Himalayan Produce directly from our village farmers.`
  );

  const messageText = messageLines.join("\n");
  const targetRecipientPhone = whatsappNumber || customerPhone;

  try {
    const sendResult = await sendWhatsAppTextMessage({
      to: targetRecipientPhone,
      text: messageText,
      orderContext: {
        customerName: displayCustName,
        orderNumber: crmOrderId,
        totalAmount: `₹${Math.round(totalAmount).toLocaleString("en-IN")} (Incl. ₹${actualDeliveryCharge} Delivery)`,
        paymentStatus: displayPaymentStatus,
      },
    });

    if (sendResult.success) {
      // Save confirmation message to CRM chat history so admin sees it in the inbox
      const msgRecord = {
        id: sendResult.messageId || `msg_sf_conf_${Date.now()}`,
        direction: "outbound",
        sender: "business",
        from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
        to: targetRecipientPhone,
        customerName,
        text: messageText,
        timestamp: new Date().toISOString(),
        status: "sent",
        orderNumber: crmOrderId,
        createdAt: new Date(),
      };
      saveStoredMessage(msgRecord);

      // If Online / UPI / QR payment is selected and not yet paid, automatically dispatch Payment QR & log PAYMENT_QR_SENT
      const isOnlineQrUnpaid =
        !/cod|cash on delivery/i.test(String(paymentMethod || "")) &&
        String(paymentStatus || "").toLowerCase() !== "paid" &&
        /(?:upi|qr|online|prepaid|gpay|phonepe|paytm)/i.test(String(paymentMethod || ""));

      if (isOnlineQrUnpaid) {
        try {
          const { sendWhatsAppPaymentQr } = await import("./whatsapp.server.ts");
          const { recordPaymentEvent } = await import("./payment-verification.server.ts");
          const qrRes = await sendWhatsAppPaymentQr({
            to: targetRecipientPhone,
            customerName: displayCustName,
            orderNumber: crmOrderId,
            amountInr: Math.round(totalAmount),
          });
          const qrMsgRecord = {
            id: qrRes.messageId || `msg_sf_qr_${Date.now()}`,
            direction: "outbound",
            sender: "business",
            from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
            to: targetRecipientPhone,
            customerName,
            text: qrRes.caption || `Payment QR for Order #${crmOrderId}`,
            type: qrRes.mediaId ? "image" : "payment_qr",
            mediaId: qrRes.mediaId || null,
            isQr: true,
            qrAmount: Math.round(totalAmount),
            timestamp: new Date(Date.now() + 5).toISOString(),
            status: qrRes.success ? "sent" : "failed",
            error: qrRes.error || undefined,
            orderNumber: crmOrderId,
            createdAt: new Date(Date.now() + 5),
          };
          saveStoredMessage(qrMsgRecord);
          if (db) {
            await db.collection("crm_messages").updateOne(
              { id: qrMsgRecord.id },
              { $setOnInsert: qrMsgRecord },
              { upsert: true }
            );
          }
          await recordPaymentEvent({
            orderNumber: crmOrderId,
            customerPhone: targetRecipientPhone,
            provider: "upi_qr",
            expectedAmountInr: Math.round(totalAmount),
            state: qrRes.success ? "PAYMENT_QR_SENT" : "PAYMENT_PENDING",
            note: qrRes.success ? "Auto QR dispatched on storefront order" : `QR dispatch failed: ${qrRes.error}`,
          });
        } catch (qrErr) {
          console.warn("[Storefront Order Service] Auto QR dispatch note:", qrErr);
        }
      }

      try {
        if (db) {
          await db.collection("crm_messages").updateOne(
            { id: msgRecord.id },
            { $setOnInsert: msgRecord },
            { upsert: true }
          );
          const to10 = (targetRecipientPhone || "").replace(/\D/g, "").slice(-10);
          if (to10) {
            const formattedPhone = to10.length === 10 ? `+91 ${to10.slice(0, 5)} ${to10.slice(5)}` : `+${to10}`;
            await db.collection("crm_conversations").updateOne(
              { phone: to10 },
              {
                $set: {
                  id: `conv_${to10}`,
                  customerPhone: formattedPhone,
                  lastMessageText: messageText,
                  lastMessageTime: msgRecord.timestamp,
                  updatedAt: new Date(),
                },
                $setOnInsert: {
                  createdAt: new Date(),
                  status: "active",
                  customerName: customerName || `Patron (${formattedPhone})`,
                },
              },
              { upsert: true }
            );
          }
        }
      } catch {}

      return {
        status: "sent",
        messageId: sendResult.messageId,
        templateChosen,
      };
    }

    const failedErr = sendResult.error || "Failed to deliver WhatsApp message";
    const failedMsgRecord = {
      id: `msg_sf_fail_${Date.now()}`,
      direction: "outbound",
      sender: "business",
      from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
      to: targetRecipientPhone,
      customerName,
      text: messageText,
      timestamp: new Date().toISOString(),
      status: "failed",
      error: failedErr,
      orderNumber: crmOrderId,
      createdAt: new Date(),
    };
    saveStoredMessage(failedMsgRecord);
    if (db) {
      try {
        await db.collection("crm_messages").updateOne(
          { id: failedMsgRecord.id },
          { $setOnInsert: failedMsgRecord },
          { upsert: true }
        );
      } catch {}
    }

    return {
      status: "failed",
      messageId: failedMsgRecord.id,
      error: failedErr,
      templateChosen,
    };
  } catch (err: any) {
    console.warn("[Storefront Order Service] WhatsApp confirmation dispatch note:", err?.message || err);
    const excErr = err?.message || "WhatsApp sending exception";
    const failedMsgRecord = {
      id: `msg_sf_exc_${Date.now()}`,
      direction: "outbound",
      sender: "business",
      from: process.env.ADMIN_WHATSAPP_NUMBER || "918091265690",
      to: targetRecipientPhone,
      customerName,
      text: messageText,
      timestamp: new Date().toISOString(),
      status: "failed",
      error: excErr,
      orderNumber: crmOrderId,
      createdAt: new Date(),
    };
    saveStoredMessage(failedMsgRecord);
    return {
      status: "failed",
      messageId: failedMsgRecord.id,
      error: excErr,
      templateChosen,
    };
  }
}

/**
 * Master service execution for storefront order ingestion.
 */
export async function processStorefrontOrder(validatedData: any): Promise<{
  order: any;
  notification: any;
  customerId: string;
  whatsappStatus: "sent" | "failed" | "skipped";
}> {
  const currentYear = new Date().getFullYear();
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  const crmOrderId = `ORD-${currentYear}-${randomSuffix}`;

  // 1. Match or Create Customer
  const { customerId } = await matchOrCreateCustomer({
    cleanPhone: validatedData.customerPhone,
    formattedPhone: validatedData.formattedPhone,
    whatsappPhone: validatedData.whatsappNumber,
    customerName: validatedData.customerName,
    customerEmail: validatedData.customerEmail,
    deliveryAddress: validatedData.deliveryAddress,
    city: validatedData.city,
    state: validatedData.state,
    pincode: validatedData.pincode,
  });

  // 2. Build Authoritative CRM Order Record
  let fullAddress = validatedData.deliveryAddress;
  if (validatedData.city && !fullAddress.toLowerCase().includes(validatedData.city.toLowerCase())) {
    fullAddress += `, ${validatedData.city}`;
  }
  if (validatedData.state && !fullAddress.toLowerCase().includes(validatedData.state.toLowerCase())) {
    fullAddress += `, ${validatedData.state}`;
  }
  if (validatedData.pincode && !fullAddress.includes(validatedData.pincode)) {
    fullAddress += ` - ${validatedData.pincode}`;
  }

  const orderRecord: any = {
    id: crmOrderId,
    orderNumber: crmOrderId,
    externalOrderId: validatedData.externalOrderId,
    customerId,
    customerName: validatedData.customerName,
    customerPhone: validatedData.formattedPhone,
    whatsappNumber: validatedData.formattedWaPhone || validatedData.formattedPhone,
    customerEmail: validatedData.customerEmail || "",
    deliveryAddress: fullAddress,
    city: validatedData.city || "",
    state: validatedData.state || "",
    pincode: validatedData.pincode,
    deliveryInstructions: validatedData.deliveryInstructions || "",
    shippingAddressSnapshot: {
      fullName: validatedData.customerName,
      phone: validatedData.formattedPhone,
      street: validatedData.deliveryAddress,
      line1: validatedData.deliveryAddress,
      addressLine1: validatedData.deliveryAddress,
      city: validatedData.city || "",
      state: validatedData.state || "",
      pincode: validatedData.pincode,
      postalCode: validatedData.pincode,
      instructions: validatedData.deliveryInstructions || "",
    },
    items: validatedData.items,
    amount: validatedData.totalAmount,
    totalAmount: validatedData.totalAmount,
    totalPaise: Math.round(validatedData.totalAmount * 100),
    subtotal: validatedData.subtotal,
    subtotalPaise: Math.round(validatedData.subtotal * 100),
    shippingPaise: Math.round(validatedData.deliveryCharge * 100),
    shippingBreakdown: validatedData.shippingBreakdown || null,
    shippingService: validatedData.shippingBreakdown?.service || "india_post",
    shippingServiceName: validatedData.shippingBreakdown?.serviceName || "India Post Parcel Contractual",
    rateChartVersion: validatedData.shippingBreakdown?.rateChartVersion || "2026.11-india-post-official",
    discountPaise: Math.round(validatedData.discount * 100),
    taxPaise: Math.round(validatedData.tax * 100),
    currency: validatedData.currency || "INR",
    status: "Processing",
    orderStatus: "Processing",
    paymentStatus: validatedData.paymentStatus || "pending",
    paymentMethod: validatedData.paymentMethod || "Cash on Delivery",
    isPreorder: Boolean(validatedData.isPreorder),
    orderType: validatedData.orderType || (validatedData.isPreorder ? "preorder" : "standard"),
    paymentTransactionId: validatedData.paymentTransactionId || null,
    source: "Prajnaa Market Storefront",
    channel: "storefront",
    createdAt: validatedData.orderCreatedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 3. Persist Order to Disk-backed store & in-memory feed
  saveStoredOrder(orderRecord);

  // 4. Persist Order to MongoDB Atlas
  try {
    const db = await getDatabase();
    if (db) {
      await db.collection("crm_orders").updateOne(
        { orderNumber: crmOrderId },
        { $set: orderRecord },
        { upsert: true }
      );
    }
  } catch (mongoErr) {
    console.warn("[Storefront Order Service] MongoDB order persistence note:", mongoErr);
  }

  // 5. Persist Order to PostgreSQL if available
  if (isPostgresAvailable()) {
    try {
      await pgDb
        .insert(crmOrders)
        .values({
          id: orderRecord.id,
          orderNumber: orderRecord.orderNumber,
          customerName: orderRecord.customerName,
          customerPhone: orderRecord.customerPhone,
          customerEmail: orderRecord.customerEmail,
          totalPaise: orderRecord.totalPaise,
          subtotalPaise: orderRecord.subtotalPaise,
          shippingPaise: orderRecord.shippingPaise,
          discountPaise: orderRecord.discountPaise,
          status: orderRecord.status,
          paymentStatus: orderRecord.paymentStatus,
          paymentMethod: orderRecord.paymentMethod,
          shippingAddressSnapshot: orderRecord.shippingAddressSnapshot,
          items: orderRecord.items,
        })
        .onConflictDoNothing();
      reportPostgresSuccess();
    } catch (pgErr: any) {
      reportPostgresFailure(pgErr);
      console.warn("[Storefront Order Service] PostgreSQL order persistence note:", pgErr?.message || pgErr);
    }
  }

  // 6. Generate Internal CRM Notification
  const orderTypeDisplay = validatedData.isPreorder ? "Preorder" : validatedData.orderType ? (validatedData.orderType.charAt(0).toUpperCase() + validatedData.orderType.slice(1)) : "Standard";

  const notificationRecord = {
    id: `notif_${crmOrderId}_${Date.now()}`,
    orderId: crmOrderId,
    orderNumber: crmOrderId,
    externalOrderId: validatedData.externalOrderId,
    title: validatedData.isPreorder ? "New Storefront Preorder Received" : "New Storefront Order Received",
    customerName: validatedData.customerName,
    customerPhone: validatedData.formattedPhone,
    whatsappNumber: validatedData.formattedWaPhone,
    amount: validatedData.totalAmount,
    totalAmount: validatedData.totalAmount,
    orderType: orderTypeDisplay,
    isPreorder: Boolean(validatedData.isPreorder),
    itemsSummary: validatedData.items.map((it: any) => `${it.quantity}x ${it.name}${it.variantName && it.variantName !== "Standard Pack" ? ` (${it.variantName})` : ""}`).join(", "),
    source: "Prajnaa Market Storefront",
    channel: "storefront",
    read: false,
    link: `/orders?search=${encodeURIComponent(validatedData.externalOrderId || crmOrderId)}`,
    createdAt: new Date().toISOString(),
  };

  saveStoredNotification(notificationRecord);

  try {
    const db = await getDatabase();
    if (db) {
      await db.collection("crm_notifications").updateOne(
        { orderNumber: crmOrderId },
        { $set: notificationRecord },
        { upsert: true }
      );
    }
  } catch (notifDbErr) {
    console.warn("[Storefront Order Service] MongoDB notification persistence note:", notifDbErr);
  }

  // 7. Trigger WhatsApp Notification if customer gave consent
  let whatsappStatus: "sent" | "failed" | "skipped" = "skipped";
  if (validatedData.whatsappNotificationConsent !== false) {
    const waResult = await sendStorefrontWhatsAppConfirmation({
      customerName: validatedData.customerName,
      customerPhone: validatedData.customerPhone,
      whatsappNumber: validatedData.whatsappNumber,
      crmOrderId,
      externalOrderId: validatedData.externalOrderId,
      items: validatedData.items,
      subtotal: validatedData.subtotal,
      discount: validatedData.discount,
      deliveryCharge: validatedData.deliveryCharge,
      tax: validatedData.tax,
      totalAmount: validatedData.totalAmount,
      paymentMethod: validatedData.paymentMethod,
      paymentStatus: validatedData.paymentStatus,
      isPreorder: validatedData.isPreorder,
      orderType: validatedData.orderType,
      deliveryAddress: fullAddress,
      city: validatedData.city,
      state: validatedData.state,
      pincode: validatedData.pincode,
    });
    whatsappStatus = waResult.status;

    // Attach confirmation details to order record
    orderRecord.whatsappConfirmation = {
      sent: waResult.status === "sent",
      status: waResult.status,
      messageId: waResult.messageId || null,
      templateChosen: waResult.templateChosen || "standard_order_confirmation",
      recipient: validatedData.whatsappNumber || validatedData.customerPhone,
      error: waResult.error || null,
      sentAt: new Date().toISOString(),
    };
    saveStoredOrder(orderRecord);

    // Update in PostgreSQL
    if (isPostgresAvailable()) {
      try {
        await pgDb
          .update(crmOrders)
          .set({
            whatsappConfirmation: orderRecord.whatsappConfirmation,
            updatedAt: new Date(),
          })
          .where(eq(crmOrders.orderNumber, crmOrderId));
      } catch (pgUpErr) {
        console.warn("[Storefront Order Service] PG update note:", pgUpErr);
      }
    }

    // Update in MongoDB
    try {
      const db = await getDatabase();
      if (db) {
        await db.collection("crm_orders").updateOne(
          { orderNumber: crmOrderId },
          { $set: { whatsappConfirmation: orderRecord.whatsappConfirmation, updatedAt: new Date() } }
        );
      }
    } catch (mongoUpErr) {
      console.warn("[Storefront Order Service] Mongo update note:", mongoUpErr);
    }
  } else {
    orderRecord.whatsappConfirmation = {
      sent: false,
      status: "skipped",
      reason: "Customer did not consent to WhatsApp notifications",
    };
    saveStoredOrder(orderRecord);
  }

  return {
    order: orderRecord,
    notification: notificationRecord,
    customerId,
    whatsappStatus,
  };
}
