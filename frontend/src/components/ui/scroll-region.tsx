import type { HTMLAttributes, Ref } from "react";
import { cn } from "../../lib/utils";

interface ScrollRegionProps extends HTMLAttributes<HTMLElement> {
  /** The region's accessible name. Unique on its page. */
  label: string;
  as?: "div" | "pre";
  ref?: Ref<HTMLElement>;
}

/** A box that scrolls on its own, reachable with Tab so that the arrow keys
 * can scroll it. The caller sets the size and overflow. The focus ring is
 * drawn inside the box, where a parent that clips cannot hide it. */
export function ScrollRegion({ label, as = "div", className, ref, ...props }: ScrollRegionProps) {
  // Both elements take the same attributes; the cast spares callers a generic.
  const Element = as as "div";
  return (
    <Element
      ref={ref as Ref<HTMLDivElement>}
      role="region"
      aria-label={label}
      tabIndex={0}
      className={cn("focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent", className)}
      {...props}
    />
  );
}
