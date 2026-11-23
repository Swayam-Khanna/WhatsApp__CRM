# Prajnaa Market Storefront ➔ WhatsApp CRM Integration Specification
**Document Version:** 2.0.0 (Production Verified)  
**Target Environments:**
- **Storefront (Client):** `https://market.prajnaa.in`
- **WhatsApp CRM (Server):** `https://crm.prajnaa.in`

---

## 1. Official Verified Production Endpoint

| Property | Value |
| :--- | :--- |
| **Official Endpoint** | `POST https://crm.prajnaa.in/api/integrations/storefront/orders` |
| **HTTP Method** | `POST` |
| **CORS Support** | `OPTIONS` preflight supported (Allowed Origins: `https://market.prajnaa.in`) |
| **Content-Type** | `application/json` |
| **Fallback Endpoint** | `POST https://crm.prajnaa.in/api/crm/orders` *(Note: Only use if primary endpoint is unreachable; never send the same order to both)* |

---

## 2. Shared Authentication Security

Server-to-server requests are authenticated using a shared secret.

### Supported Authentication Headers
You can provide the secret in **any** of the following headers (recommend `x-crm-integration-secret`):
1. `x-crm-integration-secret: <YOUR_SECRET>` *(Recommended)*
2. `x-crm-api-key: <YOUR_SECRET>`
3. `Authorization: Bearer <YOUR_SECRET>`

### Environment Variable Names
| Service | Environment Variable Name | Purpose |
| :--- | :--- | :--- |
| **Prajnaa Storefront** | `CRM_INTEGRATION_SECRET` | Outbound request authorization |
| **Prajnaa WhatsApp CRM** | `CRM_INTEGRATION_SECRET` *(or `ADMIN_API_SECRET`)* | Inbound constant-time verification |

> [!IMPORTANT]
> - Never hardcode the secret into frontend code or client-side JavaScript bundles.
> - Dispatch the request exclusively from the Storefront backend (Next.js Server Actions / API routes).
> - Secret comparison in the CRM uses timing-attack-resistant constant-time SHA-256 verification (`crypto.timingSafeEqual`).

---

## 3. JSON Request Payload

Below is the verified schema matching your exact storefront payload structure:

```json
{
  "external_order_id": "PM-ORD-261418",
  "customer_name": "Rajat Sharma",
  "customer_phone": "9816012345",
  "customer_email": "rajat@example.com",
  "whatsapp_number": "919816012345",
  "delivery_address": "House No. 42, Mall Road, Shimla, Himachal Pradesh",
  "pincode": "171001",
  "city": "Shimla",
  "state": "Himachal Pradesh",
  "delivery_instructions": "Please leave at the front gate.",
  "items": [
    {
      "product_id": "PRJ-TESTIN",
      "product_name": "Testing product",
      "quantity": 1,
      "unit_price": 230,
      "line_total": 230,
      "variant_name": "250g"
    }
  ],
  "subtotal": 230,
  "discount_amount": 0,
  "delivery_charge": 50,
  "tax_amount": 0,
  "total_amount": 280,
  "currency": "INR",
  "payment_method": "cash_on_delivery",
  "payment_status": "pending",
  "is_preorder": true,
  "order_type": "preorder",
  "whatsapp_notification_consent": true
}
```

---

## 4. Field Specification & Validation Rules

### Order & Customer Metadata
| Field | Type | Required? | Validation / Behavior |
| :--- | :--- | :--- | :--- |
| `external_order_id` | String | **Required** | Unique storefront order reference (3–64 chars). Idempotency key. |
| `customer_name` | String | **Required** | Minimum 2 characters. First name used for polite WhatsApp greeting. |
| `customer_phone` | String | **Required** | 10-digit Indian mobile number (e.g. `9816012345` or `+919816012345`). |
| `customer_email` | String | Optional | Customer contact email for CRM records. |
| `whatsapp_number` | String | Optional | Specific WhatsApp phone number. If provided, used for WhatsApp notification. Defaults to `customer_phone`. |
| `delivery_address` | String \| Object | **Required** | Full shipping address or structured object (`line1`, `city`, `state`, etc.). |
| `pincode` | String | **Required** | 6-digit Indian postal code (e.g. `171001`). |
| `city` | String | Optional | City/Town name. |
| `state` | String | Optional | State name. |
| `delivery_instructions`| String | Optional | Customer notes or gate delivery instructions. |

