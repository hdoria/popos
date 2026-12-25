// A text someone reads whole before deciding on it, on the card of a proposal (PostgresToolApprovals.tsx). A long one
// scrolls in its own box: then the keyboard reaches the box, and its edges are shaded where there is more.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

export function ScrolledText({
  label,
  text,
}: {
  label: string;
  text: string;
}): ReactNode {
  const box = useRef<HTMLParagraphElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const el = box.current;
    // It is told once on observing, and again when the lines get longer or shorter.
    const sizes =
      el === null || typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => {
            setScrolls(el.scrollHeight > el.clientHeight);
          });
    if (el !== null) {
      sizes?.observe(el);
    }
    return () => {
      sizes?.disconnect();
    };
  }, []);
  return (
    <p
      aria-label={label}
      className="approval__why approval__notes"
      ref={box}
      role="region"
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- only the keyboard's arrows scroll it without a mouse
      tabIndex={scrolls ? 0 : undefined}
    >
      {text}
    </p>
  );
}
