const GUID_RE = /^\{?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\}?$/;

/**
 * Normalize a GUID to lowercase without surrounding braces.
 * Returns the trimmed lowercase string even if non-GUID so lookups stay consistent.
 */
export function normalizeGuid(id: string): string {
  const trimmed = id.trim();
  const m = GUID_RE.exec(trimmed);
  return m ? m[1].toLowerCase() : trimmed.replace(/^\{|\}$/g, "").toLowerCase();
}

export function isGuid(value: string): boolean {
  return GUID_RE.test(value.trim());
}

export function guidEquals(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  return normalizeGuid(a) === normalizeGuid(b);
}
