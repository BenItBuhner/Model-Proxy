#!/usr/bin/env bun
import { FINALIZE_CONFIRMATION, PREPARE_CONFIRMATION } from "./constants.ts";
import { MigrationError } from "./errors.ts";
import { writeJsonAtomic } from "./fs-utils.ts";
import { finalizeMigration, inspectStorage, prepareMigration } from "./migrate.ts";
import {
  buildMigrationPlan,
  loadDecisions,
  makeDecisionTemplate,
  scanSources,
  type MigrationPlan,
} from "./scanner.ts";

export const USAGE = `API-first consumer/subscription provider migration (standalone)

All operations are dry-run unless prepare/finalize is explicitly selected.
No live default paths are used; every source path must be supplied.

Plan (no source changes):
  bun scripts/api-first-migration/cli.ts plan --data-dir PATH [--storage-dir PATH]
    [--legacy-config PATH] [--legacy-env PATH] [--decisions FILE] [--output FILE]

Prepare config and create a fresh backup (keeps provider_accounts):
  bun scripts/api-first-migration/cli.ts prepare --data-dir PATH --storage-dir PATH
    --backup-dir NEW_PATH --decisions FILE [--legacy-config PATH] [--legacy-env PATH]
    --confirm ${PREPARE_CONFIRMATION}

Finalize after new-service validation (fresh backup; drops only provider_accounts):
  bun scripts/api-first-migration/cli.ts finalize --data-dir PATH --storage-dir PATH
    --backup-dir NEW_PATH --confirm ${FINALIZE_CONFIRMATION}

--legacy-config is a config root containing providers/ and models/.
--legacy-env is separate and opt-in; no .env path is ever inferred.
--output writes a no-clobber decision template with action:null placeholders.
Stop Model-Proxy before prepare/finalize. Backups are fresh mode-0700 directories.
`;

interface Io {
  log(message: string): void;
  error(message: string): void;
}

const consoleIo: Io = {
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

const OPTIONS: Record<string, Set<string>> = {
  plan: new Set([
    "data-dir",
    "storage-dir",
    "legacy-config",
    "legacy-env",
    "decisions",
    "output",
    "help",
  ]),
  prepare: new Set([
    "data-dir",
    "storage-dir",
    "legacy-config",
    "legacy-env",
    "backup-dir",
    "decisions",
    "confirm",
    "help",
  ]),
  finalize: new Set(["data-dir", "storage-dir", "backup-dir", "confirm", "help"]),
};

function parseArguments(argv: string[]): {
  command: string;
  options: Map<string, string>;
  help: boolean;
} {
  const command = argv[0];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    return { command: "help", options: new Map(), help: true };
  }
  if (!(command in OPTIONS))
    throw new MigrationError(`Unknown command '${command}'. Use --help for usage.`);
  const allowed = OPTIONS[command]!;
  const options = new Map<string, string>();
  let help = false;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (!argument.startsWith("--"))
      throw new MigrationError(`Unexpected positional argument: ${argument}`);
    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals === -1 ? undefined : equals);
    if (!allowed.has(name)) throw new MigrationError(`Unknown option --${name} for ${command}`);
    let value: string;
    if (equals !== -1) value = argument.slice(equals + 1);
    else {
      value = argv[index + 1] ?? "";
      index += 1;
    }
    if (value.length === 0 || value.startsWith("--"))
      throw new MigrationError(`Option --${name} requires a value`);
    if (options.has(name)) throw new MigrationError(`Duplicate option --${name}`);
    options.set(name, value);
  }
  return { command, options, help };
}

function required(options: Map<string, string>, name: string): string {
  const value = options.get(name);
  if (value === undefined)
    throw new MigrationError(`Missing required --${name}; no default path/value is assumed`);
  return value;
}

