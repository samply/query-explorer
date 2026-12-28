// Whether the text is a real calendar date written as YYYY-MM-DD.
export function isDate(value) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  // Date.parse accepts days such as 2026-02-30, so require a round trip.
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}
