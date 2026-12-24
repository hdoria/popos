// A button of the rail (Rail.tsx): an icon with its name beside it on hover or
// keyboard focus. The name is always in the button, so a screen reader reads it
// with the count.
import type { MouseEvent, ReactNode } from "react";

import { L } from "../../../shared/lang";

interface RailButtonProps {
  active?: boolean;
  badge?: number;
  children: ReactNode;
  className?: string;
  /** What the active one is, for a screen reader: the page, unless said. */
  current?: "page" | "true";
  /** A mission or a release just brought it: a dot until it is opened. */
  fresh?: boolean;
  /** A second line under the name. */
  hint?: string;
  hub?: string;
  keys?: string;
  label: string;
  /** It opens a menu, and whether that menu is open. */
  menuOpen?: boolean;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}

export const RailButton = ({
  active = false,
  badge = 0,
  children,
  className = "",
  current = "page",
  fresh = false,
  hint,
  hub,
  keys,
  label,
  menuOpen,
  onClick,
}: RailButtonProps): ReactNode => (
  <button
    aria-current={active ? current : undefined}
    aria-expanded={menuOpen}
    aria-haspopup={menuOpen === undefined ? undefined : "menu"}
    className={`rail__item ${active ? "is-active" : ""} ${className}`}
    data-hub={hub}
    onClick={onClick}
    type="button"
  >
    {children}
    <span className="rail__tip">
      <span className="rail__label">{label}</span>
      {keys !== undefined && <kbd aria-hidden="true">{keys}</kbd>}
      {hint !== undefined && <span className="rail__hint">{hint}</span>}
    </span>
    {badge > 0 && (
      <span className="rail__badge" key={badge}>
        {badge}
      </span>
    )}
    {fresh && badge === 0 && (
      <span className="rail__new">
        <span className="sr-only">{L("ui.sidebar.new")}</span>
      </span>
    )}
  </button>
);
