const day = 86_400_000;
const hongKongOffset = 28_800_000;

export function businessDayStart(value: string) {
  if (!/^20\d\d-\d\d-\d\d$/.test(value)) return null;
  const utc = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(utc) && new Date(utc).toISOString().slice(0, 10) === value ? utc - hongKongOffset : null;
}

export function businessRange(query: URLSearchParams, now: number) {
  const today = new Date(now + hongKongOffset).toISOString().slice(0, 10);
  const preset = query.get("preset") ?? "month";
  const from = preset === "custom" ? query.get("from")
    : preset === "today" ? today : today.slice(0, 8) + "01";
  const to = preset === "custom" ? query.get("to") : today;
  if (!["month", "today", "custom"].includes(preset) || !from || !to || to > today
    || (preset !== "custom" && (query.has("from") || query.has("to")))) return null;
  const start = businessDayStart(from);
  const last = businessDayStart(to);
  if (start === null || last === null || last < start || last - start >= 366 * day) return null;
  return { from, to, start, end: last + day };
}
