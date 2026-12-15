"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { CircleDollarSign, Waves } from "lucide-react";

export function GlassDialog({ label, onClose, children, footer }: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={dialog} className="glass-dialog" aria-label={label}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="dialog-content">
        <div className="dialog-scroll">{children}</div>
        {footer && <div className="dialog-footer">{footer}</div>}
      </div>
    </dialog>
  );
}

export function AssetIcon({ symbol }: { symbol: string }) {
  return <span className={`token-icon ${symbol.toLowerCase()}`} aria-hidden="true">
    {symbol === "QMS" ? <Waves size={19} /> : symbol === "tUSDC" ? <CircleDollarSign size={20} /> : symbol === "tUSDT" ? "₮" : symbol.slice(0, 1)}
  </span>;
}
