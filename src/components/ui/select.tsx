"use client";

import {
  Children, Fragment, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { useLocale } from "@/components/layout/locale-context";

/* ============================================================
   Select: our own dropdown, a drop-in for <select>.
   Same API as the native element: value / defaultValue, onChange(e) with
   e.target.value, <option> and <optgroup> children, name, required, disabled,
   id, aria-*. A hidden native <select> keeps forms working (FormData,
   required validation), so every existing <Select> converts with no changes.

   - Trigger matches the text fields; the list opens below (or above, when
     there's no room), never wider than the screen, in a portal so dialogs and
     scrolling tables can't clip it.
   - Keyboard like a native select: arrows, Home/End, Enter/Space, Escape, Tab,
     and type-ahead (also while closed). Long lists get a search box.
   - Combobox + listbox ARIA, aria-activedescendant, visible focus.
   ============================================================ */

type NativeProps = Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "multiple" | "size">;

interface Opt {
  value: string;
  label: React.ReactNode;
  text: string;
  disabled: boolean;
  group?: string;
}

/** Plain text of a node, for type-ahead and search. */
function textOf(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function collect(children: React.ReactNode, group?: string, out: Opt[] = []): Opt[] {
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as { value?: unknown; children?: React.ReactNode; disabled?: boolean; label?: string };
    if (child.type === Fragment) collect(props.children, group, out);
    else if (child.type === "optgroup") collect(props.children, props.label, out);
    else if (child.type === "option") {
      const text = textOf(props.children);
      out.push({
        value: props.value === undefined ? text : String(props.value),
        label: props.children,
        text,
        disabled: !!props.disabled,
        group,
      });
    }
  });
  return out;
}

const STR = {
  id: { search: "Cari…", none: "Tidak ada hasil" },
  en: { search: "Search…", none: "No results" },
};

/** Lists longer than this get a search box. */
const SEARCH_FROM = 12;
const GAP = 6;
const MARGIN = 8;

