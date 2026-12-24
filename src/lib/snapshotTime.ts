/** "2026-09-01T14-23-45-123Z" (a filesystem-safe stand-in for a colon-bearing
 * ISO timestamp) into a locale-formatted date, falling back to the raw
 * string if it doesn't match — the display is best-effort, not load-bearing. */
export function formatSnapshotTimestamp(timestamp: string): string {
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
  if (!match) return timestamp;
  const [, date, h, m, s, ms] = match;
  const parsed = new Date(`${date}T${h}:${m}:${s}.${ms}Z`);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toLocaleString();
}