function sourceOptions(options: Map<string, string>) {
  const dataDir = required(options, "data-dir");
  const storageDir = options.get("storage-dir");
  const legacyConfig = options.get("legacy-config");
  const legacyEnv = options.get("legacy-env");
  return {
    dataDir,
    ...(storageDir === undefined ? {} : { storageDir }),
    ...(legacyConfig === undefined ? {} : { legacyConfig }),
    ...(legacyEnv === undefined ? {} : { legacyEnv }),
  };
}

export function formatPlan(plan: MigrationPlan, sqlite: ReturnType<typeof inspectStorage>): string {
  const lines: string[] = [
    "API-first migration plan (dry run; source files unchanged)",
    `Data directory: ${plan.snapshot.dataDir}`,
    `Storage directory: ${plan.snapshot.storageDir ?? "(not supplied; SQLite not inspected)"}`,
    `Config roots: ${plan.snapshot.roots.length}`,
  ];
  for (const root of plan.snapshot.roots) {
    lines.push(
      `- root=${root.label} path=${root.path} providers=${root.providers.length} models=${root.models.length}`,
    );
  }
  lines.push(
    `Retired provider files: ${plan.snapshot.providers.filter((provider) => provider.retired).length}`,
  );
  for (const provider of plan.snapshot.providers.filter((provider) => provider.retired)) {
    lines.push(`- provider=${provider.name} type=${provider.type} path=${provider.path}`);
  }
  lines.push(`Models scanned: ${plan.snapshot.models.length}`);
  lines.push(`Affected logical models requiring explicit decisions: ${plan.affected.length}`);
  for (const impact of plan.affected) {
    lines.push(
      `- model=${impact.logicalName} files=${impact.documents.length} retired_routes=${impact.retiredRouteCount} surviving_routes=${impact.survivingRouteCount} official_surviving_routes=${impact.officialSurvivingRouteCount}`,
    );
    for (const document of impact.documents) {
      for (const route of document.retiredRoutes) {
        lines.push(
          `  retired_route provider=${route.provider} model=${route.model} path=${document.path}`,
        );
      }
    }
  }
  const zero = plan.affected.filter((impact) => impact.survivingRouteCount === 0);
  lines.push(`Models with zero surviving primary routes: ${zero.length}`);
  for (const impact of zero) lines.push(`- model=${impact.logicalName}`);
  lines.push(`Fallback references to retired/zero-route models: ${plan.fallbackImpacts.length}`);
  for (const fallback of plan.fallbackImpacts) {
    lines.push(`- model=${fallback.logicalName} fallback=${fallback.target} path=${fallback.path}`);
  }
  lines.push(
    `Unknown/disabled non-retired provider references: ${plan.unknownProviderReferences.length}`,
  );
  for (const reference of plan.unknownProviderReferences) {
    lines.push(
      `- provider=${reference.provider} model=${reference.logicalName} path=${reference.path}`,
    );
  }
  const retiredStoredKeys = plan.snapshot.secrets.reduce(
    (sum, secret) => sum + secret.retiredKeys.length,
    0,
  );
  lines.push(
    `Retired settings/secrets keys (values never decrypted or printed): ${retiredStoredKeys}`,
  );
  for (const secret of plan.snapshot.secrets) {
    lines.push(
      `- path=${secret.path} retired_keys=${secret.retiredKeys.length} preserved_keys=${Object.keys(secret.values).length - secret.retiredKeys.length}`,
    );
  }
  if (plan.snapshot.env !== undefined) {
    lines.push(
      `Legacy .env: path=${plan.snapshot.env.path} retired_keys=${plan.snapshot.env.retiredCount}`,
    );
  } else {
    lines.push("Legacy .env: not supplied; none inspected or changed");
  }
  lines.push(`SQLite files inspected: ${sqlite.length}`);
  for (const database of sqlite) {
    lines.push(
      `- path=${database.path} provider_accounts=${database.providerAccountsPresent ? "present" : "absent"} count=${database.providerAccountsCount}`,
    );
  }
  if (plan.decisions !== undefined) {
    lines.push(
      `Decision preview: model_files_kept=${plan.counts.kept} model_files_replaced=${plan.counts.replaced} model_files_retired=${plan.counts.retired} fallbacks_removed=${plan.counts.fallbacksRemoved} retired_env_keys=${plan.counts.envKeysRemoved}`,
    );
  }
  lines.push("No automatic or paid-provider substitutions are suggested.");
  return lines.join("\n");
}

