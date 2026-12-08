import { readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** LSP FileChangeType. */
export const CREATED = 1;
export const CHANGED = 2;
export const DELETED = 3;

export interface WatchedFileChange {
  readonly uri: string;
  readonly type: 1 | 2 | 3;
}

const IGNORED_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "bin",
  "obj",
  "target",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  ".venv",
  "__pycache__",
  ".tmp",
]);

const IGNORED_SUFFIXES = ["~", ".swp", ".swo", ".tmp", ".lock", ".log", ".pid"];

/**
 * Changes made outside the tool calls (scripts, git, formatters) still reach
 * the servers.
 *
 * One `fs.watch` per directory, over the pruned tree only: dependencies,
 * build output and VCS directories are never watched. A recursive watch would
 * consume one inotify watch per directory of the whole tree (tens of thousands
 * in a monorepo), exhaust the user's inotify budget (ENOSPC) and take the
 * watcher down for good; a per-directory watch keeps the cost proportional to
 * the source tree and degrades one subtree at a time instead.
 *
 * `start()` snapshots the tree first (files and mtimes). The descent then
 * announces every file that is not in the snapshot, and re-checks the snapshot
 * files of each directory once its watch exists: a directory created right
 * after `start()`, and files created, changed or removed between the snapshot
 * and the watch, are all reported — the window is closed in both directions.
 */
export class ProjectWatcher {
  readonly #root: string;
  readonly #onChange: (changes: WatchedFileChange[]) => void;
  readonly #log: (message: string) => void;
  readonly #debounceMs: number;
  readonly #pending = new Set<string>();
  readonly #seen = new Set<string>();
  readonly #baseline = new Map<string, Map<string, number>>();
  readonly #watched = new Map<string, FSWatcher>();
  readonly #directories = new Set<string>();
  readonly #failureLogged = new Set<string>();
  #started = false;
  #timer?: ReturnType<typeof setTimeout>;
  #flushing = false;

