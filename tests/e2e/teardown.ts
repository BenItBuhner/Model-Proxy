import { rmSync } from "node:fs";

export default async function globalTeardown(): Promise<void> {
  const root = process.env.MODEL_PROXY_E2E_ROOT;
  if (root?.includes("model-proxy-api-first-e2e-") === true) {
    rmSync(root, { recursive: true, force: true });
  }
}
