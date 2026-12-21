import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CatalogModel } from "../lib/types";
import { Icon } from "./Icon";

interface Props {
  id: string;
  label: string;
  models: CatalogModel[];
  value: string;
  onChange: (alias: string) => void;
  disabled?: boolean;
  title?: string;
}

/**
 * The model picker, like Claude's: a quiet button with the model's name, and a list with each model's
 * name and a short line on what it is for (which also says whether it is cheap or expensive).
 */
/** Vendor names by the prefix of the model id. A prefix not listed here shows capitalized, so a new vendor needs no change. */
const VENDOR_NAMES: Record<string, string> = { anthropic: "Claude", openai: "OpenAI" };

/** Who serves a model, from its id: one tab per vendor when the list mixes them. */
function vendorOf(m: { modelId: string }): string {
  const prefix = m.modelId.includes(".") ? m.modelId.slice(0, m.modelId.indexOf(".")) : "anthropic";
  return VENDOR_NAMES[prefix] ?? prefix.charAt(0).toUpperCase() + prefix.slice(1);
}

const ROW_HEIGHT = 56;
/** Rows shown before the list scrolls: the menu keeps its size however many models a vendor has. */
const MAX_ROWS = 6;

export function ModelPicker({ id, label, models, value, onChange, disabled, title }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean; listHeight: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const current = models.find((m) => m.alias === value) ?? models[0];

  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const width = 300;
    // The menu shows one vendor at a time and is as tall as its longest list, so switching tabs does not
    // move it; past MAX_ROWS, or on a short screen, the list scrolls inside the menu.
    const names = [...new Set(models.map(vendorOf))];
    const perVendor = Math.max(1, ...names.map((v) => models.filter((m) => vendorOf(m) === v).length));
    const chrome = 16 + (names.length > 1 ? 44 : 0);
    const room = Math.max(r.top, window.innerHeight - r.bottom) - 12 - chrome;
    const wanted = Math.min(perVendor, MAX_ROWS) * ROW_HEIGHT;
    const listHeight = wanted > room ? Math.max(ROW_HEIGHT * 2, room) : wanted;
    const height = listHeight + chrome;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    // Above the button when it sits at the foot of the page (the composer), below otherwise.
    const up = r.bottom + 4 + height > window.innerHeight;
    setPos({ top: up ? Math.max(8, r.top - 4 - height) : r.bottom + 4, left, up, listHeight });
  }, [open, models.length]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (menu.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", () => setOpen(false), { once: true });
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const vendors = [...new Set(models.map(vendorOf))];
  // The tab that is open: the current model's vendor each time the menu opens.
  const [tab, setTab] = useState<string>(current ? vendorOf(current) : "Claude");
  useEffect(() => {
    if (open && current) setTab(vendorOf(current));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = vendors.length > 1 ? models.filter((m) => vendorOf(m) === tab) : models;
  // In a long list the chosen model is in view when the menu opens.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>(".model-option.selected")?.scrollIntoView?.({ block: "nearest" });
  }, [open, tab, pos]);
  return (
    <>
      <button ref={btn} id={id} type="button" className={`model-switch${open ? " open" : ""}`} aria-label={`${label}: ${current?.label ?? ""}`} aria-haspopup="listbox" aria-expanded={open} disabled={disabled} title={title} onClick={() => setOpen((v) => !v)}>
        <span>{current?.label}</span>
        <Icon name="chevron" size={13} className="rotated" />
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={menu} className="row-menu model-menu" style={{ top: pos.top, left: pos.left, width: 300 }}>
            {vendors.length > 1 && (
              <div className="model-tabs" role="tablist" aria-label="Model provider">
                {vendors.map((v) => (
                  <button key={v} type="button" role="tab" aria-selected={tab === v} className={`model-tab${tab === v ? " active" : ""}`} onClick={() => setTab(v)}>
                    {v}
                  </button>
                ))}
              </div>
            )}
            <div ref={list} className="model-list" role="listbox" aria-label={label} style={{ maxHeight: pos.listHeight }}>
              {shown.map((m) => (
                <button
                  key={m.alias}
                  type="button"
                  role="option"
                  aria-selected={m.alias === value}
                  className={`model-option${m.alias === value ? " selected" : ""}`}
                  onClick={() => {
                    setOpen(false);
                    if (m.alias !== value) onChange(m.alias);
                  }}
                >
                  <span className="model-option-text">
                    <span className="model-option-name">{m.label}</span>
                    <span className="model-option-desc">{m.description}</span>
                  </span>
                  {m.alias === value && <span className="model-option-check" aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
