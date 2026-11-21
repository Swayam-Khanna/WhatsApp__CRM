# Prajnaa Market Storefront ↔ Prajnaa WhatsApp CRM Order Integration API Contract

This document provides the complete, production-verified specification for integrating the **Prajnaa Market Storefront** (`https://market.prajnaa.in`) with the **Prajnaa WhatsApp CRM** (`https://crm.prajnaa.in`).

Whenever a customer completes checkout on `market.prajnaa.in`, the storefront backend dispatches the completed order payload to the CRM API. The CRM automatically records the customer, creates the order in the unified CRM database, displays an instant alert in the CRM Notifications section, and delivers an itemized WhatsApp confirmation message to the customer.

---

## 1. Architecture & Deployment Status (Important for Colleague)

The CRM backend runs on Next.js on `https://crm.prajnaa.in`. Depending on whether your latest codebase changes have already been deployed to Coolify production or not, you have **two supported endpoints**:

| Endpoint Option | URL Path | Availability | When to Use |
| :--- | :--- | :--- | :--- |
| **Option 1: Live Production Endpoint (Ready Today)** | `POST https://crm.prajnaa.in/api/crm/orders` | **Immediately Live** on production | Use this right now if you want instant integration without waiting for server deployment. |
| **Option 2: Dedicated Storefront Route (Enhanced)** | `POST https://crm.prajnaa.in/api/integrations/storefront/orders` | Active in latest commit (requires git pull / deploy on Coolify) | Use this for dedicated catalogue validation, strict duplicate 409 checks, and storefront-specific error codes. |

> 💡 **Why your colleague might have seen an error earlier:**
> If your colleague tested `https://crm.prajnaa.in/api/integrations/storefront/orders` before the latest code was deployed to the production Coolify server, it returned **404 Not Found**.
> **Solution:** Use **Option 1 (`/api/crm/orders`)** for immediate live testing today, or deploy the latest git commit so that **Option 2 (`/api/integrations/storefront/orders`)** is activated. **Both endpoints now accept identical payloads and headers!**

---

## 2. Authentication

Both endpoints accept the shared secret using either header format:

1. **Option A (API Key):**
   ```http
   x-crm-api-key: YOUR_CRM_SECRET
   ```
2. **Option B (Integration Secret):**
   ```http
   x-crm-integration-secret: YOUR_CRM_SECRET
   ```
3. **Option C (Standard Bearer Token):**
   ```http
   Authorization: Bearer YOUR_CRM_SECRET
   ```

*In development environments, if no secret is configured, the development fallback secret is `prajnaa_storefront_crm_secret_dev`.*

---

## 3. Option 1: Live Production Endpoint (`/api/crm/orders`)

- **URL:** `POST https://crm.prajnaa.in/api/crm/orders`
- **CORS:** Enabled (`Access-Control-Allow-Origin: *`)
- **Headers:**
  - `Content-Type: application/json`
  - `x-crm-api-key: <SECRET>` (or `x-crm-integration-secret: <SECRET>`)

### 3.1 Dual-Schema Support
This endpoint accepts **both** Storefront format (amounts in Rupees, snake_case) and Legacy CRM format (amounts in Paise, camelCase):

#### Storefront Format (Recommended):
```json
{
  "external_order_id": "PM-2026-98124",
  "customer_name": "Aman Verma",
  "customer_phone": "9816012345",
  "customer_email": "aman.verma@example.com",
  "delivery_address": "House No. 42, Green Glen Layout, Bellandur, Bangalore, Karnataka",
  "pincode": "560103",
  "total_amount": 1720,
  "payment_method": "PREPAID_UPI",
  "payment_status": "paid",
  "items": [
    {
      "product_id": "prod_honey",
      "name": "Organic Wild Himalayan Forest Honey",
      "quantity": 2,
      "unit_price": 860,
      "variant_name": "500g Glass Jar"
    }
  ]
}
```