export function Select({
  value,
  defaultValue,
  onChange,
  children,
  className,
  disabled,
  required,
  name,
  id,
  form,
  autoFocus,
  onBlur,
  onFocus,
  title,
  ...rest
}: NativeProps) {
  // Only aria-* and data-* pass on to the trigger; the rest is <select>-specific.
  const aria = Object.fromEntries(
    Object.entries(rest).filter(([k]) => k.startsWith("aria-") || k.startsWith("data-")),
  ) as Record<string, string | undefined>;
  const t = STR[useLocale()] ?? STR.id;
  const uid = useId();
  const listId = `${uid}-list`;
  const optId = (i: number) => `${uid}-opt-${i}`;

  const controlled = value !== undefined;
  const [inner, setInner] = useState(() => (defaultValue === undefined ? undefined : String(defaultValue)));
  const opts = useMemo(() => collect(children), [children]);
  // Like the native element: no value given means the first enabled option.
  const current = controlled ? String(value) : (inner ?? opts.find((o) => !o.disabled)?.value ?? "");
  const selIdx = opts.findIndex((o) => o.value === current);
  const selected = selIdx >= 0 ? opts[selIdx] : undefined;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState<{ top: number; left: number; minWidth: number; maxHeight: number; up: boolean } | null>(null);

  const trigger = useRef<HTMLButtonElement>(null);
  const native = useRef<HTMLSelectElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: "", at: 0 });

  const searchable = opts.length >= SEARCH_FROM;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return opts
      .map((o, i) => ({ o, i }))
      .filter(({ o }) => !q || o.text.toLowerCase().includes(q));
  }, [opts, query]);

  /* ---- choosing ---- */
  const commit = useCallback(
    (v: string) => {
      if (!controlled) setInner(v);
      const el = native.current;
      if (!el || v === current) return;
      el.value = v;
      // The real (hidden) <select> is the event target, so e.target.value,
      // e.target.name and e.target.form behave exactly as before.
      onChange?.({
        target: el, currentTarget: el, type: "change", bubbles: true,
        nativeEvent: new Event("change"), defaultPrevented: false,
        preventDefault() {}, stopPropagation() {}, isDefaultPrevented: () => false,
        isPropagationStopped: () => false, persist() {},
      } as unknown as React.ChangeEvent<HTMLSelectElement>);
    },
    [controlled, current, onChange],
  );

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (refocus) trigger.current?.focus({ preventScroll: true });
  }, []);

  const openList = useCallback(() => {
    if (disabled) return;
    setActive(selIdx >= 0 ? selIdx : opts.findIndex((o) => !o.disabled));
    setOpen(true);
  }, [disabled, selIdx, opts]);

  /* ---- placement: below, or above when the screen has no room ---- */
  const place = useCallback(() => {
    const el = trigger.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight, vw = window.innerWidth;
    const below = vh - r.bottom - GAP - MARGIN, above = r.top - GAP - MARGIN;
    const want = Math.min(320, shownHeight(opts.length, searchable));
    const up = below < want && above > below;
    const maxHeight = Math.max(140, Math.min(320, up ? above : below));
    const minWidth = Math.min(Math.max(r.width, 180), vw - MARGIN * 2);
    const left = Math.min(Math.max(MARGIN, r.left), vw - MARGIN - minWidth);
    setPos({ top: up ? r.top - GAP : r.bottom + GAP, left, minWidth, maxHeight, up });
  }, [opts.length, searchable]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    let raf = 0;
    const onMove = (e: Event) => {
      if (panel.current && e.target instanceof Node && panel.current.contains(e.target)) return; // the list's own scroll
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(place);
    };
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, place]);

  // Click or tap outside closes, without stealing that click.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (panel.current?.contains(n) || trigger.current?.contains(n)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, close]);

  useEffect(() => {
    if (open && searchable) searchBox.current?.focus({ preventScroll: true });
  }, [open, searchable]);

  // Keep the highlighted option in view.
  useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(optId(active))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);

  // Search narrows the list: highlight the first match.
  useEffect(() => {
    if (!open || !query) return;
    const first = shown.find(({ o }) => !o.disabled);
    setActive(first ? first.i : -1);
  }, [query, open, shown]);

  /* ---- keyboard ---- */
  function step(from: number, dir: 1 | -1): number {
    const order = shown.map((s) => s.i);
    let k = order.indexOf(from);
    for (let n = 0; n < order.length; n++) {
      k = k === -1 ? (dir > 0 ? 0 : order.length - 1) : k + dir;
      if (k < 0 || k >= order.length) return from;
      if (!opts[order[k]].disabled) return order[k];
    }
    return from;
  }
  const edge = (dir: 1 | -1) => {
    const order = dir > 0 ? shown : [...shown].reverse();
    return order.find(({ o }) => !o.disabled)?.i ?? -1;
  };

  /** Type-ahead, as native selects do: jump to the next option starting with what was typed. */
  function typeAhead(ch: string): number {
    const now = Date.now();
    typed.current = { text: now - typed.current.at > 700 ? ch : typed.current.text + ch, at: now };
    const q = typed.current.text.toLowerCase();
    const from = open ? active : selIdx;
    const n = opts.length;
    for (let k = 1; k <= n; k++) {
      const i = (Math.max(from, 0) + (q.length > 1 ? k - 1 : k)) % n;
      if (!opts[i].disabled && opts[i].text.toLowerCase().startsWith(q)) return i;
    }
    return -1;
  }

  function onKey(e: React.KeyboardEvent, fromSearch = false) {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key) || (e.altKey && e.key === "ArrowDown")) {
        e.preventDefault();
        openList();
      } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const i = typeAhead(e.key);
        if (i >= 0) commit(opts[i].value);
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); setActive((a) => step(a, 1)); return;
      case "ArrowUp": e.preventDefault(); setActive((a) => step(a, -1)); return;
      case "Home": if (fromSearch) return; e.preventDefault(); setActive(edge(1)); return;
      case "End": if (fromSearch) return; e.preventDefault(); setActive(edge(-1)); return;
      case "PageDown": e.preventDefault(); setActive((a) => { let x = a; for (let k = 0; k < 8; k++) x = step(x, 1); return x; }); return;
      case "PageUp": e.preventDefault(); setActive((a) => { let x = a; for (let k = 0; k < 8; k++) x = step(x, -1); return x; }); return;
      case "Enter":
        e.preventDefault();
        if (active >= 0 && !opts[active].disabled) commit(opts[active].value);
        close(true);
        return;
      case " ":
        if (fromSearch) return; // a space in the search box
        e.preventDefault();
        if (active >= 0 && !opts[active].disabled) commit(opts[active].value);
        close(true);
        return;
      case "Escape":
        e.preventDefault();
        e.stopPropagation(); // close the list, not the dialog around it
        close(true);
        return;
      case "Tab":
        close(false);
        return;
    }
    if (!fromSearch && e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
      const i = typeAhead(e.key);
      if (i >= 0) setActive(i);
    }
  }

  const placeholder = !selected || selected.value === "";
  let lastGroup: string | undefined;

  return (
    <div className={cn("relative flex h-10 w-full text-sm", className)}>
      <button
        ref={trigger}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && !searchable && active >= 0 ? optId(active) : undefined}
        aria-required={required || undefined}
        disabled={disabled}
        autoFocus={autoFocus}
        title={title}
        onClick={() => (open ? close(true) : openList())}
        onKeyDown={(e) => onKey(e)}
        onFocus={onFocus as unknown as React.FocusEventHandler<HTMLButtonElement>}
        onBlur={onBlur as unknown as React.FocusEventHandler<HTMLButtonElement>}
        {...aria}
        className={cn(
          "group flex h-full w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-line bg-panel pl-3 pr-2.5 text-left text-ink outline-none transition-[border-color,box-shadow,background-color] duration-150",
          "hover:border-forest-200 focus-visible:border-forest-300 focus-visible:ring-2 focus-visible:ring-forest-100",
          "disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-line",
          open && "border-forest-300 ring-2 ring-forest-100",
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate", placeholder && "text-muted")}>
          {selected ? selected.label : " "}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            "h-4 w-4 shrink-0 text-faint transition-transform duration-200 group-hover:text-muted",
            open && "rotate-180 text-forest-600",
          )}
        />
      </button>

      {/* The real element, for forms: FormData, reset and required validation. */}
      <select
        ref={native}
        tabIndex={-1}
        aria-hidden
        name={name}
        form={form}
        required={required}
        disabled={disabled}
        value={current}
        onChange={() => { /* driven by the list above */ }}
        onInvalid={() => trigger.current?.focus()}
        className="pointer-events-none absolute bottom-0 left-1/2 h-px w-px opacity-0"
      >
        {children}
      </select>

      {open && pos && createPortal(
        <div
          ref={panel}
          className="animate-menu fixed z-[80] flex flex-col overflow-hidden rounded-2xl border border-line bg-panel/95 p-1 shadow-[0_18px_40px_-16px_rgba(31,46,30,0.35),0_4px_10px_-4px_rgba(31,46,30,0.12)] backdrop-blur-md"
          style={{
            top: pos.up ? undefined : pos.top,
            bottom: pos.up ? window.innerHeight - pos.top : undefined,
            left: pos.left,
            minWidth: pos.minWidth,
            maxWidth: `min(24rem, calc(100vw - ${MARGIN * 2}px))`,
            maxHeight: pos.maxHeight,
            transformOrigin: pos.up ? "bottom left" : "top left",
          }}
        >
          {searchable && (
            <div className="relative mb-1 shrink-0 border-b border-line px-1 pb-1">
              <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-[calc(50%+2px)] text-faint" />
              <input
                ref={searchBox}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => onKey(e, true)}
                placeholder={t.search}
                role="combobox"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={active >= 0 ? optId(active) : undefined}
                aria-autocomplete="list"
                aria-label={t.search}
                className="h-9 w-full rounded-lg bg-transparent pl-8 pr-2 text-sm text-ink outline-none placeholder:text-faint"
              />
            </div>
          )}
          <div
            id={listId}
            role="listbox"
            aria-labelledby={id}
            aria-label={id ? undefined : aria["aria-label"]}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            {shown.length === 0 && <p className="px-3 py-6 text-center text-sm text-faint">{t.none}</p>}
            {shown.map(({ o, i }) => {
              const head = o.group !== lastGroup && o.group;
              lastGroup = o.group;
              const isSel = i === selIdx;
              const isActive = i === active;
              return (
                <Fragment key={`${o.value}-${i}`}>
                  {head && (
                    <p className="px-2.5 pb-1 pt-2.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint first:pt-1">
                      {o.group}
                    </p>
                  )}
                  <div
                    id={optId(i)}
                    role="option"
                    aria-selected={isSel}
                    aria-disabled={o.disabled || undefined}
                    onPointerMove={() => !o.disabled && active !== i && setActive(i)}
                    onMouseDown={(e) => e.preventDefault()} // keep focus where it is
                    onClick={() => {
                      if (o.disabled) return;
                      commit(o.value);
                      close(true);
                    }}
                    className={cn(
                      "flex min-h-10 cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors duration-100 sm:min-h-9",
                      isActive && !o.disabled && "bg-cream",
                      isSel ? "font-medium text-forest-800" : o.value === "" ? "text-muted" : "text-ink",
                      o.disabled && "cursor-not-allowed opacity-45",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{o.label}</span>
                    <Check
                      aria-hidden
                      className={cn("h-4 w-4 shrink-0 text-forest-600 transition-opacity", isSel ? "opacity-100" : "opacity-0")}
                    />
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** Rough natural height of the list, to decide whether it fits below. */
function shownHeight(n: number, searchable: boolean) {
  return 8 + Math.min(n, 9) * 36 + (searchable ? 46 : 0);
}
