import { formatAbsoluteUtc, formatRelativeTime } from "../lib/format";

/** A relative time ("3 minutes ago") that shows the exact UTC time on hover
 * and carries it in a machine-readable form. */
export function RelativeTime({ iso }: { iso: string }) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return formatRelativeTime(iso);
  return (
    <time dateTime={date.toISOString()} title={formatAbsoluteUtc(iso)}>
      {formatRelativeTime(iso)}
    </time>
  );
}