#### Legacy CRM Format (Also fully supported):
```json
{
  "orderNumber": "PM-2026-98124",
  "customerName": "Aman Verma",
  "customerPhone": "9816012345",
  "customerEmail": "aman.verma@example.com",
  "deliveryAddress": "House No. 42, Green Glen Layout, Bangalore",
  "pincode": "560103",
  "totalPaise": 172000,
  "paymentMethod": "UPI",
  "paymentStatus": "paid",
  "items": [
    {
      "productId": "prod_honey",
      "name": "Organic Wild Himalayan Forest Honey",
      "quantity": 2,
      "price": 860,
      "unitPricePaise": 86000,
      "totalPaise": 172000,
      "weight": "500g Glass Jar"
    }
  ]
}
```

### 3.2 Live cURL Command (Option 1)
```bash
curl -X POST https://crm.prajnaa.in/api/crm/orders \
  -H "Content-Type: application/json" \
  -H "x-crm-api-key: YOUR_CRM_SECRET" \
  -d '{
    "external_order_id": "PM-2026-98124",
    "customer_name": "Aman Verma",
    "customer_phone": "9816012345",
    "delivery_address": "House No. 42, Green Glen Layout, Bangalore",
    "pincode": "560103",
    "total_amount": 1720,
    "payment_method": "UPI",
    "payment_status": "paid",
    "items": [
      {
        "product_id": "prod_honey",
        "name": "Organic Wild Himalayan Forest Honey",
        "quantity": 2,
        "unit_price": 860,
        "variant_name": "500g Glass Jar"
      }
    ]
  }'
```

### 3.3 Success Response (HTTP 200)
```json
{
  "success": true,
  "order": {
    "id": "PM-2026-98124",
    "orderNumber": "PM-2026-98124",
    "customerName": "Aman Verma",
    "customerPhone": "+91 98160 12345",
    "customerEmail": "aman.verma@example.com",
    "totalPaise": 172000,
    "amount": 1720,
    "totalAmount": 1720,
    "status": "Processing",
    "paymentStatus": "paid",
    "paymentMethod": "UPI",
    "source": "storefront"
  },
  "whatsapp": {
    "sent": true,
    "duplicatePrevented": false,
    "messageId": "wamid.HBgMOTE...",
    "mode": "cloud_api"
  }
}
```

---

## 4. Option 2: Dedicated Storefront Route (`/api/integrations/storefront/orders`)

- **URL:** `POST https://crm.prajnaa.in/api/integrations/storefront/orders`
- **Features:** Comprehensive schema validation, authoritative product catalogue verification, duplicate 409 Conflict protection, automatic customer upsert, and itemized WhatsApp confirmation.

### 4.1 Schema Specification

| Field Name | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `external_order_id` | `string` | **Yes** | Unique order ID from Prajnaa Market Storefront (e.g., `PM-2026-98124`). |
| `customer_name` | `string` | **Yes** | Full name of the customer. |
| `customer_phone` | `string` | **Yes** | 10-digit Indian mobile number (e.g. `"9816012345"`). |
| `customer_email` | `string` | No | Customer's email address. |
| `delivery_address` | `string` \| `object` | **Yes** | Shipping address. Can be a string or `{ line1, line2, city, state, pin_code }`. |
| `pincode` | `string` | **Yes** | 6-digit Indian PIN Code (e.g. `"560103"`). |
| `items` | `array` | **Yes** | Array of ordered items ($\ge 1$). |
| `subtotal` | `number` | **Yes** | Sum of items in INR. |
| `discount_amount` | `number` | No | Total discount in INR (default `0`). Aliases: `discount`. |
| `delivery_charge` | `number` | No | Delivery fee in INR (default `0`). Aliases: `deliveryCharge`. |
| `tax_amount` | `number` | No | Tax/GST in INR (default `0`). Aliases: `tax`. |
| `total_amount` | `number` | **Yes** | Final amount in INR (`subtotal - discount + delivery + tax`). |
| `currency` | `string` | No | `"INR"`. |
| `payment_method` | `string` | No | `"PREPAID_RAZORPAY"`, `"UPI"`, `"COD"`, etc. |
| `payment_status` | `string` | No | `"paid"` or `"pending"`. |
| `payment_transaction_id`| `string` | No | Gateway transaction reference. |
| `whatsapp_notification_consent` | `boolean` | No | `true` (default) sends WhatsApp confirmation. Set `false` if customer opted out. |

