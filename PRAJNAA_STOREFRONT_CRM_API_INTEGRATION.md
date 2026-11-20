# Prajnaa Market Storefront ↔ Prajnaa WhatsApp CRM Order Integration API Contract

This document provides the complete, production-verified specification for integrating the **Prajnaa Market Storefront** (`https://market.prajnaa.in`) with the **Prajnaa WhatsApp CRM** (`https://crm.prajnaa.in`).

Whenever a customer completes checkout on `market.prajnaa.in`, the storefront backend dispatches the completed order payload to the CRM API. The CRM automatically records the customer, creates the order in the unified CRM database, displays an instant alert in the CRM Notifications section, and delivers an itemized WhatsApp confirmation message to the customer.

---

## 1. Environment & Architecture Overview

| Component | Production Domain | Description |
| :--- | :--- | :--- |
| **Storefront** | `https://market.prajnaa.in` | Customer-facing Next.js storefront application |
| **CRM Backend & UI** | `https://crm.prajnaa.in` | Full-stack Next.js CRM application (UI + Server-side API Routes) |
| **Integration Base URL** | `https://crm.prajnaa.in` | Verified backend host for all CRM API calls |
| **Integration Endpoint** | `/api/integrations/storefront/orders` | Ingests completed storefront orders |
| **Full API URL** | `https://crm.prajnaa.in/api/integrations/storefront/orders` | Complete endpoint URL |

> **Security Note:** This integration is strictly **Server-to-Server**. The storefront backend (e.g. Next.js API Route, Server Action, or Node.js microservice) must make this call after payment authorization/confirmation. Never expose the integration secret in client-side/browser JavaScript.

---

## 2. Authentication

Every request must include the shared integration secret in one of two supported header formats:

1. **Custom Header (Recommended):**
   ```http
   x-crm-integration-secret: <YOUR_INTEGRATION_SECRET>
   ```
2. **Standard Authorization Header:**
   ```http
   Authorization: Bearer <YOUR_INTEGRATION_SECRET>
   ```

### Server Configuration
- **Production CRM Environment Variable:** `CRM_INTEGRATION_SECRET` (configured in production Coolify/Vercel)
- **Storefront Environment Variable:** Set `CRM_INTEGRATION_SECRET=<secret>` and `CRM_API_BASE_URL=https://crm.prajnaa.in` in your storefront `.env.production`.
- **Local Dev Fallback Secret:** In local non-production development environments, the fallback secret `prajnaa_storefront_crm_secret_dev` can be used.

---

## 3. API Specification: `POST /api/integrations/storefront/orders`

### 3.1 Request Headers
```http
POST /api/integrations/storefront/orders HTTP/1.1
Host: crm.prajnaa.in
Content-Type: application/json
x-crm-integration-secret: YOUR_STOREFRONT_CRM_SECRET
```

### 3.2 Request Schema

