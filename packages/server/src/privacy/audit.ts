import type { PrivacyFindingRecord } from "./types.ts";

const MAX_FINDINGS = 2_000;
const findings: PrivacyFindingRecord[] = [];

export function recordPrivacyFindings(
  records: PrivacyFindingRecord[],
  retentionDays?: number,
): void {
  if (records.length === 0) return;
  findings.push(...records);
  if (retentionDays !== undefined && retentionDays > 0) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let drop = 0;
    while (drop < findings.length) {
      const at = Date.parse(findings[drop]!.at);
      if (Number.isNaN(at) || at >= cutoff) break;
      drop++;
    }
    if (drop > 0) findings.splice(0, drop);
  }
  if (findings.length > MAX_FINDINGS) {
    findings.splice(0, findings.length - MAX_FINDINGS);
  }
}

export function recentPrivacyFindings(limit = 100): PrivacyFindingRecord[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const safeLimit = Math.max(0, Math.min(MAX_FINDINGS, Math.floor(limit)));
  if (safeLimit === 0) return [];
  return findings.slice(-safeLimit).reverse();
}

export function privacyFindingCount(): number {
  return findings.length;
}

export function clearPrivacyFindingsForTests(): void {
  findings.length = 0;
}
