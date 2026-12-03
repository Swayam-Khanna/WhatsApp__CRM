"use client";

import React, { useState, useMemo, useEffect } from "react";
import { X, Plus, Minus, Trash2, Search, ShoppingBag, Send, CheckCircle2, Loader2, ArrowLeft, Edit3 } from "lucide-react";
import { toast } from "sonner";

export interface AddProductItemDraft {
  productId: string;
  name: string;
  variantName?: string;
  sku?: string;
  price: number;
  qty: number;
}

interface AddProductsToOrderModalProps {
  isOpen: boolean;
  onClose: () => void;
  order: any | null;
  products: any[];
  onOrderUpdated: (updatedOrder: any, messageRecord?: any, whatsappResult?: any) => void;
}

export default function AddProductsToOrderModal({
  isOpen,
  onClose,
  order,
  products,
  onOrderUpdated,
}: AddProductsToOrderModalProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedItems, setSelectedItems] = useState<AddProductItemDraft[]>([]);
  const [isSubmitting, setIsSubmitting] = useState<false | "silent" | "whatsapp">(false);
  const [step, setStep] = useState<"products" | "template">("products");
  const [editableTemplate, setEditableTemplate] = useState("");

  useEffect(() => {
    if (isOpen) {
      setSearchQuery("");
      setSelectedItems([]);
      setIsSubmitting(false);
      setStep("products");
      setEditableTemplate("");
    }
  }, [isOpen, order?.orderNumber]);

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return products.slice(0, 30);
    return products
      .filter((p) => {
        const name = String(p.name || "").toLowerCase();
        const cat = String(p.category || "").toLowerCase();
        const sku = String(p.sku || "").toLowerCase();
        return name.includes(q) || cat.includes(q) || sku.includes(q);
      })
      .slice(0, 30);
  }, [products, searchQuery]);

  if (!isOpen || !order) return null;

  const existingItems = Array.isArray(order.items) ? order.items : [];
  const existingQtyCount = existingItems.reduce(
    (sum: number, it: any) => sum + Math.max(1, Number(it.qty ?? it.quantity ?? 1)),
    0
  );
  const existingSubtotal = existingItems.reduce(
    (sum: number, it: any) => sum + Number(it.total ?? (Number(it.price || 0) * Math.max(1, Number(it.qty ?? it.quantity ?? 1)))),
    0
  ) || Number(order.subtotal || order.amount || 0);
  const existingShipping = Number(order.shipping ?? 0);
  const existingDiscount = Number(order.discount ?? 0);

  const addedQtyCount = selectedItems.reduce((sum, it) => sum + it.qty, 0);
  const addedSubtotal = selectedItems.reduce((sum, it) => sum + it.price * it.qty, 0);

  const newTotalProducts = existingQtyCount + addedQtyCount;
  const newSubtotal = existingSubtotal + addedSubtotal;
  const newGrandTotal = Math.max(0, newSubtotal - existingDiscount + existingShipping);

  const handleAddProduct = (prod: any, variant?: any) => {
    const prodId = String(prod.id || prod.sku || prod.name);
    const vName = variant?.label || variant?.name || variant?.weight || prod.weight || "";
    const price = Number(variant?.price ?? prod.price ?? 0);
    const sku = String(variant?.sku || prod.sku || "");
    const name = String(prod.name || "Product");

    setSelectedItems((prev) => {
      const idx = prev.findIndex(
        (it) => it.productId === prodId && String(it.variantName || "") === String(vName || "")
      );
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], qty: next[idx].qty + 1 };
        return next;
      }
      return [
        ...prev,
        {
          productId: prodId,
          name,
          variantName: vName || undefined,
          sku,
          price,
          qty: 1,
        },
      ];
    });
  };

  const handleUpdateQty = (idx: number, delta: number) => {
    setSelectedItems((prev) => {
      const next = [...prev];
      const target = next[idx];
      if (!target) return prev;
      const newQty = target.qty + delta;
      if (newQty <= 0) {
        next.splice(idx, 1);
      } else {
        next[idx] = { ...target, qty: newQty };
      }
      return next;
    });
  };

  const buildDefaultTemplate = () => {
    const cleanOrderId = String(order.orderNumber || order.id || "").replace(/^#/, "");
    const custName = order.customerName || "Customer";
    const addedLines = selectedItems
      .map(
        (it, idx) =>
          `${idx + 1}. ${it.name}${it.variantName ? ` (${it.variantName})` : ""} × ${it.qty} = ₹${(it.price * it.qty).toLocaleString("en-IN")}`
      )
      .join("\n");

    const mergedPreview: Array<{ name: string; variantName?: string; qty: number; total: number }> = existingItems.map((it: any) => ({
      name: it.productName || it.name || "Product",
      variantName: it.variantName || it.weight || undefined,
      qty: Math.max(1, Number(it.qty ?? it.quantity ?? 1)),
      total: Number(it.total ?? (Number(it.price || 0) * Math.max(1, Number(it.qty ?? it.quantity ?? 1)))),
    }));
    for (const add of selectedItems) {
      const idx = mergedPreview.findIndex(
        (m) => m.name.toLowerCase() === add.name.toLowerCase() && String(m.variantName || "").toLowerCase() === String(add.variantName || "").toLowerCase()
      );
      if (idx >= 0) {
        mergedPreview[idx] = {
          ...mergedPreview[idx],
          qty: mergedPreview[idx].qty + add.qty,
          total: mergedPreview[idx].total + add.price * add.qty,
        };
      } else {
        mergedPreview.push({ name: add.name, variantName: add.variantName, qty: add.qty, total: add.price * add.qty });
      }
    }

    const allLines = mergedPreview
      .map((it, idx) => `${idx + 1}. ${it.name}${it.variantName ? ` (${it.variantName})` : ""} × ${it.qty} = ₹${it.total.toLocaleString("en-IN")}`)
      .join("\n");
    const deliveryLine = `₹${existingShipping.toLocaleString("en-IN")}`;

    return (
      `🌿 *ORDER UPDATED • PRAJNAA MARKET* 🌿\n\n` +
      `Namaste ${custName} ji! 🙏\n` +
      `Aapke order *#${cleanOrderId}* mein naye products add kar diye gaye hain:\n\n` +
      `➕ *Newly Added:*\n${addedLines}\n\n` +
      `🛒 *Updated Order Items (${newTotalProducts} items):*\n${allLines}\n\n` +
      `──────────────────────────────────────\n` +
      `• Subtotal: ₹${newSubtotal.toLocaleString("en-IN")}\n` +
      `• Delivery Charges: ${deliveryLine}\n` +
      (existingDiscount > 0 ? `• Discount: -₹${existingDiscount.toLocaleString("en-IN")}\n` : "") +
      `• *Updated Grand Total:* ₹${newGrandTotal.toLocaleString("en-IN")}\n` +
      `──────────────────────────────────────\n\n` +
      `Dhanyavaad ji!\n*Team Prajnaa Market* 🌿`
    );
  };

  const handleOpenTemplateStep = () => {
    if (selectedItems.length === 0) {
      toast.error("Please select at least one product to add.");
      return;
    }
    setEditableTemplate(buildDefaultTemplate());
    setStep("template");
  };

  const handleSubmit = async (sendWhatsAppNotification: boolean, customMessage?: string) => {
    if (selectedItems.length === 0) {
      toast.error("Please select at least one product to add.");
      return;
    }

    setIsSubmitting(sendWhatsAppNotification ? "whatsapp" : "silent");
    try {
      const cleanOrderId = String(order.orderNumber || order.id || "").replace(/^#/, "");
      const res = await fetch("/api/crm/orders", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: cleanOrderId,
          addedItems: selectedItems,
          sendWhatsAppNotification,
          customMessage: sendWhatsAppNotification ? customMessage : undefined,
          fallbackOrder: {
            id: cleanOrderId,
            orderNumber: cleanOrderId,
            customerName: order.customerName || "Customer",
            customerPhone: order.customerPhone || "",
            items: existingItems,
            subtotalPaise: Math.round(existingSubtotal * 100),
            shippingPaise: Math.round(existingShipping * 100),
            discountPaise: Math.round(existingDiscount * 100),
            totalPaise: Math.round(Number(order.amount || existingSubtotal) * 100),
            paymentStatus: String(order.paymentStatus || "pending").toLowerCase(),
            status: order.orderStatus || "Processing",
          },
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        toast.error(data?.error || "Failed to update order.");
        setIsSubmitting(false);
        return;
      }

      try {
        onOrderUpdated(data.order, data.messageRecord, data.whatsapp);
      } catch (cbErr) {
        console.warn("[AddProductsModal] UI sync callback note:", cbErr);
      }

      if (sendWhatsAppNotification) {
        if (data.whatsapp?.sent) {
          toast.success(`Order #${cleanOrderId} updated & WhatsApp message sent to ${order.customerName || "customer"}!`);
        } else {
          toast.warning(
            `Order updated (₹${newGrandTotal.toLocaleString("en-IN")}), but WhatsApp send failed: ${data.whatsapp?.error || "Check number"}`
          );
        }
      } else {
        toast.success(`Order #${cleanOrderId} updated silently without sending WhatsApp message!`);
      }
      onClose();
    } catch (err: any) {
      toast.error(err?.message || "Network error updating order.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl border border-neutral-200 dark:border-slate-700 flex flex-col max-h-[90vh] overflow-hidden animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-neutral-200 dark:border-slate-800 flex items-center justify-between bg-neutral-50 dark:bg-slate-800/60">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-neutral-900 dark:text-white flex items-center gap-2">
              <ShoppingBag className="h-4 w-4 text-emerald-600" />
              <span>Add Products to Order #{String(order.orderNumber || order.id).replace(/^#/, "")}</span>
            </h3>
            <p className="text-[11px] text-neutral-500 mt-0.5">
              Customer: <strong className="text-neutral-800 dark:text-slate-200">{order.customerName || "Customer"}</strong>{" "}
              {order.customerPhone ? `(${order.customerPhone})` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-700 hover:bg-neutral-200/60 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {step === "template" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-neutral-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Edit3 className="h-3.5 w-3.5 text-emerald-600" />
                  <span>Edit WhatsApp Message Template Before Sending</span>
                </label>
                <button
                  type="button"
                  onClick={() => setEditableTemplate(buildDefaultTemplate())}
                  className="text-[11px] font-semibold text-emerald-700 hover:underline cursor-pointer"
                >
                  Reset Template
                </button>
              </div>
              <textarea
                rows={13}
                value={editableTemplate}
                onChange={(e) => setEditableTemplate(e.target.value)}
                className="w-full p-3 rounded-xl border border-neutral-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono leading-relaxed text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
              />
              <p className="text-[11px] text-neutral-500">
                Recipient: <strong>{order.customerPhone || "N/A"}</strong> • Updated Total: <strong className="text-emerald-700">₹{newGrandTotal.toLocaleString("en-IN")}</strong>
              </p>
            </div>
          ) : (
          <>
          {/* Product Search */}
          <div className="space-y-2">
            <label className="text-xs font-bold text-neutral-700 dark:text-slate-300">
              Select Products to Add (Multiple Allowed)
            </label>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-neutral-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search honey, almonds, ghee, turmeric, oil..."
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            <div className="max-h-48 overflow-y-auto border border-neutral-200 dark:border-slate-700 rounded-xl divide-y divide-neutral-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
              {filteredProducts.length === 0 ? (
                <div className="p-4 text-center text-xs text-neutral-400">No matching products found.</div>
              ) : (
                filteredProducts.map((prod) => {
                  const variants = Array.isArray(prod.variants) && prod.variants.length > 0 ? prod.variants : null;
                  return (
                    <div key={prod.id || prod.name} className="p-2.5 flex items-center justify-between gap-2 hover:bg-neutral-50 dark:hover:bg-slate-800/50">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-neutral-900 dark:text-white truncate">{prod.name}</div>
                        <div className="text-[11px] text-neutral-500">
                          {prod.weight || "Standard Pack"} • ₹{Number(prod.price || 0).toLocaleString("en-IN")}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                        {variants ? (
                          variants.slice(0, 3).map((v: any, vIdx: number) => (
                            <button
                              key={vIdx}
                              type="button"
                              onClick={() => handleAddProduct(prod, v)}
                              className="px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[10px] font-bold transition cursor-pointer"
                            >
                              + {v.label || v.weight || "Pack"} (₹{v.price})
                            </button>
                          ))
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleAddProduct(prod)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold transition flex items-center gap-1 cursor-pointer"
                          >
                            <Plus className="h-3 w-3" /> Add
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Newly Added Items Cart */}
          {selectedItems.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                Products Being Added ({addedQtyCount} items • +₹{addedSubtotal.toLocaleString("en-IN")})
              </div>
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 dark:bg-emerald-950/20 divide-y divide-emerald-100 dark:divide-emerald-900/40">
                {selectedItems.map((it, idx) => (
                  <div key={`${it.productId}_${it.variantName}_${idx}`} className="p-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-neutral-900 dark:text-white truncate">
                        {it.name} {it.variantName ? <span className="text-neutral-500 font-normal">({it.variantName})</span> : null}
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        ₹{it.price.toLocaleString("en-IN")} × {it.qty} = <strong className="text-emerald-700">₹{(it.price * it.qty).toLocaleString("en-IN")}</strong>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleUpdateQty(idx, -1)}
                        className="h-6 w-6 rounded-lg border border-neutral-300 bg-white hover:bg-neutral-100 flex items-center justify-center cursor-pointer"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="w-6 text-center text-xs font-bold">{it.qty}</span>
                      <button
                        type="button"
                        onClick={() => handleUpdateQty(idx, 1)}
                        className="h-6 w-6 rounded-lg border border-neutral-300 bg-white hover:bg-neutral-100 flex items-center justify-center cursor-pointer"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedItems((prev) => prev.filter((_, i) => i !== idx))}
                        className="h-6 w-6 rounded-lg text-red-500 hover:bg-red-50 flex items-center justify-center ml-1 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Live Bill Breakdown */}
          <div className="rounded-xl border border-neutral-200 dark:border-slate-700 bg-neutral-50 dark:bg-slate-800/50 p-3.5 space-y-1.5 text-xs">
            <div className="flex justify-between text-neutral-600 dark:text-slate-400">
              <span>Previous Order ({existingQtyCount} items):</span>
              <span>₹{existingSubtotal.toLocaleString("en-IN")}</span>
            </div>
            <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-semibold">
              <span>Newly Added ({addedQtyCount} items):</span>
              <span>+₹{addedSubtotal.toLocaleString("en-IN")}</span>
            </div>
            {existingShipping > 0 && (
              <div className="flex justify-between text-neutral-600 dark:text-slate-400">
                <span>Delivery Charges:</span>
                <span>₹{existingShipping.toLocaleString("en-IN")}</span>
              </div>
            )}
            {existingDiscount > 0 && (
              <div className="flex justify-between text-neutral-600 dark:text-slate-400">
                <span>Discount:</span>
                <span>-₹{existingDiscount.toLocaleString("en-IN")}</span>
              </div>
            )}
            <div className="pt-2 border-t border-neutral-200 dark:border-slate-700 flex justify-between items-center text-sm font-extrabold text-neutral-900 dark:text-white">
              <span>Updated Total ({newTotalProducts} products):</span>
              <span className="text-emerald-700 dark:text-emerald-400">₹{newGrandTotal.toLocaleString("en-IN")}</span>
            </div>
          </div>
          </>
          )}
        </div>

        {/* Footer with both options */}
        <div className="px-5 py-3.5 border-t border-neutral-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2">
          {step === "template" ? (
            <>
              <button
                type="button"
                onClick={() => setStep("products")}
                disabled={Boolean(isSubmitting)}
                className="px-3.5 py-2 rounded-xl border border-neutral-200 text-neutral-700 hover:bg-neutral-50 text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back</span>
              </button>
              <button
                type="button"
                disabled={!editableTemplate.trim() || Boolean(isSubmitting)}
                onClick={() => handleSubmit(true, editableTemplate)}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-xs disabled:opacity-50 cursor-pointer"
              >
                {isSubmitting === "whatsapp" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                <span>Confirm Update & Send WhatsApp</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                disabled={Boolean(isSubmitting)}
                className="px-3.5 py-2 rounded-xl border border-neutral-200 text-neutral-600 hover:bg-neutral-50 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>

              <button
                type="button"
                disabled={selectedItems.length === 0 || Boolean(isSubmitting)}
                onClick={() => handleSubmit(false)}
                className="px-4 py-2 rounded-xl border border-neutral-300 bg-neutral-100 hover:bg-neutral-200 text-neutral-900 text-xs font-bold transition flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {isSubmitting === "silent" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />}
                <span>Update Order (No Message)</span>
              </button>

              <button
                type="button"
                disabled={selectedItems.length === 0 || Boolean(isSubmitting)}
                onClick={handleOpenTemplateStep}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-xs disabled:opacity-50 cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Update & Send WhatsApp</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