| Field Name | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `external_order_id` | `string` | **Yes** | Unique order ID from Prajnaa Market Storefront (e.g., `PM-2026-9812`). Used for idempotency and duplicate prevention. |
| `customer_name` | `string` | **Yes** | Full name of the customer (min 2 characters). |
| `customer_phone` | `string` | **Yes** | 10-digit Indian mobile number (e.g. `"9816012345"` or `"+91 98160 12345"`). Normalizes automatically to `+91 XXXXX XXXXX`. |
| `customer_email` | `string` | No | Customer's email address. |
| `delivery_address` | `string` \| `object` | **Yes** | Shipping address. Can be a formatted string or an object `{ line1, line2, city, state, pin_code, country }`. |
| `city` | `string` | No | City (auto-extracted if provided in `delivery_address` object). |
| `state` | `string` | No | State (auto-extracted if provided in `delivery_address` object). |
| `pincode` | `string` | **Yes** | 6-digit Indian PIN Code (e.g. `"560103"`). Can be top-level or inside `delivery_address.pin_code`. |
| `delivery_instructions` | `string` | No | Customer notes or delivery instructions (e.g. `"Ring bell twice, leave with guard"`). |
| `items` | `array` | **Yes** | Array of ordered items (must contain at least 1 item). See item schema below. |
| `subtotal` | `number` | **Yes** | Sum of all item line totals in INR. Must equal `sum(quantity * unit_price)`. |
| `discount_amount` | `number` | No | Total discount applied in INR (default `0`). Aliases: `discount`, `discountAmount`. |
| `delivery_charge` | `number` | No | Shipping or delivery fee in INR (default `0`). Aliases: `deliveryCharge`, `shipping_fee`. |
| `tax_amount` | `number` | No | Applicable tax or GST in INR (default `0`). Aliases: `tax`, `taxAmount`. |
| `total_amount` | `number` | **Yes** | Final amount paid/payable in INR. Must equal `subtotal - discount + delivery + tax`. |
| `currency` | `string` | No | Currency code (default `"INR"`). |
| `payment_method` | `string` | No | Payment method, e.g. `"prepaid_razorpay"`, `"upi"`, `"credit_card"`, `"cash_on_delivery"`. |
| `payment_status` | `string` | No | `"paid"`, `"pending"`, or `"failed"`. (Default: `"paid"` for prepaid, `"pending"` for COD). |
| `payment_transaction_id`| `string` | No | Payment gateway transaction/charge ID (e.g. `pay_O4k9qQ17`). |
| `order_created_at` | `string` | No | ISO 8601 timestamp of order placement on storefront. Defaults to current timestamp. |
| `whatsapp_notification_consent` | `boolean` | No | If `true` (default), triggers an itemized confirmation WhatsApp message to the customer. Set `false` if customer opted out. |

#### Item Object Schema (`items[]`)
| Field Name | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `product_id` | `string` | **Yes\*** | Authoritative CRM product identifier (e.g., `"prod_honey"`, `"prod_almond"`, `"prod_walnut"`). |
| `product_name` | `string` | **Yes\*** | Product name matching catalogue item. (\*At least one of `product_id` or `product_name` must be provided). |
| `sku` | `string` | No | Storefront product SKU (e.g. `"PM-HNY-500"`). |
| `quantity` | `number` | **Yes** | Quantity ordered (positive integer $\ge 1$). |
| `unit_price` | `number` | **Yes** | Unit price in INR. |
| `line_total` | `number` | No | Line total in INR (`unit_price * quantity`). Validated against quantity $\times$ price. |
| `variant_name` | `string` | No | Variant name or packaging specification (e.g. `"500g Glass Jar"`, `"1kg Family Pack"`). |

---

## 4. Complete Request Example (JSON)

```json
{
  "external_order_id": "PM-2026-89412",
  "customer_name": "Aman Verma",
  "customer_phone": "9816012345",
  "customer_email": "aman.verma@example.com",
  "delivery_address": {
    "line1": "Flat 402, Pine Wood Apartments",
    "line2": "Near Central Park, Mall Road",
    "city": "Shimla",
    "state": "Himachal Pradesh",
    "pin_code": "171001",
    "country": "India"
  },
  "delivery_instructions": "Please leave at door if unreachable",
  "items": [
    {
      "product_id": "prod_honey",
      "product_name": "Himalayan Raw Flora Honey",
      "sku": "PM-HNY-500",
      "quantity": 2,
      "unit_price": 550,
      "line_total": 1100,
      "variant_name": "500g Glass Jar"
    },
    {
      "product_id": "prod_almond",
      "product_name": "Himalayan Organic Almonds (Badam)",
      "sku": "PM-ALM-500",
      "quantity": 1,
      "unit_price": 720,
      "line_total": 720,
      "variant_name": "500g Pack"
    }
  ],
  "subtotal": 1820,
  "discount_amount": 100,
  "delivery_charge": 0,
  "tax_amount": 0,
  "total_amount": 1720,
  "currency": "INR",
  "payment_method": "prepaid_razorpay",
  "payment_status": "paid",
  "payment_transaction_id": "pay_O4k9qQ1789",
  "whatsapp_notification_consent": true
}
```

---

## 5. API Response Contracts

### 5.1 Success Response (`201 Created`)
Returned when the order is successfully ingested, customer profile resolved/created, order created in persistent stores, internal notification emitted, and WhatsApp message queued.