  constructor(
    root: string,
    onChange: (changes: WatchedFileChange[]) => void,
    log: (message: string) => void,
    debounceMs = 250,
  ) {
    this.#root = root;
    this.#onChange = onChange;
    this.#log = log;
    this.#debounceMs = debounceMs;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#snapshot();
    void this.#watchDirectory(this.#root).catch(() => undefined);
    this.#log(`watching ${this.#root}`);
  }

  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const watcher of this.#watched.values()) watcher.close();
    this.#watched.clear();
    this.#directories.clear();
    this.#baseline.clear();
    this.#pending.clear();
    this.#seen.clear();
    this.#started = false;
  }

  /**
   * The files the pruned tree holds when the watcher starts, with their mtimes.
   * The snapshot mtimes are the reference for the startup re-check: comparing
   * them with a `Date.now()` stamp would be unreliable, because filesystem
   * timestamps and the process clock can be skewed by a few milliseconds.
   */
  #snapshot(): void {
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const files = new Map<string, number>();
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const file = join(dir, entry.name);
        if (entry.isFile()) {
          if (!ignored(this.#root, file)) {
            try {
              files.set(file, statSync(file).mtimeMs);
            } catch {
              files.set(file, 0);
            }
          }
        } else if (entry.isDirectory() && !IGNORED_SEGMENTS.has(entry.name)) {
          walk(file);
        }
      }
      this.#baseline.set(dir, files);
    };
    walk(this.#root);
  }

  /**
   * Watch one directory and descend into its subdirectories. Symlinks are
   * never followed (the boundary rules resolve them elsewhere), ignored
   * segments are never watched. Files that are not in the startup snapshot are
   * queued for announcement, and the snapshot files of the directory are
   * re-checked once the watch exists, so changes made during the startup
   * window are reported too.
   */
  async #watchDirectory(dir: string): Promise<void> {
    if (this.#watched.has(dir)) return;
    try {
      const watcher = watch(dir, (_event, filename) => {
        if (!filename) return;
        const file = join(dir, String(filename));
        if (ignored(this.#root, file)) return;
        this.#pending.add(file);
        this.#schedule();
      });
      // The watched directory disappeared (or inotify ran out): lose this
      // subtree only. A delete event from the parent still announces its files.
      watcher.on("error", () => {
        this.#watched.delete(dir);
      });
      this.#watched.set(dir, watcher);
      this.#directories.add(dir);
    } catch (error) {
      this.#reportFailure(dir, error);
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let queued = false;
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (entry.isFile() && !entry.isSymbolicLink()) {
        if (!this.#baseline.get(dir)?.has(file) && !ignored(this.#root, file)) {
          this.#pending.add(file);
          queued = true;
        }
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (IGNORED_SEGMENTS.has(entry.name)) continue;
      await this.#watchDirectory(file);
    }
    // Re-check the snapshot files: one removed during the window, one changed
    // after the snapshot. The watch exists by now, so later changes fire events.
    const known = this.#baseline.get(dir);
    if (known) {
      for (const [file, mtime] of known) {
        if (ignored(this.#root, file)) continue;
        const info = await stat(file).then(
          (value) => value,
          () => undefined,
        );
        if (!info || info.mtimeMs !== mtime) {
          this.#pending.add(file);
          queued = true;
        }
      }
    }
    if (queued) this.#schedule();
  }

  /** Forget a removed directory: close its watches and list the files it held. */
  #forgetTree(dir: string): string[] {
    const prefix = dir + sep;
    const files = [...this.#seen].filter((file) => file.startsWith(prefix));
    for (const file of files) this.#seen.delete(file);
    for (const [watched, watcher] of this.#watched) {
      if (watched === dir || watched.startsWith(prefix)) {
        watcher.close();
        this.#watched.delete(watched);
        this.#directories.delete(watched);
      }
    }
    this.#directories.delete(dir);
    for (const removed of [...this.#baseline.keys()]) {
      if (removed === dir || removed.startsWith(prefix)) this.#baseline.delete(removed);
    }
    return files;
  }

  #reportFailure(dir: string, error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    if (this.#failureLogged.has(code)) return;
    this.#failureLogged.add(code);
    this.#log(`watcher degraded: cannot watch ${dir}: ${message(error)}`);
  }

  #schedule(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#flush();
    }, this.#debounceMs);
  }

  #flush(): void {
    if (this.#flushing) {
      this.#schedule();
      return;
    }
    if (this.#pending.size === 0) return;
    const pending = [...this.#pending];
    this.#pending.clear();
    this.#flushing = true;
    void this.#resolve(pending).finally(() => {
      this.#flushing = false;
      // A descent may have queued files while the flush was running.
      if (this.#pending.size > 0) this.#schedule();
    });
  }

  async #resolve(pending: string[]): Promise<void> {
    const changes: WatchedFileChange[] = [];
    for (const file of pending) {
      const kind = await stat(file).then(
        (value) => (value.isDirectory() ? "directory" : value.isFile() ? "file" : "gone"),
        () => "gone" as const,
      );
      if (kind === "directory") {
        // A directory created after start: watch it; its files are announced
        // by the descent (they are not in the startup snapshot).
        if (!this.#directories.has(file) && !ignored(this.#root, file)) {
          this.#directories.add(file);
          await this.#watchDirectory(file);
        }
        continue;
      }
      if (kind === "gone") {
        // A whole directory was removed: inotify dropped the watches of its
        // files with it, so they get no events of their own.
        if (this.#directories.has(file) || [...this.#directories].some((d) => d.startsWith(file + sep))) {
          for (const removed of this.#forgetTree(file)) {
            changes.push({ uri: pathToFileURL(removed).href, type: DELETED });
          }
          continue;
        }
        this.#seen.delete(file);
        changes.push({ uri: pathToFileURL(file).href, type: DELETED });
        continue;
      }
      const type = this.#seen.has(file) ? CHANGED : CREATED;
      this.#seen.add(file);
      changes.push({ uri: pathToFileURL(file).href, type });
    }
    if (changes.length > 0) this.#onChange(changes);
  }
}

/** Paths the watcher never reports: dependencies, build output and editor noise. */
export function ignored(root: string, file: string): boolean {
  const rel = relative(root, file);
  if (!rel || rel.startsWith("..")) return true;
  const segments = rel.split(sep);
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) return true;
  const name = segments[segments.length - 1] ?? "";
  return name === ".DS_Store" || IGNORED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}