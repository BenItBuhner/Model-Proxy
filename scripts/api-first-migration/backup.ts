import { lstatSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { MANIFEST_VERSION } from "./constants.ts";
import { fail } from "./errors.ts";
import {
  canonicalNewPath,
  copyRegularFileExclusive,
  createFreshDirectory,
  createPrivateDirectory,
  pathsOverlap,
  requireDirectory,
  requireRegularFile,
  writeJsonAtomic,
} from "./fs-utils.ts";
import { backupSqlite, discoverSqliteFiles, isSqliteSidecar } from "./sqlite.ts";

export interface BackupOptions {
  backupDir: string;
  dataDir: string;
  storageDir: string;
  legacyConfig?: string;
  legacyEnv?: string;
  decisionsPath?: string;
  phase: "prepare" | "finalize";
}

export interface BackupResult {
  path: string;
  manifestPath: string;
  files: number;
  sqliteFiles: number;
}

interface ManifestFile {
  source: string;
  path: string;
  kind: "file" | "sqlite";
  bytes: number;
}

function copyTree(
  sourceLabel: string,
  sourceRoot: string,
  destinationRoot: string,
  manifestFiles: ManifestFile[],
): { files: number; sqliteFiles: number } {
  const sqliteFiles = new Set(discoverSqliteFiles(sourceRoot));
  createPrivateDirectory(destinationRoot);
  let files = 0;
  let sqliteCount = 0;

  const visit = (sourceDirectory: string, destinationDirectory: string): void => {
    const entries = readdirSync(sourceDirectory, { withFileTypes: true });
    for (const entry of entries) {
      const source = join(sourceDirectory, entry.name);
      const destination = join(destinationDirectory, entry.name);
      const stat = lstatSync(source);
      if (stat.isSymbolicLink()) fail(`Refusing symbolic link in backup source: ${source}`);
      if (stat.isDirectory()) {
        createPrivateDirectory(destination);
        visit(source, destination);
        continue;
      }
      if (!stat.isFile()) fail(`Unsupported file type in backup source: ${source}`);
      if (isSqliteSidecar(source)) {
        const mainPath = source.replace(/-(?:wal|shm|journal)$/, "");
        if (sqliteFiles.has(mainPath)) continue;
      }
      const relativePath = relative(sourceRoot, source);
      if (sqliteFiles.has(source)) {
        const bytes = backupSqlite(source, destination);
        manifestFiles.push({ source: sourceLabel, path: relativePath, kind: "sqlite", bytes });
        sqliteCount += 1;
      } else {
        const bytes = copyRegularFileExclusive(source, destination);
        manifestFiles.push({ source: sourceLabel, path: relativePath, kind: "file", bytes });
      }
      files += 1;
    }
  };
  visit(sourceRoot, destinationRoot);
  return { files, sqliteFiles: sqliteCount };
}

function assertBackupSeparated(backupPath: string, sources: Array<string | undefined>): void {
  for (const source of sources) {
    if (source === undefined) continue;
    if (pathsOverlap(backupPath, source)) {
      fail(`Backup and source paths overlap dangerously: ${backupPath} / ${source}`);
    }
  }
}

export function createConsistentBackup(options: BackupOptions): BackupResult {
  const dataDir = requireDirectory(options.dataDir, "Data directory");
  const storageDir = requireDirectory(options.storageDir, "Storage directory");
  const legacyConfig =
    options.legacyConfig === undefined
      ? undefined
      : requireDirectory(options.legacyConfig, "Legacy config");
  const legacyEnv =
    options.legacyEnv === undefined
      ? undefined
      : requireRegularFile(options.legacyEnv, "Legacy .env");
  const decisionsPath =
    options.decisionsPath === undefined
      ? undefined
      : requireRegularFile(options.decisionsPath, "Decisions file");
  const prospectiveBackup = canonicalNewPath(options.backupDir);
  assertBackupSeparated(prospectiveBackup, [dataDir, storageDir, legacyConfig]);
  for (const file of [legacyEnv, decisionsPath]) {
    if (file !== undefined && pathsOverlap(prospectiveBackup, file)) {
      fail(`Backup and input file paths overlap dangerously: ${prospectiveBackup} / ${file}`);
    }
  }

  const backupPath = createFreshDirectory(prospectiveBackup);
  const manifestFiles: ManifestFile[] = [];
  let files = 0;
  let sqliteFiles = 0;
  const trees: Array<{ label: string; source: string; destination: string }> = [
    { label: "data-dir", source: dataDir, destination: join(backupPath, "data-dir") },
    { label: "storage-dir", source: storageDir, destination: join(backupPath, "storage-dir") },
  ];
  if (legacyConfig !== undefined) {
    trees.push({
      label: "legacy-config",
      source: legacyConfig,
      destination: join(backupPath, "legacy-config"),
    });
  }
  for (const tree of trees) {
    const result = copyTree(tree.label, tree.source, tree.destination, manifestFiles);
    files += result.files;
    sqliteFiles += result.sqliteFiles;
  }
  if (legacyEnv !== undefined) {
    const destinationDirectory = join(backupPath, "legacy-env");
    createPrivateDirectory(destinationDirectory);
    const bytes = copyRegularFileExclusive(
      legacyEnv,
      join(destinationDirectory, basename(legacyEnv)),
    );
    manifestFiles.push({ source: "legacy-env", path: basename(legacyEnv), kind: "file", bytes });
    files += 1;
  }
  if (decisionsPath !== undefined) {
    const bytes = copyRegularFileExclusive(decisionsPath, join(backupPath, "decisions.json"));
    manifestFiles.push({ source: "decisions", path: "decisions.json", kind: "file", bytes });
    files += 1;
  }

  const manifestPath = join(backupPath, "manifest.json");
  // Written last: absence of this file marks an incomplete backup.
  writeJsonAtomic(
    manifestPath,
    {
      version: MANIFEST_VERSION,
      phase: options.phase,
      created_at: new Date().toISOString(),
      redaction:
        "Paths, byte counts, and SQLite snapshot kinds only; no file contents or secret values.",
      sources: {
        data_dir: dataDir,
        storage_dir: storageDir,
        legacy_config: legacyConfig ?? null,
        legacy_env: legacyEnv ?? null,
      },
      counts: { files, sqlite_files: sqliteFiles },
      files: manifestFiles.sort((a, b) =>
        `${a.source}/${a.path}`.localeCompare(`${b.source}/${b.path}`),
      ),
    },
    false,
  );
  return { path: backupPath, manifestPath, files, sqliteFiles };
}
