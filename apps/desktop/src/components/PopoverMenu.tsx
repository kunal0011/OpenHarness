import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";

export interface PopoverMenuItem {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface PopoverMenuProps {
  value?: string;
  items: readonly PopoverMenuItem[];
  onSelect: (id: string) => void;
  triggerLabel?: React.ReactNode;
  triggerIcon?: React.ReactNode;
  triggerTitle?: string;
  triggerClassName?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  placement?: "bottom-left" | "bottom-right" | "top-left" | "top-right";
  width?: number;
  ariaLabel?: string;
}

export const PopoverMenu = React.memo(function PopoverMenu({
  value,
  items,
  onSelect,
  triggerLabel,
  triggerIcon,
  triggerTitle,
  triggerClassName = "",
  searchable = false,
  searchPlaceholder = "Filter…",
  placement = "bottom-left",
  width = 248,
  ariaLabel,
}: PopoverMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const deferredQuery = useDeferredValue(query);
  const selectedItem = items.find((i) => i.id === value);

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.label.toLowerCase().includes(q) ||
        i.id.toLowerCase().includes(q) ||
        (i.description && i.description.toLowerCase().includes(q)),
    );
  }, [items, deferredQuery]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    setActiveIndex(0);
    const timer = setTimeout(() => {
      if (searchable) {
        inputRef.current?.focus();
      }
    }, 10);

    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, searchable]);

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      const target = filtered[activeIndex];
      if (target && !target.disabled) {
        e.preventDefault();
        onSelect(target.id);
        setOpen(false);
      }
    }
  };

  return (
    <div ref={rootRef} className="popover-anchor">
      <button
        type="button"
        className={`popover-trigger ${open ? "is-open" : ""} ${triggerClassName}`.trim()}
        onClick={() => setOpen((prev) => !prev)}
        title={triggerTitle}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        {triggerIcon && <span className="popover-trigger-icon">{triggerIcon}</span>}
        <span className="popover-trigger-label">
          {triggerLabel ?? selectedItem?.label ?? value ?? "Select"}
        </span>
        <ChevronDown size={11} className="popover-caret" />
      </button>

      {open && (
        <div
          className={`popover-surface is-${placement}`}
          style={{ width: `${width}px` }}
          role="listbox"
          onKeyDown={handleListKeyDown}
        >
          {searchable && (
            <div className="popover-search-row">
              <Search size={12} className="muted-icon" />
              <input
                ref={inputRef}
                type="text"
                className="popover-search-input"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                placeholder={searchPlaceholder}
              />
            </div>
          )}

          <div className="popover-items-scroll">
            {filtered.length === 0 ? (
              <div className="popover-empty">No matching options</div>
            ) : (
              filtered.map((item, idx) => {
                const isSelected = item.id === value;
                const isFocused = idx === activeIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={item.disabled}
                    className={`popover-item ${isSelected ? "is-selected" : ""} ${isFocused ? "is-focused" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      if (item.disabled) return;
                      onSelect(item.id);
                      setOpen(false);
                    }}
                  >
                    <span className="popover-item-left">
                      {item.icon && <span className="popover-item-icon">{item.icon}</span>}
                      <span className="popover-item-text">
                        <span className="popover-item-label">{item.label}</span>
                        {item.description && (
                          <span className="popover-item-desc">{item.description}</span>
                        )}
                      </span>
                    </span>
                    <span className="popover-item-right">
                      {item.badge && <span className="popover-item-badge">{item.badge}</span>}
                      {isSelected && <Check size={12} className="accent-icon" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
});
