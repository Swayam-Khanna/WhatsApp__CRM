"use client";

import React, { useState, useRef, useEffect, useMemo } from "react";
import { Search, ChevronDown, Check, Package, X, Sparkles } from "lucide-react";

export interface ProductOption {
  id: string;
  name: string;
  price: number;
  weight?: string;
  category?: string;
  image?: string;
  stock?: string;
}

export interface SearchableProductSelectProps {
  products: ProductOption[];
  selectedProductId?: string;
  selectedId?: string;
  onSelectProduct?: (product: ProductOption) => void;
  onSelect?: (product: ProductOption) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}

const PRODUCT_SYNONYMS: Record<string, string[]> = {
  "organic-almonds": ["alm", "almond", "almonds", "badam", "badaam", "mamra", "dryfruits"],
  "california-almonds": ["alm", "almond", "almonds", "badam", "california", "dryfruits"],
  "walnuts": ["walnut", "walnuts", "akhrot", "akhrot giri", "giri", "dryfruits"],
  "himalayan-dried-apricots": ["apricot", "apricots", "khubani", "khumani", "chuli", "dryfruits"],
  "turmeric-powder": ["turmeric", "haldi", "lakadong", "spices"],
  "mango-pickle": ["mango", "pickle", "aachar", "achar", "aam"],
  "lemon-pickle": ["lemon", "pickle", "aachar", "achar", "nimbu"],
  "pink-himalayan-salt": ["pink salt", "namak", "salt", "sendha namak", "lahori namak"],
  "black-salt": ["black salt", "kala namak", "namak", "salt"],
  "garam-masala": ["garam masala", "masala", "spices"],
  "chai-masala": ["chai masala", "tea masala", "chai", "tea", "spiced tea"],
  "mixed-seeds": ["seeds", "seed mix", "five seed", "sunflower", "pumpkin"],
  "chia-seeds": ["chia", "chia seeds", "seeds", "black chia"],
  "chilli-powder": ["chilli", "mirch", "lal mirch", "guntur", "red chilli"],
};

