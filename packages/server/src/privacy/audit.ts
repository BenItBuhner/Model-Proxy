import type { PrivacyFindingRecord } from "./types.ts";

const MAX_FINDINGS = 2_000;
const findings: PrivacyFindingRecord[] = [];

export function recordPrivacyFindings(records: PrivacyFindingRecord[]): void {
  if (records.length === 0) return;
  findings.push(...records);
  if (findings.length > MAX_FINDINGS) {
    findings.splice(0, findings.length - MAX_FINDINGS);
  }
}

export function recentPrivacyFindings(limit = 100): PrivacyFindingRecord[] {
  const safeLimit = Math.max(0, Math.min(MAX_FINDINGS, limit));
  return findings.slice(-safeLimit).reverse();
}

export function privacyFindingCount(): number {
  return findings.length;
}

export function clearPrivacyFindingsForTests(): void {
  findings.length = 0;
}
