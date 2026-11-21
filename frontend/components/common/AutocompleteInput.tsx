"use client";

import React, { useRef, useMemo } from "react";
import { Search, X } from "lucide-react";
import { DEFAULT_CRM_SEARCH_SUGGESTIONS } from "../../lib/constants/search-suggestions";

export { DEFAULT_CRM_SEARCH_SUGGESTIONS };

export interface AutocompleteInputProps {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onSelectSuggestion?: (completedValue: string) => void;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
  suggestions?: string[];
  autoFocus?: boolean;
  clearable?: boolean;
  showIcon?: boolean;
  icon?: React.ReactNode;
  id?: string;
  name?: string;
}

/**
 * Modern search input with seamless inline typeahead ghost autocompletion.
 * Example: User types "alm" -> "onds" appears directly in the box.
 * Pressing Tab, ArrowRight, or Enter automatically completes "Almonds".
 */
export const AutocompleteInput: React.FC<AutocompleteInputProps> = ({
  value,
  onChange,
  onKeyDown,
  onSelectSuggestion,
  placeholder = "Search...",
  className = "",
  inputClassName = "",
  suggestions = DEFAULT_CRM_SEARCH_SUGGESTIONS,
  autoFocus = false,
  clearable = true,
  showIcon = true,
  icon,
  id,
  name,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);

  // Determine inline typeahead completion
  const { ghostSuffix, fullMatch } = useMemo(() => {
    if (!value || !value.trim()) {
      return { ghostSuffix: "", fullMatch: "" };
    }
    const q = value.trim().toLowerCase();

    // 1. Check exact word start match (e.g. "alm" in "Almonds" or "Mamra Almonds")
    for (const item of suggestions) {
      const itemL = item.toLowerCase();
      // Prefix match on the whole item
      if (itemL.startsWith(q) && itemL.length > q.length) {
        return {
          ghostSuffix: item.slice(q.length),
          fullMatch: item,
        };
      }

      // Prefix match on individual words (e.g. "alm" matches "Almonds" in "Mamra Almonds")
      const words = item.split(/\s+/);
      for (const word of words) {
        if (word.toLowerCase().startsWith(q) && word.length > q.length) {
          return {
            ghostSuffix: word.slice(q.length),
            fullMatch: item,
          };
        }
      }
    }

    return { ghostSuffix: "", fullMatch: "" };
  }, [value, suggestions]);

  const handleApplyCompletion = () => {
    if (!ghostSuffix) return;
    const completed = value + ghostSuffix;
    onChange(completed);
    if (onSelectSuggestion) {
      onSelectSuggestion(fullMatch || completed);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (ghostSuffix) {
      // Tab or ArrowRight completes the suggestion
      if (e.key === "Tab" || (e.key === "ArrowRight" && inputRef.current?.selectionStart === value.length)) {
        e.preventDefault();
        handleApplyCompletion();
        return;
      }
      // Enter with ghost text completes if not already matching
      if (e.key === "Enter" && value.length < (value + ghostSuffix).length) {
        handleApplyCompletion();
        // Allow outer onKeyDown to still handle submission if needed
      }
    }

    if (onKeyDown) {
      onKeyDown(e);
    }
  };

  return (
    <div className={`relative flex items-center ${className}`}>
      {showIcon && (
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none z-10 flex items-center">
          {icon || <Search className="h-3.5 w-3.5" />}
        </span>
      )}

      {/* The visible text input */}
      <input
        ref={inputRef}
        id={id}
        name={name}
        type="text"
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleInputKeyDown}
        placeholder={placeholder}
        className={`w-full text-xs transition relative z-10 focus:outline-none ${
          showIcon ? "pl-9" : "pl-3"
        } ${clearable && value ? "pr-8" : "pr-3"} ${inputClassName}`}
      />

      {/* Ghost Autocomplete Overlay: rendered exactly behind the input cursor */}
      {ghostSuffix && (
        <div
          className={`absolute inset-0 pointer-events-none flex items-center select-none z-0 overflow-hidden text-xs whitespace-pre ${
            showIcon ? "pl-9" : "pl-3"
          } ${clearable && value ? "pr-8" : "pr-3"}`}
        >
          {/* Transparent spacer matching the exact text the user has typed */}
          <span className="opacity-0 font-inherit">{value}</span>
          {/* Visible ghost autocomplete continuation */}
          <span className="text-neutral-400/80 dark:text-neutral-500 font-medium">
            {ghostSuffix}
          </span>
          <span className="ml-2 text-[9px] font-semibold text-emerald-700/80 dark:text-emerald-400/80 bg-emerald-50 dark:bg-emerald-950/40 px-1.5 py-0.5 rounded border border-emerald-200/60 dark:border-emerald-800/40">
            Tab ⇥
          </span>
        </div>
      )}

      {/* Clear Button */}
      {clearable && value && (
        <button
          type="button"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300 p-0.5 rounded-full hover:bg-neutral-100 dark:hover:bg-slate-700 transition cursor-pointer z-20"
          title="Clear search"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
};

export default AutocompleteInput;
