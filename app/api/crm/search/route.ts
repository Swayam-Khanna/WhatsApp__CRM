import { NextRequest, NextResponse } from "next/server";
import {
  searchProductsIntelligent,
  searchOrdersIntelligent,
  searchCustomersIntelligent,
  computeAutocompleteGhostSuffix,
} from "../../../../backend/lib/intelligent-search.ts";
import { getAuthoritativeCrmProducts } from "../../../../backend/lib/product-registry.ts";
import { getAppBaseUrl } from "../../../../backend/lib/smart-assistant.server.ts";
import { getStoredOrders, getStoredMessages } from "../../../../backend/lib/crm-store.server.ts";
import { db as pgDb, isPostgresAvailable } from "../../../../backend/db.ts";
import { crmOrders } from "../../../../backend/schema/crm.ts";
import { desc } from "drizzle-orm";
import { getDatabase } from "../../../../lib/mongodb.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/search
 * Intelligent Multi-Tier Global Search across Products, Orders, Customers & Autocomplete Suggestions
 * Query Params:
 *  - q: search term (e.g. 'alm', 'ho', 'hal', 'tur', 'bad', 'nam', 'sar', 'oil', 'cha', 'lak')
 *  - type: 'all' | 'products' | 'orders' | 'customers' (default: 'all')
 *  - limit: number of results per category (default: 8)
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get("q") || searchParams.get("query") || "").trim();
    const type = (searchParams.get("type") || "all").toLowerCase();
    const limit = Math.min(25, Math.max(1, parseInt(searchParams.get("limit") || "8", 10)));

    if (!q) {
      return NextResponse.json({
        success: true,
        query: "",
        autocompleteGhost: "",
        results: { products: [], orders: [], customers: [] },
        totalMatches: 0,
      });
    }

    const host = req.headers.get("host") || undefined;
    const baseUrl = getAppBaseUrl(host);

    const searchProducts = type === "all" || type === "products";
    const searchOrders = type === "all" || type === "orders";
    const searchCustomers = type === "all" || type === "customers";

    let productMatches: any[] = [];
    let orderMatches: any[] = [];
    let customerMatches: any[] = [];

    // 1. Intelligent Product Search
    if (searchProducts) {
      try {
        const rawProducts = await getAuthoritativeCrmProducts(baseUrl);
        productMatches = searchProductsIntelligent(rawProducts, q, limit);
      } catch (err: any) {
        console.warn("[CRM Search API] Products search note:", err?.message || err);
      }
    }

    // 2. Intelligent Order Search
    if (searchOrders || searchCustomers) {
      const orderMap = new Map<string, any>();
      const storedOrders = getStoredOrders();
      storedOrders.forEach((o) => {
        const key = (o.orderNumber || o.id || "").toString().trim();
        if (key) orderMap.set(key, o);
      });

      if (isPostgresAvailable()) {
        try {
          const pgList = await pgDb
            .select()
            .from(crmOrders)
            .orderBy(desc(crmOrders.createdAt))
            .limit(100);
          pgList.forEach((o) => {
            const key = (o.orderNumber || o.id || "").toString().trim();
            if (key) orderMap.set(key, { ...orderMap.get(key), ...o });
          });
        } catch {}
      }

      try {
        const mongoDb = await getDatabase();
        if (mongoDb) {
          const dbOrders = await mongoDb
            .collection("crm_orders")
            .find({})
            .sort({ createdAt: -1 })
            .limit(100)
            .toArray();
          dbOrders.forEach((o: any) => {
            const key = (o.orderNumber || o.id || "").toString().trim();
            if (key) orderMap.set(key, { ...orderMap.get(key), ...o });
          });
        }
      } catch {}

      const allOrders = Array.from(orderMap.values());

      if (searchOrders) {
        orderMatches = searchOrdersIntelligent(allOrders, q, limit);
      }

      // 3. Intelligent Customer Search (Synthesizes contacts from Orders & Inbound Messages)
      if (searchCustomers) {
        const customerMap = new Map<string, any>();
        allOrders.forEach((o) => {
          const phone = (o.customerPhone || "").replace(/\D/g, "").slice(-10);
          if (phone && !customerMap.has(phone)) {
            customerMap.set(phone, {
              id: `cust_${phone}`,
              name: o.customerName || "Customer",
              phone: o.customerPhone,
              email: o.customerEmail || "",
              location: o.deliveryAddress || o.shippingAddressSnapshot?.city || "",
              pincode: o.pincode || o.shippingAddressSnapshot?.pincode || "",
              totalSpent: o.totalPaise ? o.totalPaise / 100 : 0,
            });
          }
        });

        // Add from message interactions
        const storedMsgs = getStoredMessages();
        storedMsgs.forEach((m) => {
          const fromClean = (m.from || "").replace(/\D/g, "").slice(-10);
          const toClean = (m.to || "").replace(/\D/g, "").slice(-10);
          const p = m.direction === "inbound" || m.sender === "customer" ? fromClean : toClean;
          if (p && p.length === 10 && !customerMap.has(p)) {
            customerMap.set(p, {
              id: m.customerId || `cust_wa_${p}`,
              name: m.customerName || "Customer",
              phone: `+91 ${p.slice(0, 5)} ${p.slice(5)}`,
              email: "",
              location: "WhatsApp Direct",
            });
          }
        });

        customerMatches = searchCustomersIntelligent(Array.from(customerMap.values()), q, limit);
      }
    }

    // Determine Top Autocomplete Ghost Suffix
    let autocompleteGhost = "";
    const topProduct = productMatches[0];
    if (topProduct && topProduct.item?.name) {
      autocompleteGhost = computeAutocompleteGhostSuffix(topProduct.item.name, q);
    }

    const totalMatches = productMatches.length + orderMatches.length + customerMatches.length;

    return NextResponse.json({
      success: true,
      query: q,
      autocompleteGhost,
      results: {
        products: productMatches.map((m) => ({
          ...m.item,
          matchScore: m.score,
          matchedField: m.matchedField,
          matchedAlias: m.matchedAlias,
        })),
        orders: orderMatches.map((m) => ({
          ...m.item,
          matchScore: m.score,
          matchedField: m.matchedField,
        })),
        customers: customerMatches.map((m) => ({
          ...m.item,
          matchScore: m.score,
          matchedField: m.matchedField,
        })),
      },
      totalMatches,
    });
  } catch (err: any) {
    console.error("[CRM Search API] Execution error:", err?.message || err);
    return NextResponse.json(
      { success: false, error: err?.message || "Search execution failed" },
      { status: 500 }
    );
  }
}