#### Item Schema (`items[]`)
| Field Name | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `product_id` | `string` | **Yes\*** | Authoritative product ID (e.g. `"prod_honey"`, `"prod_almond"`, `"prod_walnut"`). |
| `product_name` | `string` | **Yes\*** | Product name matching catalogue. (\*At least one of `product_id` or `product_name` must be provided). |
| `quantity` | `number` | **Yes** | Quantity ordered (integer $\ge 1$). |
| `unit_price` | `number` | **Yes** | Price per unit in INR. |
| `line_total` | `number` | No | Line total in INR (`unit_price * quantity`). |
| `variant_name` | `string` | No | Variant name (e.g. `"500g Glass Jar"`, `"1kg Family Pack"`). |

### 4.2 Dedicated Route cURL Command (Option 2)
```bash
curl -X POST https://crm.prajnaa.in/api/integrations/storefront/orders \
  -H "Content-Type: application/json" \
  -H "x-crm-integration-secret: YOUR_CRM_SECRET" \
  -d '{
    "external_order_id": "PM-2026-98124",
    "customer_name": "Aman Verma",
    "customer_phone": "9816012345",
    "customer_email": "aman.verma@example.com",
    "delivery_address": "House No. 42, Green Glen Layout, Bellandur, Bangalore, Karnataka",
    "pincode": "560103",
    "items": [
      {
        "product_id": "prod_honey",
        "product_name": "Organic Wild Himalayan Forest Honey",
        "quantity": 2,
        "unit_price": 860,
        "line_total": 1720,
        "variant_name": "500g Glass Jar"
      }
    ],
    "subtotal": 1720,
    "discount_amount": 0,
    "delivery_charge": 0,
    "total_amount": 1720,
    "payment_method": "PREPAID_UPI",
    "payment_status": "paid",
    "whatsapp_notification_consent": true
  }'
```

### 4.3 Success Response (HTTP 201 Created)
```json
{
  "success": true,
  "message": "Order successfully received and recorded in Prajnaa CRM.",
  "data": {
    "order_id": "ORD-2026-9812",
    "external_order_id": "PM-2026-98124",
    "customer_name": "Aman Verma",
    "customer_phone": "+91 98160 12345",
    "total_amount": 1720,
    "currency": "INR",
    "payment_method": "PREPAID_UPI",
    "payment_status": "paid",
    "order_status": "Processing",
    "whatsapp_notification_status": "delivered",
    "created_at": "2026-11-21T15:00:00.000Z"
  }
}
```

---

## 5. Authoritative Product Catalogue Reference

When sending items from the storefront, use these authoritative product IDs and default prices:

| Product Name | Authoritative `product_id` | Default Unit Price | Primary Variant |
| :--- | :--- | :--- | :--- |
| **Kashmiri Mamra Almonds** | `prod_almond` | ₹1,450 | 500g Pack |
| **Organic Wild Himalayan Forest Honey** | `prod_honey` | ₹860 | 500g Glass Jar |
| **A2 Vedic Badri Cow Bilona Ghee** | `prod_ghee` | ₹1,850 | 500ml Glass Jar |
| **Himalayan Organic Walnuts (Akhrot)** | `prod_walnut` | ₹780 | 500g Vacuum Pack |
| **Himalayan Shilajit Resin** | `prod_shilajit` | ₹1,299 | 20g Glass Jar |
| **Kashmiri Mongra Saffron (Kesar)** | `prod_saffron` | ₹750 | 1g Glass Vial |
| **Pahadi Bansi & Khapli Wheat Atta** | `prod_atta` | ₹390 | 5kg Eco Bag |
| **Himalayan Pink Rock Salt** | `prod_pink_salt` | ₹160 | 1kg Pouch |
| **Organic Cold-Pressed Mustard Oil** | `prod_mustard_oil`| ₹340 | 1 Litre Bottle |
| **Kashmiri Pure Lavender Essential Oil** | `prod_lavender` | ₹850 | 15ml Dropper Bottle |

