/**
 * NVIDIA NIM rejects any request whose JSON contains a U+0000 (NUL) character
 * with a bare 400 {"message":"Invalid request","type":"Bad Request","code":400}.
 * Windows tools such as `wsl --list --verbose` emit UTF-16LE, so shell tool
 * results can carry NULs between every character. Strip them from outbound
 * payloads for NVIDIA so long tool-call histories keep working.
 */

export function stripNulCharacters<T>(value: T): T {
  if (typeof value === "string") {
    return (value.includes("\u0000") ? value.replaceAll("\u0000", "") : value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripNulCharacters(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = stripNulCharacters(v);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

export function providerRejectsNulCharacters(providerName: string): boolean {
  return providerName === "nvidia" || providerName.startsWith("nvidia-");
}
