import { truncateMiddle } from "../lib/format";

interface TruncatedProps {
  value: string;
  head?: number;
  tail?: number;
  /** Read out before the value, e.g. "Agent account", where the text around
   * it does not say what it is. */
  label?: string;
}

/** An account, contract ID or hash shortened for the eye only: screen readers
 * get the full value, and so does the tooltip. Inside a link, that makes the
 * full value the link's accessible name. */
export function Truncated({ value, head, tail, label }: TruncatedProps) {
  return (
    <span title={value}>
      <span aria-hidden="true">{truncateMiddle(value, head, tail)}</span>
      <span className="sr-only select-none">{label ? `${label} ${value}` : value}</span>
    </span>
  );
}