---

## 6. Ready-to-Use Storefront Integration Code (Next.js / Node.js)

Here is the exact server-side service to drop into your Prajnaa Market Storefront project:

```typescript
// lib/crm-client.ts (Prajnaa Market Storefront)

interface StorefrontOrderItem {
  productId: string;
  name: string;
  quantity: number;
  price: number;
  variant?: string;
}

interface StorefrontOrderParams {
  orderId: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  deliveryAddress: string;
  pincode: string;
  items: StorefrontOrderItem[];
  subtotal: number;
  deliveryCharge?: number;
  discount?: number;
  totalAmount: number;
  paymentMethod: "COD" | "UPI" | "CARD" | "NETBANKING";
  paymentStatus: "paid" | "pending";
}

export async function syncOrderToPrajnaaCrm(order: StorefrontOrderParams) {
  const crmBaseUrl = process.env.CRM_API_BASE_URL || "https://crm.prajnaa.in";
  const crmSecret = process.env.CRM_INTEGRATION_SECRET || process.env.WHATSAPP_CRM_API_KEY;

  // Uses Option 1 (immediately live) or Option 2:
  const endpoint = `${crmBaseUrl}/api/crm/orders`;

  const payload = {
    external_order_id: order.orderId,
    customer_name: order.customerName,
    customer_phone: order.customerPhone,
    customer_email: order.customerEmail,
    delivery_address: order.deliveryAddress,
    pincode: order.pincode,
    total_amount: order.totalAmount,
    subtotal: order.subtotal,
    delivery_charge: order.deliveryCharge || 0,
    discount_amount: order.discount || 0,
    payment_method: order.paymentMethod,
    payment_status: order.paymentStatus,
    whatsapp_notification_consent: true,
    items: order.items.map((it) => ({
      product_id: it.productId,
      name: it.name,
      quantity: it.quantity,
      unit_price: it.price,
      variant_name: it.variant || "Standard Pack",
    })),
  };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-crm-api-key": crmSecret || "",
        "x-crm-integration-secret": crmSecret || "",
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json();
    if (!res.ok) {
      console.error("[CRM Sync Failed]:", data);
      return { success: false, error: data };
    }

    console.log("[CRM Sync Succeeded]:", data);
    return { success: true, data };
  } catch (err: any) {
    console.error("[CRM Sync Network Error]:", err.message);
    return { success: false, error: err.message };
  }
}
```

---

## 7. Troubleshooting & FAQ

#### Q1: Why did the colleague say the documentation was wrong earlier?
- **Root Cause:** The colleague attempted to call the newly created route `https://crm.prajnaa.in/api/integrations/storefront/orders` on the live production domain before the branch was deployed to production Coolify. That caused a `404 Not Found`.
- **Immediate Resolution:** 
  1. The colleague can immediately call `POST https://crm.prajnaa.in/api/crm/orders` which is **live right now on production**.
  2. Once the git repository is pushed and deployed to Coolify, both `/api/crm/orders` and `/api/integrations/storefront/orders` will work seamlessly.

#### Q2: Can the storefront call the API directly from the browser frontend?
- **No.** The CRM API call must be executed from the storefront's server-side backend (e.g. Next.js API route, Server Action, or checkout completion webhook) to protect the API key / integration secret from browser inspection.