export const SearchableProductSelect: React.FC<SearchableProductSelectProps> = ({
  products,
  selectedProductId,
  selectedId,
  onSelectProduct,
  onSelect,
  placeholder = "Search and select Himalayan product...",
  className = "",
  disabled = false,
}) => {
  const effectiveSelectedId = selectedProductId || selectedId || "";
  const effectiveOnSelect = onSelectProduct || onSelect || (() => {});
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === effectiveSelectedId),
    [products, effectiveSelectedId]
  );

  // Filter products by query, category, ID, and synonyms (prioritizing prefix matches like "alm" -> "Almonds")
  const filteredProducts = useMemo(() => {
    if (!searchQuery.trim()) return products;
    const q = searchQuery.toLowerCase().trim();

    const scored = products.map((p) => {
      let score = 0;
      const nameL = p.name.toLowerCase();
      const idL = p.id.toLowerCase();
      const catL = (p.category || "").toLowerCase();
      const synonyms = PRODUCT_SYNONYMS[p.id] || [];

      // Exact word start match (e.g. "alm" in "Mamra Almonds")
      const words = nameL.split(/\s+/);
      const startsWord = words.some((w) => w.startsWith(q));

      if (nameL.startsWith(q)) {
        score = 100;
      } else if (startsWord) {
        score = 80;
      } else if (synonyms.some((s) => s.startsWith(q))) {
        score = 70;
      } else if (nameL.includes(q)) {
        score = 50;
      } else if (synonyms.some((s) => s.includes(q))) {
        score = 40;
      } else if (idL.includes(q) || catL.includes(q)) {
        score = 30;
      }

      return { product: p, score };
    });

    return scored
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.product);
  }, [products, searchQuery]);

  // Compute ghost autocomplete continuation (e.g. writing "alm" -> "onds" appears seamlessly)
  const ghostSuffix = useMemo(() => {
    if (!searchQuery.trim() || filteredProducts.length === 0) return "";
    const q = searchQuery.toLowerCase().trim();
    const topProd = filteredProducts[0];
    const words = topProd.name.split(/\s+/);
    const matchedWord = words.find((w) => w.toLowerCase().startsWith(q));

    if (matchedWord) {
      return matchedWord.slice(q.length);
    }
    if (topProd.name.toLowerCase().startsWith(q)) {
      return topProd.name.slice(q.length);
    }
    return "";
  }, [searchQuery, filteredProducts]);

  // Reset highlight on query change
  useEffect(() => {
    setHighlightedIndex(0);
  }, [searchQuery]);

  // Click outside listener
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Autofocus input when opened
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 50);
    } else {
      setSearchQuery("");
    }
  }, [isOpen]);

  const handleSelect = (product: ProductOption) => {
    effectiveOnSelect(product);
    setIsOpen(false);
    setSearchQuery("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (filteredProducts.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev + 1) % filteredProducts.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev - 1 + filteredProducts.length) % filteredProducts.length);
    } else if (e.key === "ArrowRight" && searchInputRef.current?.selectionStart === searchQuery.length && ghostSuffix) {
      e.preventDefault();
      setSearchQuery(searchQuery + ghostSuffix);
    } else if (e.key === "Enter" || e.key === "Tab") {
      // Auto-select on Enter or Tab!
      e.preventDefault();
      const targetProd = filteredProducts[highlightedIndex] || filteredProducts[0];
      if (targetProd) {
        handleSelect(targetProd);
      }
    } else if (e.key === "Escape") {
      setIsOpen(false);
    }
  };

  return (
    <div ref={containerRef} className={`relative ${isOpen ? "z-[80]" : "z-10"} ${className}`}>
      {/* Selected Product Display / Trigger Button */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && setIsOpen(!isOpen)}
        className={`w-full p-2.5 rounded-xl border transition text-left flex items-center justify-between gap-2 text-xs bg-white dark:bg-slate-800 ${
          isOpen
            ? "border-emerald-600 ring-2 ring-emerald-500/20 dark:border-emerald-500 shadow-sm"
            : "border-neutral-200 dark:border-slate-700 hover:border-neutral-300"
        } ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Package className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
          {selectedProduct ? (
            <div
              className="flex items-center gap-2 flex-1 min-w-0"
              title={`${selectedProduct.name}${selectedProduct.weight ? ` (${selectedProduct.weight})` : ""} - ₹${selectedProduct.price}`}
            >
              <span className="font-semibold text-neutral-900 dark:text-white text-xs leading-snug break-words flex-1 text-left">
                {selectedProduct.name}
              </span>
              {selectedProduct.weight && (
                <span className="text-[10px] text-neutral-600 dark:text-slate-300 shrink-0 font-medium bg-neutral-100 dark:bg-slate-700/60 px-1.5 py-0.5 rounded">
                  {selectedProduct.weight}
                </span>
              )}
              <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 shrink-0 ml-auto">
                ₹{selectedProduct.price.toLocaleString("en-IN")}
              </span>
            </div>
          ) : (
            <span className="text-neutral-400 truncate">{placeholder}</span>
          )}
        </div>
        <ChevronDown
          className={`h-4 w-4 text-neutral-400 shrink-0 transition-transform ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>

      {/* Dropdown Menu with Live Auto-Search & Typeahead */}
      {isOpen && (
        <div className="absolute z-[85] left-0 min-w-full sm:min-w-[420px] max-w-[calc(100vw-32px)] mt-1.5 bg-white dark:bg-slate-900 border border-neutral-200 dark:border-slate-800 rounded-2xl shadow-2xl ring-1 ring-black/5 dark:ring-white/10 overflow-hidden animate-in fade-in zoom-in-95 duration-100 flex flex-col max-h-[340px]">
          {/* Search Box Header with Autocomplete Ghost Text */}
          <div className="p-2.5 border-b border-neutral-100 dark:border-slate-800 bg-neutral-50/90 dark:bg-slate-800/90 shrink-0 relative">
            <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-4 top-1/2 -translate-y-1/2" />
            
            <div className="relative w-full flex items-center">
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Type 'alm' for Almonds, 'honey', 'badam'..."
                className="w-full pl-8 pr-7 py-2 rounded-xl border border-neutral-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600 font-medium z-10"
              />

              {/* Ghost autocomplete suffix: renders cleanly right after the typed query */}
              {ghostSuffix && (
                <div className="absolute left-8 inset-y-0 pointer-events-none text-xs flex items-center z-0 overflow-hidden whitespace-pre font-medium">
                  <span className="opacity-0">{searchQuery}</span>
                  <span className="text-neutral-400 dark:text-slate-500 font-medium">{ghostSuffix}</span>
                  <span className="ml-2 text-[9px] text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 px-1 py-0.5 rounded border border-emerald-200/60 dark:border-emerald-800/40 font-semibold">
                    Tab ⇥ or ➔
                  </span>
                </div>
              )}
            </div>

            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-4 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-neutral-600 cursor-pointer z-20"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Autocomplete Hint Banner */}
          {searchQuery && filteredProducts.length > 0 && (
            <div className="px-3 py-1 bg-emerald-50/70 dark:bg-emerald-950/30 border-b border-emerald-100 dark:border-emerald-900/40 text-[10px] text-emerald-800 dark:text-emerald-300 flex items-center justify-between">
              <span>Press <kbd className="px-1 py-0.5 rounded bg-white dark:bg-slate-800 border border-emerald-200 font-mono font-bold">Tab</kbd> or <kbd className="px-1 py-0.5 rounded bg-white dark:bg-slate-800 border border-emerald-200 font-mono font-bold">Enter</kbd> to select top match</span>
              <span className="font-bold">{filteredProducts.length} results</span>
            </div>
          )}

          {/* Product List Options */}
          <div className="overflow-y-auto divide-y divide-neutral-100 dark:divide-slate-800/60 p-1 flex-1">
            {filteredProducts.length === 0 ? (
              <div className="p-4 text-center text-xs text-neutral-400">
                No produce found matching &quot;{searchQuery}&quot;
              </div>
            ) : (
              filteredProducts.map((p, idx) => {
                const isSelected = p.id === effectiveSelectedId;
                const isHighlighted = idx === highlightedIndex;

                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelect(p)}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    className={`w-full p-2.5 rounded-xl text-left text-xs transition flex items-center justify-between gap-3 cursor-pointer ${
                      isSelected
                        ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-950 dark:text-emerald-100 font-bold border border-emerald-200/60 dark:border-emerald-800/60"
                        : isHighlighted
                        ? "bg-neutral-100/80 dark:bg-slate-800 text-neutral-900 dark:text-white"
                        : "hover:bg-neutral-50 dark:hover:bg-slate-800/60 text-neutral-700 dark:text-slate-200"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-neutral-900 dark:text-white break-words text-xs">
                          {p.name}
                        </span>
                        {p.weight && (
                          <span className="text-[10px] text-neutral-500 font-medium shrink-0 bg-neutral-100 dark:bg-slate-800 px-1.5 py-0.5 rounded">
                            {p.weight}
                          </span>
                        )}
                        {idx === 0 && searchQuery && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 flex items-center gap-0.5">
                            Best Match
                          </span>
                        )}
                      </div>
                      {p.category && (
                        <span className="text-[10px] text-neutral-400 block font-normal capitalize mt-0.5">
                          {p.category.replace("-", " ")}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                        ₹{p.price.toLocaleString("en-IN")}
                      </span>
                      {isSelected ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : isHighlighted ? (
                        <span className="text-[10px] text-neutral-400 font-mono">↵</span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default SearchableProductSelect;
