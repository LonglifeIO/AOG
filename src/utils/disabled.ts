/**
 * `enabled` turned off by hand. YAML 1.2 reads `no` and `off` as strings, and
 * people quote "false": all of these count, so a seat meant to be off is off.
 */
export function isDisabledValue(v: unknown): boolean {
  if (v === false || v === 0) return true;
  return typeof v === "string" && /^(?:false|no|off|0|disabled?)$/i.test(v.trim());
}