### Order Items Array (`items`)
| Field | Type | Required? | Validation / Behavior |
| :--- | :--- | :--- | :--- |
| `product_id` | String | **Required** | Storefront SKU or CRM product ID (e.g. `PRJ-TESTIN` or `prod_honey`). |
| `product_name` | String | **Required** | Descriptive name of the farm produce. |
| `quantity` | Integer | **Required** | Positive integer $\ge 1$ and $\le 1000$. |
| `unit_price` | Number | **Required** | Price per unit in INR ($\ge 0$). |
| `line_total` | Number | **Required** | Must equal `quantity × unit_price`. |
| `variant_name` | String | Optional | Packaging variant (e.g. `250g`, `500g Jar`, `1kg Pack`). |

### Financial & Workflow Fields
| Field | Type | Required? | Validation / Behavior |
| :--- | :--- | :--- | :--- |
| `subtotal` | Number | **Required** | Sum of all `line_total` amounts. |
| `discount_amount` | Number | Optional | Discount deducted (defaults to `0`). |
| `delivery_charge` | Number | Optional | Shipping/delivery fee added (defaults to `0`). |
| `tax_amount` | Number | Optional | Tax amount (defaults to `0`). |
| `total_amount` | Number | **Required** | Must equal `subtotal - discount_amount + delivery_charge + tax_amount`. |
| `currency` | String | Optional | Currency code (defaults to `INR`). |
| `payment_method` | String | Optional | `cash_on_delivery`, `prepaid`, `online`, `upi` (defaults to COD). |
| `payment_status` | String | Optional | `pending`, `paid`. **COD orders are strictly recorded as `pending`**. |
| `is_preorder` | Boolean | Optional | `true` flags order as preorder in CRM and internal notifications. |
| `order_type` | String | Optional | `"preorder"` or `"standard"`. |
| `whatsapp_notification_consent` | Boolean | Optional | If `false`, customer WhatsApp notification is skipped. |

---

## 5. API Responses

### Success Response (`201 Created`)
Returned when the order is successfully validated, persisted to database, CRM notification created, and WhatsApp confirmation dispatched:

```json
{
  "success": true,
  "message": "Order successfully received by Prajnaa CRM",
  "data": {
    "crm_order_id": "ORD-2026-4819",
    "external_order_id": "PM-ORD-261418",
    "customer_id": "cust_9816012345",
    "customer_name": "Rajat Sharma",
    "customer_phone": "+91 98160 12345",
    "whatsapp_number": "+91 98160 12345",
    "total_amount": 280,
    "currency": "INR",
    "order_status": "Processing",
    "payment_status": "pending",
    "payment_method": "CASH_ON_DELIVERY",
    "is_preorder": true,
    "order_type": "preorder",
    "items_count": 1,
    "notification_created": true,
    "notification_id": "notif_ORD-2026-4819_1795328400000",
    "whatsapp_notification_status": "sent",
    "lead_id": "lead_retail_84920",
    "lead_reference": "LEAD-B2C-1042",
    "is_existing_contact": false,
    "created_at": "2026-11-23T10:00:00.000Z"
  }
}
```

### Idempotency & Duplicate Order Handling (`409 Conflict`)
If the storefront retries an already ingested order, the CRM prevents duplicate records and suppresses duplicate WhatsApp messages:

```json
{
  "success": false,
  "error": "DUPLICATE_ORDER",
  "message": "Order with external_order_id 'PM-ORD-261418' has already been processed by CRM.",
  "existing_crm_order_id": "ORD-2026-4819",
  "external_order_id": "PM-ORD-261418",
  "status": "Processing",
  "created_at": "2026-11-23T10:00:00.000Z"
}
```

### Authentication Error (`401 Unauthorized`)
```json
{
  "success": false,
  "error": "UNAUTHORIZED",
  "message": "Invalid or missing integration secret. Provide the secret in header 'x-crm-integration-secret', 'x-admin-key', or 'Authorization: Bearer <secret>'."
}
```

### Validation Error (`400 Bad Request` or `422 Unprocessable Entity`)
```json
{
  "success": false,
  "error": "TOTAL_AMOUNT_MISMATCH",
  "message": "Provided total_amount (₹300) does not match expected calculation: subtotal (₹230) - discount (₹0) + delivery (₹50) + tax (₹0) = ₹280."
}
```

---

## 6. What Happens in the CRM Upon Receipt