```json
{
  "success": true,
  "message": "Order successfully received and processed by Prajnaa CRM.",
  "data": {
    "crm_order_id": "ORD-2026-1049",
    "external_order_id": "PM-2026-89412",
    "customer_id": "cust_9816012345",
    "customer_name": "Aman Verma",
    "customer_phone": "+91 98160 12345",
    "total_amount": 1720,
    "currency": "INR",
    "order_status": "Processing",
    "payment_status": "paid",
    "payment_method": "PREPAID_RAZORPAY",
    "items_count": 2,
    "notification_created": true,
    "notification_id": "notif_ORD-2026-1049_1774167600000",
    "whatsapp_notification_status": "sent",
    "created_at": "2026-11-20T05:51:24.000Z"
  }
}
```

---

### 5.2 Error Responses

#### `401 Unauthorized`
Returned when the integration secret is missing, mismatched, or invalid.
```json
{
  "success": false,
  "error": "UNAUTHORIZED",
  "message": "Invalid or missing integration secret. Provide the secret in header 'x-crm-integration-secret' or 'Authorization: Bearer <secret>'."
}
```

#### `400 Bad Request`
Returned when mandatory fields are missing or phone number format is invalid.
```json
{
  "success": false,
  "error": "INVALID_PHONE_NUMBER",
  "message": "Field 'customer_phone' must be a valid 10-digit Indian mobile number."
}
```

#### `409 Conflict` (Duplicate Order / Idempotency)
Returned when an order with the same `external_order_id` was already ingested. Prevents accidental double orders if the storefront retries.
```json
{
  "success": false,
  "error": "DUPLICATE_ORDER",
  "message": "Order with external_order_id 'PM-2026-89412' has already been processed by CRM.",
  "existing_crm_order_id": "ORD-2026-1049",
  "external_order_id": "PM-2026-89412",
  "status": "Processing",
  "created_at": "2026-11-20T05:51:24.000Z"
}
```

#### `422 Unprocessable Entity` (Catalogue or Calculation Mismatch)
Returned when:
- Product ID is not in the CRM catalogue (`"PRODUCT_NOT_FOUND"`)
- Item quantity is $\le 0$ (`"INVALID_QUANTITY"`)
- `line_total` does not match `unit_price * quantity` (`"LINE_TOTAL_MISMATCH"`)
- `total_amount` does not equal `subtotal - discount + delivery + tax` (`"TOTAL_AMOUNT_MISMATCH"`)

```json
{
  "success": false,
  "error": "TOTAL_AMOUNT_MISMATCH",
  "message": "Provided total_amount (₹9999) does not match expected calculation: subtotal (₹1820) - discount (₹100) + delivery (₹0) + tax (₹0) = ₹1720."
}
```

---

## 6. WhatsApp Order Confirmation Flow

1. **Automatic Delivery:**
   When `whatsapp_notification_consent` is `true` (default), the CRM instantly formats and dispatches an itemized WhatsApp confirmation via Meta WhatsApp Cloud API:
   ```text
   Namaste Aman Verma ji! 🙏

   Thank you for ordering with Prajnaa. Your order ORD-2026-1049 has been received successfully!

   📦 Order Summary:
   • 2x Himalayan Raw Flora Honey (500g Glass Jar) - ₹1,100
   • 1x Himalayan Organic Almonds (Badam) (500g Pack) - ₹720

   💰 Total Amount: ₹1,720 (Paid)
   💳 Payment: PREPAID_RAZORPAY
   📍 Delivery Address: Flat 402, Pine Wood Apartments, Shimla, Himachal Pradesh - 171001

   Our team is preparing your authentic Himalayan harvest. We will share your tracking details once dispatched!
   ```
2. **Resilience & Non-fatal Fallback:**
   Even if the customer's phone is not on WhatsApp or Meta Cloud API is experiencing rate limits, the order **is 100% safely persisted** in CRM Orders and CRM Notifications. The API response will reflect `"whatsapp_notification_status": "failed"`, but the HTTP response remains `201 Created`.

---

## 7. Ready-to-Use TypeScript Integration Client

