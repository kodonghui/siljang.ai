/** Convert the shop's wall clock entry without using the browser's time zone. */
export function issuePickupAt(pickup: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(pickup)) return null;
  const wanted = Date.parse(`${pickup}:00Z`);
  if (!Number.isFinite(wanted) || new Date(wanted).toISOString().slice(0, 16) !== pickup) return null;
  const formatter = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" });
  const wall = (instant: number) => formatter.format(instant).replace(" ", "T");
  const offsetAt = (instant: number) => Date.parse(`${wall(instant)}:00Z`) - instant;
  // Clock changes can make a local time absent or repeated. Choose the earlier instant if repeated.
  const day = 86_400_000;
  const candidates = [wanted - day, wanted + day].map((instant) => wanted - offsetAt(instant));
  const valid = candidates.filter((instant) => wall(instant) === pickup);
  return valid.length ? new Date(Math.min(...valid)).toISOString() : null;
}
