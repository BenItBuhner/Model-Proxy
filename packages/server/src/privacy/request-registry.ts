import type { PrivacyContext } from "./context.ts";

const MAX_ACTIVE = 2_000;
const active = new Map<string, PrivacyContext>();

export function registerPrivacyContext(ctx: PrivacyContext): void {
  if (active.has(ctx.requestId)) active.delete(ctx.requestId);
  active.set(ctx.requestId, ctx);
  while (active.size > MAX_ACTIVE) {
    const oldest = active.keys().next().value;
    if (oldest === undefined) break;
    active.delete(oldest);
  }
}

export function getPrivacyContext(requestId: string): PrivacyContext | undefined {
  return active.get(requestId);
}

export function unregisterPrivacyContext(requestId: string): void {
  active.delete(requestId);
}

export function clearPrivacyRegistryForTests(): void {
  active.clear();
}
