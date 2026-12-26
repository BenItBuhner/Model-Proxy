import { privacyConfigLoader } from "../src/privacy/config.ts";
import { PrivacyContext } from "../src/privacy/context.ts";
import { resolvePrivacyPolicy } from "../src/privacy/policy.ts";
import { derivePrivacySession, MemoryVaultBackend, PrivacyVault } from "../src/privacy/vault.ts";

function makeContext(): PrivacyContext {
  const snapshot = privacyConfigLoader.getSnapshot();
  const policy = resolvePrivacyPolicy({ mode: "enforce" }, undefined);
  const session = derivePrivacySession("bench", "bench-session", "bench-request");
  const vault = new PrivacyVault({
    sessionKey: session.sessionKey,
    sessionHash: session.sessionHash,
    backend: new MemoryVaultBackend(),
    ttlSeconds: 900,
    maxEntriesPerSession: 10_000,
  });
  return new PrivacyContext({
    requestId: "bench-request",
    model: "bench-model",
    policy,
    ruleSet: snapshot.ruleSet,
    vault,
    sessionSeed: "bench-session",
    recordAudit: false,
  });
}

const base = [
  "Please review this customer record and summarize the account status.",
  "Contact alice@corp.example or call 312-555-0142.",
  "API key sk-proj-benchmarkbenchmarkbenchmark1234567890 should stay private.",
  "Card 4111 1111 1111 1111 and SSN 123-45-6789 are sensitive.",
  "IP 10.1.2.3 and MAC 02:00:00:11:22:33 are internal identifiers.",
].join(" ");

const text = Array.from({ length: 26 }, () => base)
  .join("\n")
  .slice(0, 8192);
const ctx = makeContext();
for (let i = 0; i < 20; i++) ctx.sanitizeText(text, { direction: "inbound" });

const samples: number[] = [];
for (let i = 0; i < 200; i++) {
  const start = performance.now();
  ctx.sanitizeText(text, { direction: "inbound" });
  samples.push(performance.now() - start);
}
samples.sort((a, b) => a - b);
const percentile = (p: number): number =>
  samples[Math.min(samples.length - 1, Math.floor(samples.length * p))]!;
const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
console.log(
  JSON.stringify(
    {
      chars: text.length,
      iterations: samples.length,
      p50_ms: Number(percentile(0.5).toFixed(3)),
      p95_ms: Number(percentile(0.95).toFixed(3)),
      mean_ms: Number(mean.toFixed(3)),
      findings: ctx.findings.length,
    },
    null,
    2,
  ),
);