1. **Database Persistence:**
   Order is written to the primary CRM database (`crm_orders`) with items, variants, totals, and preorder flags.
2. **Customer Matching & Ingestion:**
   Customer is matched by phone/whatsapp or newly created, linking purchase history.
3. **Retail Pipeline Lead Generation:**
   A B2C retail opportunity is created in the CRM Leads Pipeline for tracking.
4. **Internal CRM Notification:**
   An internal alert is generated:
   - **Title:** `New Storefront Preorder Received` (or `New Storefront Order Received`)
   - **Customer:** `Rajat Sharma`
   - **Order ID:** `PM-ORD-261418`
   - **Amount:** `₹280`
   - **Order Type:** `Preorder`
   - **Source:** `Prajnaa Market Storefront`
5. **Itemized WhatsApp Confirmation:**
   Dispatched to customer's WhatsApp:
   ```text
   Namaste Rajat ji! 🙏

   Thank you for ordering from Prajnaa Market.

   Your order has been received successfully.

   Order ID: PM-ORD-261418

   Your Order Details:

   1. Testing product - 250g
      Quantity: 1
      Price: ₹230

   Delivery Charge: ₹50
   Total Amount: ₹280

   Payment Method: Cash on Delivery
   Payment Status: Pending

   Thank you for shopping with Prajnaa Market! ❤️

   Our team will process your order and share further updates.
   ```

---

## 7. Ready-to-Use Storefront Integration Code (TypeScript)

Copy this helper function into the storefront backend (e.g. `lib/crm-sync.ts`):

```typescript
/**
 * Dispatches a completed Storefront order to Prajnaa WhatsApp CRM.
 * Must run on server-side only (Server Action or API Route).
 */
export async function syncOrderToPrajnaaCrm(orderPayload: {
  external_order_id: string;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  whatsapp_number?: string;
  delivery_address: string;
  pincode: string;
  city?: string;
  state?: string;
  delivery_instructions?: string;
  items: Array<{
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    variant_name?: string;
  }>;
  subtotal: number;
  discount_amount?: number;
  delivery_charge?: number;
  tax_amount?: number;
  total_amount: number;
  currency?: string;
  payment_method?: string;
  payment_status?: string;
  is_preorder?: boolean;
  order_type?: string;
  whatsapp_notification_consent?: boolean;
}): Promise<{ success: boolean; data?: any; error?: string }> {
  const secret = process.env.CRM_INTEGRATION_SECRET;
  if (!secret) {
    console.error("[Storefront CRM Sync] Missing CRM_INTEGRATION_SECRET in env.");
    return { success: false, error: "Configuration missing" };
  }

  const endpoint = "https://crm.prajnaa.in/api/integrations/storefront/orders";

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-crm-integration-secret": secret,
      },
      body: JSON.stringify(orderPayload),
      cache: "no-store",
    });

    const result = await response.json().catch(() => null);

    if (response.status === 201) {
      console.log(`[Storefront CRM Sync] Order ${orderPayload.external_order_id} synced successfully. CRM ID: ${result?.data?.crm_order_id}`);
      return { success: true, data: result?.data };
    }

    if (response.status === 409) {
      console.warn(`[Storefront CRM Sync] Order ${orderPayload.external_order_id} was already synced (Idempotent).`);
      return { success: true, data: result };
    }

    console.error(`[Storefront CRM Sync] Failed (${response.status}):`, result);
    return { success: false, error: result?.message || result?.error || "CRM sync failed" };
  } catch (err: any) {
    console.error("[Storefront CRM Sync] Network exception:", err?.message || err);
    return { success: false, error: err?.message || "Network exception" };
  }
}
```

---

## 8. Storefront Developer Checklist for Swayam

- [ ] Add `CRM_INTEGRATION_SECRET` to Storefront backend environment variables (`.env.production`).
- [ ] Call `POST https://crm.prajnaa.in/api/integrations/storefront/orders` on checkout completion.
- [ ] Send `x-crm-integration-secret: process.env.CRM_INTEGRATION_SECRET` header.
- [ ] Ensure `line_total = quantity * unit_price` for each line item.
- [ ] Ensure `total_amount = subtotal - discount_amount + delivery_charge + tax_amount`.
- [ ] Pass `is_preorder: true` and `order_type: "preorder"` for preorder items.
- [ ] Handle `201 Created` as complete success and `409 Conflict` as idempotent success.