Copy and paste this helper function into your Storefront application (e.g. `lib/crm-integration.ts`):

```typescript
// lib/crm-integration.ts

interface StorefrontOrderItem {
  product_id?: string;
  product_name: string;
  sku?: string;
  quantity: number;
  unit_price: number;
  line_total?: number;
  variant_name?: string;
}

interface StorefrontOrderPayload {
  external_order_id: string;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  delivery_address: string | {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    pin_code: string;
    country?: string;
  };
  delivery_instructions?: string;
  items: StorefrontOrderItem[];
  subtotal: number;
  discount_amount?: number;
  delivery_charge?: number;
  tax_amount?: number;
  total_amount: number;
  currency?: string;
  payment_method: string;
  payment_status: "paid" | "pending" | "failed";
  payment_transaction_id?: string;
  whatsapp_notification_consent?: boolean;
}

/**
 * Dispatches a completed Storefront order to Prajnaa WhatsApp CRM
 */
export async function sendOrderToPrajnaaCrm(order: StorefrontOrderPayload) {
  const CRM_BASE_URL = process.env.CRM_API_BASE_URL || "https://crm.prajnaa.in";
  const CRM_SECRET = process.env.CRM_INTEGRATION_SECRET;

  if (!CRM_SECRET) {
    throw new Error("[CRM Integration] Missing CRM_INTEGRATION_SECRET environment variable");
  }

  const endpoint = `${CRM_BASE_URL.replace(/\/$/, "")}/api/integrations/storefront/orders`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-crm-integration-secret": CRM_SECRET,
    },
    body: JSON.stringify(order),
  });

  const data = await response.json();

  if (response.status === 409) {
    // Already ingested (idempotent retry)
    console.warn(`[CRM Integration] Order ${order.external_order_id} was already ingested into CRM:`, data);
    return { duplicate: true, data };
  }

  if (!response.ok) {
    console.error(`[CRM Integration] Failed to send order to CRM (${response.status}):`, data);
    throw new Error(data.message || "Failed to sync order with Prajnaa CRM");
  }

  console.log(`[CRM Integration] Successfully synced order ${order.external_order_id} -> CRM Order ${data.data.crm_order_id}`);
  return { duplicate: false, data: data.data };
}
```

---

## 8. cURL Testing Commands

### Successful Order Test (Online Payment)
```bash
curl -X POST https://crm.prajnaa.in/api/integrations/storefront/orders \
  -H "Content-Type: application/json" \
  -H "x-crm-integration-secret: YOUR_SECRET_HERE" \
  -d '{
    "external_order_id": "TEST-SF-101",
    "customer_name": "Aman Verma",
    "customer_phone": "9816012345",
    "delivery_address": "House 10, Mall Road, Shimla 171001",
    "pincode": "171001",
    "items": [
      {
        "product_id": "prod_honey",
        "product_name": "Himalayan Raw Flora Honey",
        "quantity": 1,
        "unit_price": 550,
        "line_total": 550
      }
    ],
    "subtotal": 550,
    "discount_amount": 0,
    "total_amount": 550,
    "payment_method": "prepaid_razorpay",
    "payment_status": "paid",
    "whatsapp_notification_consent": true
  }'
```

### Cash on Delivery (COD) Test
```bash
curl -X POST https://crm.prajnaa.in/api/integrations/storefront/orders \
  -H "Content-Type: application/json" \
  -H "x-crm-integration-secret: YOUR_SECRET_HERE" \
  -d '{
    "external_order_id": "TEST-COD-102",
    "customer_name": "Sunita Devi",
    "customer_phone": "9876543210",
    "delivery_address": "Village Shoghi, Solan Highway 171219",
    "pincode": "171219",
    "items": [
      {
        "product_id": "prod_almond",
        "product_name": "Himalayan Organic Almonds (Badam)",
        "quantity": 1,
        "unit_price": 720,
        "line_total": 720
      }
    ],
    "subtotal": 720,
    "total_amount": 720,
    "payment_method": "cash_on_delivery",
    "payment_status": "pending",
    "whatsapp_notification_consent": true
  }'
```
