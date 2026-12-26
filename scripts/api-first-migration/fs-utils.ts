import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  linkSync,
  constants as fsConstants,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { fail } from "./errors.ts";

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireDirectory(path: string, label: string): string {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    fail(`${label} is not an existing directory: ${path}`);
  }
  if (!stat.isDirectory()) fail(`${label} is not a directory: ${path}`);
  return canonicalExisting(path);
}

export function requireRegularFile(path: string, label: string): string {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    fail(`${label} is not an existing regular file: ${path}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail(`${label} is not an existing regular file: ${path}`);
  }
  return canonicalExisting(path);
}

export function canonicalExisting(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    fail(`Cannot resolve path: ${path}`);
  }
}

/** Resolve a not-yet-created path through its existing, real parent. */
export function canonicalNewPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) fail(`Refusing to overwrite existing path: ${absolute}`);
  const parent = dirname(absolute);
  const realParent = requireDirectory(parent, "Destination parent");
  if (basename(absolute).length === 0) fail(`Invalid destination path: ${absolute}`);
  return join(realParent, basename(absolute));
}

export function isPathInside(path: string, possibleAncestor: string): boolean {
  const rel = relative(possibleAncestor, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function pathsOverlap(a: string, b: string): boolean {
  return isPathInside(a, b) || isPathInside(b, a);
}

export function readJsonObject(path: string): JsonObject {
  requireRegularFile(path, "JSON file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`Malformed JSON (contents suppressed): ${path}`);
  }
  if (!isJsonObject(parsed)) fail(`Expected a JSON object: ${path}`);
  return parsed;
}

export function listJsonFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail(`Expected a real config directory: ${directory}`);
  }
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    fail(`Cannot read config directory: ${directory}`);
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    const path = join(directory, entry.name);
    const entryStat = lstatSync(path);
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      fail(`Config JSON must be a regular file, not a link/other type: ${path}`);
    }
    files.push(path);
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function fsyncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    fail(`Cannot sync directory: ${path}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Permission bits of an existing regular file, or undefined when absent. */
export function fileMode(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  return lstatSync(path).mode & 0o777;
}

/**
 * Atomic same-filesystem write with fsync. When `mode` is omitted, an existing
 * file keeps its permission bits and a new file is created 0600.
 */
export function atomicWriteFile(
  path: string,
  data: string | Uint8Array,
  requestedMode?: number,
  options: { overwrite?: boolean } = {},
): void {
  const overwrite = options.overwrite ?? true;
  const parent = dirname(path);
  requireDirectory(parent, "Write parent");
  let existingMode: number | undefined;
  if (existsSync(path)) {
    if (!overwrite) fail(`Refusing to overwrite existing file: ${path}`);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      fail(`Refusing to replace non-regular file: ${path}`);
    }
    existingMode = stat.mode & 0o777;
  }
  const mode = requestedMode ?? existingMode ?? 0o600;
  const temporary = join(parent, `.${basename(path)}.api-first-${process.pid}-${randomUUID()}.tmp`);
  let fd: number | undefined;
  let linked = false;
  try {
    fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, mode);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(temporary, mode);
    if (overwrite) {
      renameSync(temporary, path);
    } else {
      // Hard-linking a fully synced inode is an atomic no-clobber publish.
      linkSync(temporary, path);
      linked = true;
      unlinkSync(temporary);
    }
    fsyncDirectory(parent);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the safe, path-only error below.
      }
    }
    try {
      if (!linked && existsSync(temporary)) unlinkSync(temporary);
    } catch {
      // The temporary name contains no user data and remains mode-restricted.
    }
    if (error instanceof Error && error.message.startsWith("Cannot sync directory:")) throw error;
    fail(`Atomic write failed (contents suppressed): ${path}`);
  }
}

export function writeJsonAtomic(path: string, value: unknown, overwrite = true): void {
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, undefined, { overwrite });
}

export function unlinkRegularFile(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`Refusing to unlink non-regular file: ${path}`);
  try {
    unlinkSync(path);
    fsyncDirectory(dirname(path));
  } catch {
    fail(`Cannot remove retired file: ${path}`);
  }
}

export function createFreshDirectory(path: string): string {
  const destination = canonicalNewPath(path);
  try {
    mkdirSync(destination, { mode: 0o700 });
    chmodSync(destination, 0o700);
    fsyncDirectory(dirname(destination));
  } catch {
    fail(`Cannot create fresh mode-0700 directory: ${destination}`);
  }
  return destination;
}

export function createPrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  } catch {
    fail(`Cannot create private backup directory: ${path}`);
  }
}

export function copyRegularFileExclusive(source: string, destination: string): number {
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink())
    fail(`Backup source is not a regular file: ${source}`);
  try {
    copyFileSync(source, destination, fsConstants.COPYFILE_EXCL);
    chmodSync(destination, 0o600);
    const fd = openSync(destination, fsConstants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Report what actually landed on disk, not the pre-copy source size.
    return statSync(destination).size;
  } catch {
    fail(`Backup copy failed: ${source} -> ${destination}`);
  }
}

export function readRegularFile(path: string): Buffer {
  requireRegularFile(path, "File");
  try {
    return readFileSync(path);
  } catch {
    fail(`Cannot read file (contents suppressed): ${path}`);
  }
}