export function runCli(argv: string[], io: Io = consoleIo): number {
  try {
    const { command, options, help } = parseArguments(argv);
    if (help || command === "help") {
      io.log(USAGE);
      return 0;
    }
    if (command === "plan") {
      const snapshot = scanSources(sourceOptions(options));
      const decisionPath = options.get("decisions");
      const decisions =
        decisionPath === undefined ? undefined : loadDecisions(decisionPath, snapshot);
      const plan = buildMigrationPlan(snapshot, decisions);
      const sqlite = snapshot.storageDir === undefined ? [] : inspectStorage(snapshot.storageDir);
      io.log(formatPlan(plan, sqlite));
      const output = options.get("output");
      if (output !== undefined) {
        writeJsonAtomic(output, makeDecisionTemplate(plan), false);
        io.log(`Decision template written (action:null placeholders must be edited): ${output}`);
      }
      return 0;
    }
    if (command === "prepare") {
      const result = prepareMigration({
        ...sourceOptions(options),
        storageDir: required(options, "storage-dir"),
        backupDir: required(options, "backup-dir"),
        decisions: required(options, "decisions"),
        confirm: required(options, "confirm"),
      });
      io.log(
        [
          "Prepare complete; provider_accounts was not dropped.",
          `Backup: ${result.backup.path}`,
          `Redacted manifest: ${result.backup.manifestPath}`,
          `Backup files: ${result.backup.files}; SQLite snapshots: ${result.backup.sqliteFiles}`,
          `Retired provider files: ${result.providerFilesRetired}`,
          `Model files kept: ${result.plan.counts.kept}; replaced: ${result.plan.counts.replaced}; retired: ${result.plan.counts.retired}`,
          `Fallback references removed: ${result.plan.counts.fallbacksRemoved}`,
          `Retired env keys removed: ${result.plan.counts.envKeysRemoved}; official credentials preserved`,
          `Changed files: ${result.changedFiles}`,
        ].join("\n"),
      );
      return 0;
    }
    if (command === "finalize") {
      const result = finalizeMigration({
        dataDir: required(options, "data-dir"),
        storageDir: required(options, "storage-dir"),
        backupDir: required(options, "backup-dir"),
        confirm: required(options, "confirm"),
      });
      const dropped = result.databases.filter((database) => database.dropped).length;
      io.log(
        [
          "Finalize complete.",
          `Backup: ${result.backup.path}`,
          `Redacted manifest: ${result.backup.manifestPath}`,
          `SQLite files processed: ${result.databases.length}; provider_accounts tables dropped: ${dropped}`,
          "Redacted manual-cleanup checklist (after new-service validation):",
          "- Review and remove retired Codex/ChatGPT consumer credentials from external stores; paths were not inspected or touched.",
          "- Review and remove retired SuperGrok/Prism/Kimi-web/DeepSeek-web/OpenCode consumer credentials externally; paths were not inspected or touched.",
          "- Retain official DEEPSEEK_API_KEY/KIMI_API_KEY and other unrelated credentials.",
          "- Securely retain or dispose of backups only according to operator policy; no backup was deleted.",
        ].join("\n"),
      );
      return 0;
    }
    throw new MigrationError(`Unsupported command '${command}'`);
  } catch (error) {
    if (error instanceof MigrationError) io.error(`Error: ${error.message}`);
    else
      io.error("Error: migration failed; low-level details suppressed to avoid exposing secrets");
    return 1;
  }
}

if (import.meta.main) process.exitCode = runCli(process.argv.slice(2));
