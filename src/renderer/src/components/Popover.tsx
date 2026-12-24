// A small panel under its button: open on click, gone on a click outside or Escape.
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

function Panel({
  box,
  children,
  className,
  id,
  setOpen,
  title,
}: {
  // The button and the panel: a click there isn't a click outside.
  box: RefObject<HTMLElement | null>;
  children: ReactNode;
  className: string;
  id: string;
  setOpen: (open: boolean) => void;
  title: string | undefined;
}): ReactNode {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Opened near the bottom of a scrolled list (the last message, over the composer), it scrolls in whole.
    panel.current?.scrollIntoView?.({ block: "nearest" });
    const out = ({ target }: MouseEvent): void => {
      // A select's menu opens in a portal, outside the box: picking from it isn't a click away.
      const inside =
        target instanceof Element &&
        (target.closest(".select__menu") !== null ||
          box.current?.contains(target) === true);
      if (!inside) {
        setOpen(false);
      }
    };
    const esc = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        // The keyboard was in it: back to the button that opened it.
        if (panel.current?.contains(document.activeElement) === true) {
          box.current?.querySelector("button")?.focus();
        }
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", out);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", out);
      window.removeEventListener("keydown", esc);
    };
  }, [box, setOpen]);
  return (
    <div
      ref={panel}
      id={id}
      role="dialog"
      aria-label={title}
      className={`popover__panel ${className}`}
    >
      {children}
    </div>
  );
}

export function Popover({
  children,
  className = "",
  disabled,
  label,
  panelClass = "",
  title,
}: {
  children: (close: () => void) => ReactNode;
  className?: string;
  disabled?: boolean;
  label: ReactNode;
  panelClass?: string;
  title?: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const id = useId();
  return (
    <span ref={box} className="popover">
      <button
        type="button"
        className={className}
        title={title}
        disabled={disabled}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {label}
      </button>
      {open && (
        <Panel
          box={box}
          className={panelClass}
          id={id}
          setOpen={setOpen}
          title={title}
        >
          {children(() => {
            setOpen(false);
          })}
        </Panel>
      )}
    </span>
  );
}
