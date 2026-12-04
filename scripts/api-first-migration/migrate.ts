import { existsSync } from "node:fs";
import { FINALIZE_CONFIRMATION, PREPARE_CONFIRMATION } from "./constants.ts";
import { createConsistentBackup, type BackupResult } from "./backup.ts";
import { MigrationError, fail } from "./errors.ts";
import {
  atomicWriteFile,
  readRegularFile,
  requireRegularFile,
  unlinkRegularFile,
  writeJsonAtomic,
  type JsonObject,
} from "./fs-utils.ts";
import {
  buildMigrationPlan,
  loadDecisions,
  scanSources,
  type MigrationPlan,
  type SourceOptions,
} from "./scanner.ts";
import {
  discoverSqliteFiles,
  finalizeSqlite,
  inspectSqlite,
  type FinalizeResult,
  type SqliteInspection,
} from "./sqlite.ts";

export interface PrepareOptions extends SourceOptions {
  storageDir: string;
  backupDir: string;
  decisions: string;
  confirm: string;
}

export interface PrepareResult {
  backup: BackupResult;
  plan: MigrationPlan;
  providerFilesRetired: number;
  changedFiles: number;
}

interface OriginalFile {
  data: Buffer | undefined;
}

/** Injectable filesystem boundary keeps partial-apply rollback deterministically testable. */
export interface ApplyOperations {
  writeJson(path: string, value: JsonObject): void;
  deleteFile(path: string): void;
  writeText(path: string, text: string, mode: number): void;
}

const defaultApplyOperations: ApplyOperations = {
  writeJson: writeJsonAtomic,
  deleteFile: unlinkRegularFile,
  writeText: atomicWriteFile,
};

export function applyMigrationPlanAtomically(
  plan: MigrationPlan,
  operations: ApplyOperations = defaultApplyOperations,
): number {
  const paths = new Set<string>([...plan.deletes, ...plan.writes.map((write) => write.path)]);
  const envChanged = plan.snapshot.env !== undefined && plan.envText !== plan.snapshot.env.text;
  if (envChanged) paths.add(plan.snapshot.env!.path);
  const originals = new Map<string, OriginalFile>();
  for (const path of paths) {
    originals.set(path, { data: existsSync(path) ? readRegularFile(path) : undefined });
  }
  const applied: string[] = [];
  let changed = 0;
  try {
    for (const write of plan.writes) {
      const serialized = `${JSON.stringify(write.value, null, 2)}\n`;
      if (originals.get(write.path)?.data?.toString("utf8") === serialized) continue;
      // Record intent first: rename/unlink may succeed before a directory fsync fails.
      applied.push(write.path);
      operations.writeJson(write.path, write.value);
      changed += 1;
    }
    for (const path of plan.deletes) {
      if (!existsSync(path)) continue;
      applied.push(path);
      operations.deleteFile(path);
      changed += 1;
    }
    if (envChanged) {
      applied.push(plan.snapshot.env!.path);
      operations.writeText(plan.snapshot.env!.path, plan.envText!, 0o600);
      changed += 1;
    }
  } catch (error) {
    const rollbackFailures: string[] = [];
    for (const path of [...applied].reverse()) {
      const original = originals.get(path)?.data;
      try {
        if (original === undefined) unlinkRegularFile(path);
        else atomicWriteFile(path, original, 0o600);
      } catch {
        rollbackFailures.push(path);
      }
    }
    const safeMessage =
      error instanceof MigrationError ? error.message : "unknown I/O error (details suppressed)";
    fail(
      `Migration apply failed; rollback ${rollbackFailures.length === 0 ? "completed" : "failed for: " + rollbackFailures.join(", ")}. Cause: ${safeMessage}`,
    );
  }
  return changed;
}

export function prepareMigration(options: PrepareOptions): PrepareResult {
  if (options.confirm !== PREPARE_CONFIRMATION) {
    fail(`prepare requires literal --confirm ${PREPARE_CONFIRMATION}`);
  }
  const decisionsPath = requireRegularFile(options.decisions, "Decisions file");
  const snapshot = scanSources(options);
  const decisions = loadDecisions(decisionsPath, snapshot);
  const plan = buildMigrationPlan(snapshot, decisions);
  // Parse/validate every SQLite file before changing any config. No account rows are selected here.
  if (snapshot.storageDir !== undefined) {
    for (const path of discoverSqliteFiles(snapshot.storageDir)) inspectSqlite(path);
  }
  const backup = createConsistentBackup({
    backupDir: options.backupDir,
    dataDir: snapshot.dataDir,
    storageDir: options.storageDir,
    legacyConfig: options.legacyConfig,
    legacyEnv: snapshot.legacyEnv,
    decisionsPath,
    phase: "prepare",
  });
  const changedFiles = applyMigrationPlanAtomically(plan);
  return {
    backup,
    plan,
    providerFilesRetired: snapshot.providers.filter((provider) => provider.retired).length,
    changedFiles,
  };
}

export interface FinalizeOptions {
  dataDir: string;
  storageDir: string;
  backupDir: string;
  confirm: string;
}

export interface FinalizeMigrationResult {
  backup: BackupResult;
  databases: FinalizeResult[];
}

export function finalizeMigration(options: FinalizeOptions): FinalizeMigrationResult {
  if (options.confirm !== FINALIZE_CONFIRMATION) {
    fail(`finalize requires literal --confirm ${FINALIZE_CONFIRMATION}`);
  }
  const snapshot = scanSources({ dataDir: options.dataDir, storageDir: options.storageDir });
  const remaining = buildMigrationPlan(snapshot);
  const retiredProviderFiles = snapshot.providers.filter((provider) => provider.retired).length;
  const retiredStoredKeys = snapshot.secrets.reduce(
    (sum, secret) => sum + secret.retiredKeys.length,
    0,
  );
  if (
    retiredProviderFiles > 0 ||
    retiredStoredKeys > 0 ||
    remaining.affected.length > 0 ||
    remaining.unknownProviderReferences.length > 0
  ) {
    fail(
      "finalize requires a successfully prepared API-first data config; run plan/prepare and validate the new service first",
    );
  }
  // Read-only inspection of every target fails closed before the fresh backup/drop phase.
  for (const path of discoverSqliteFiles(snapshot.storageDir!)) inspectSqlite(path);
  const backup = createConsistentBackup({
    backupDir: options.backupDir,
    dataDir: snapshot.dataDir,
    storageDir: snapshot.storageDir!,
    phase: "finalize",
  });
  const databases = discoverSqliteFiles(snapshot.storageDir!).map((path) => finalizeSqlite(path));
  return { backup, databases };
}

export function inspectStorage(storageDir: string): SqliteInspection[] {
  return discoverSqliteFiles(storageDir).map((path) => inspectSqlite(path));
}
