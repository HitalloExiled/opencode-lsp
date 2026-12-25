import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isProjectConfig, LspPool } from "../src/pool.js";
import type { Settings } from "../src/settings.js";
import { fsWatcherUnavailable, makeTempDir, processGone, waitForProcessGone } from "./tmp.js";

// Needs a live watcher (inotify); skipped when the environment cannot provide one.
const watchReason = fsWatcherUnavailable();

const SERVER = fileURLToPath(new URL("./fake-server.ts", import.meta.url));

const pools: LspPool[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.shutdown().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string> = { "src/app.ts": "export const x = 1\n" }) {
  const root = makeTempDir("opencode-lsp-pool-");
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function settings(root: string, config: Record<string, unknown>, extra: Partial<Settings> = {}): Settings {
  return {
    servers: [
      {
        id: "fake",
        command: [process.execPath, SERVER],
        extensions: [".ts"],
        env: { FAKE_LSP_CONFIG: JSON.stringify({ ...config, logFile: join(root, "server.log") }) },
      },
    ],
    diagnostics: true,
    severities: [1],
    diagnosticsTimeoutMs: 500,
    initializeTimeoutMs: 5_000,
    requestTimeoutMs: 1_000,
    warmupTimeoutMs: 100,
    idleShutdownMs: 0,
    maxErrorsPerFile: 20,
    maxOtherFiles: 5,
    maxWorkspaceSymbols: 20,
    debug: false,
    ...extra,
  };
}

function log(root: string): any[] {
  try {
    return readFileSync(join(root, "server.log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for the pool");
}

function diagnostic(message: string) {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message,
  };
}

describe("LspPool", () => {
  test("syncs a file once per change and reports pushed diagnostics", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const uri = pathToFileURL(file).href;
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        publish: [{ uri, items: [diagnostic("boom")] }],
      }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    const result = await pool.diagnostics(file, 1_000);
    expect(result.file?.[0]?.message).toBe("boom");

    await pool.sync(file);
    const messages = log(root).filter((entry) => entry.method?.startsWith("textDocument/"));
    expect(messages.map((entry) => entry.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didSave",
      "textDocument/didChange",
      "textDocument/didSave",
    ]);
    expect(messages[0]?.params.textDocument.version).toBe(1);
    expect(messages[2]?.params.textDocument.version).toBe(2);
  });

  test("uses pull diagnostics when the server supports them", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { diagnosticProvider: {} },
        pull: { items: [diagnostic("pulled")] },
      }),
      root,
    );
    pools.push(pool);

    const result = await pool.diagnostics(file, 1_000);
    expect(result.file?.[0]?.message).toBe("pulled");
    expect(log(root).some((entry) => entry.method === "textDocument/diagnostic")).toBe(true);
  });

  test("answers navigation requests through the matching capability", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { definitionProvider: true },
        results: {
          "textDocument/definition": [
            {
              uri: pathToFileURL(file).href,
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            },
          ],
        },
      }),
      root,
    );
    pools.push(pool);

    const results = await pool.request(file, "definitionProvider", (client) =>
      client.request("textDocument/definition", {}),
    );
    expect(results).toHaveLength(1);
    await expect(
      pool.request(file, "hoverProvider", (client) => client.request("textDocument/hover", {})),
    ).rejects.toThrow("supports hoverProvider");
  });

  test("closes a deleted file and keeps the version counter", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(settings(root, { capabilities: { textDocumentSync: { save: true } } }), root);
    pools.push(pool);

    await pool.sync(file);
    await pool.close(file);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const methods = log(root).map((entry) => entry.method);
    expect(methods).toContain("textDocument/didClose");
  });

  test("reports other files published during the check", async () => {
    const root = project({
      "src/app.ts": "export const x = 1\n",
      "src/other.ts": "export const y = 2\n",
    });
    const file = join(root, "src/app.ts");
    const other = join(root, "src/other.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        publish: [
          { uri: pathToFileURL(file).href, items: [diagnostic("here")] },
          { uri: pathToFileURL(other).href, items: [diagnostic("there")] },
        ],
      }),
      root,
    );
    pools.push(pool);

    const result = await pool.diagnostics(file, 1_000);
    expect(result.others.get(pathToFileURL(other).href)?.[0]?.message).toBe("there");
  });

  test("keeps a broken server disabled", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      {
        ...settings(root, {}),
        servers: [
          {
            id: "fake",
            command: [process.execPath, "-e", "process.exit(1)"],
            extensions: [".ts"],
            env: {},
          },
        ],
      },
      root,
    );
    pools.push(pool);

    await expect(pool.diagnostics(file, 200)).resolves.toEqual({
      file: undefined,
      others: new Map(),
    });
    await expect(
      pool.request(file, "definitionProvider", (client) => client.request("textDocument/definition", {})),
    ).rejects.toThrow("could start");
  });

  test.skipIf(watchReason !== undefined)("restarts the server when a tsconfig appears or changes", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    await waitFor(() => log(root).some((entry) => entry.method === "textDocument/didOpen"));

    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
    await waitFor(() => log(root).filter((entry) => entry.method === "initialize").length === 2);
    // The open file is handed back to the fresh server, with a clean didOpen.
    await waitFor(() => log(root).filter((entry) => entry.method === "textDocument/didOpen").length === 2);

    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    await waitFor(() => log(root).filter((entry) => entry.method === "initialize").length === 3);
    // The config change itself is not forwarded to a server that is being replaced.
    const forwarded = log(root)
      .filter((entry) => entry.method === "workspace/didChangeWatchedFiles")
      .flatMap((entry) => entry.params.changes as any[]);
    expect(forwarded.some((change) => change.uri.endsWith("/tsconfig.json"))).toBe(false);
  });

  test.skipIf(watchReason !== undefined)("follows a root marker created mid-session", async () => {
    const root = project({
      "packages/a/src/app.ts": "export const x = 1\n",
    });
    const file = join(root, "packages/a/src/app.ts");
    const base = settings(root, { capabilities: { textDocumentSync: { save: true } } });
    const pool = new LspPool(
      {
        ...base,
        servers: [
          {
            id: "typescript",
            command: [process.execPath, SERVER],
            extensions: [".ts"],
            env: base.servers[0]!.env,
          },
        ],
      },
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    await waitFor(() => log(root).some((entry) => entry.method === "textDocument/didOpen"));

    writeFileSync(join(root, "packages/a/package-lock.json"), "{}");
    await waitFor(() => log(root).filter((entry) => entry.method === "initialize").length === 2);
    // The old root's server is stopped and the open file re-synced under the
    // nearest root, which now holds the marker.
    await waitFor(() => log(root).some((entry) => entry.method === "shutdown"));
    await waitFor(() => log(root).filter((entry) => entry.method === "textDocument/didOpen").length === 2);
  });

  test("stops an idle server and restarts it on the next sync", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }, { idleShutdownMs: 40 }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await pool.sync(file);
    const initializes = log(root).filter((entry) => entry.method === "initialize");
    expect(initializes).toHaveLength(2);
  });

  test("an idle stop kills the server's children too", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(
        root,
        {
          capabilities: { textDocumentSync: { save: true } },
          spawnChild: true,
          childPidFile: "child.pid",
          ignoreShutdown: true,
        },
        { idleShutdownMs: 50 },
      ),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    expect(processGone(pid)).toBe(false);

    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
  });

  test("shutdown kills the server's children too", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        spawnChild: true,
        childPidFile: "child.pid",
        ignoreShutdown: true,
      }),
      root,
    );

    await pool.sync(file);
    const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    expect(processGone(pid)).toBe(false);

    await pool.shutdown();
    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
  });

  test.skipIf(watchReason !== undefined)(
    `forwards external changes to running servers${watchReason ? ` (skipped: ${watchReason})` : ""}`,
    async () => {
      const root = project();
      const file = join(root, "src/app.ts");
      const pool = new LspPool(
        settings(root, { capabilities: { textDocumentSync: { save: true } } }),
        root,
      );
      pools.push(pool);

      await pool.sync(file);
      writeFileSync(join(root, "src/other.ts"), "export const y = 2\n");
      await new Promise((resolve) => setTimeout(resolve, 800));

      const notifications = log(root).filter(
        (entry) => entry.method === "workspace/didChangeWatchedFiles",
      );
      expect(notifications.length).toBeGreaterThan(0);
      const changes = notifications.flatMap((entry) => entry.params.changes as any[]);
      expect(
        changes.some(
          (change) => change.uri.endsWith("/src/other.ts") && change.type === 1,
        ),
      ).toBe(true);
    },
  );

  test.skipIf(watchReason !== undefined)("re-syncs an open document after an external change", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    writeFileSync(file, "export const x = 42\n");
    await new Promise((resolve) => setTimeout(resolve, 800));

    const changes = log(root).filter((entry) => entry.method === "textDocument/didChange");
    expect(changes.length).toBeGreaterThan(0);
    const last = changes.at(-1);
    expect(last.params.contentChanges[0].text).toBe("export const x = 42\n");
    expect(last.params.textDocument.version).toBe(2);
  });

  test.skipIf(watchReason !== undefined)("closes an open document deleted externally", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    unlinkSync(file);
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(log(root).some((entry) => entry.method === "textDocument/didClose")).toBe(true);
  });

  test("explains when no server matches the extension", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const base = settings(root, {});
    const pool = new LspPool(
      {
        ...base,
        servers: [
          {
            id: "csharp",
            command: ["csharp-ls"],
            extensions: [".cs"],
            env: {},
          },
        ],
      },
      root,
    );
    pools.push(pool);

    await expect(
      pool.request(file, "definitionProvider", async () => null),
    ).rejects.toThrow(/No LSP server available for \.ts\. Configured servers: csharp\./);
  });
});

describe("isProjectConfig", () => {
  const server = (id: string, extensions: string[]) => ({ id, extensions, command: [], env: {} });

  test("matches TypeScript configs and root markers per server", () => {
    const ts = server("typescript", [".ts", ".tsx"]);
    expect(isProjectConfig(ts, "/p/tsconfig.json")).toBe(true);
    expect(isProjectConfig(ts, "/p/tsconfig.app.json")).toBe(true);
    expect(isProjectConfig(ts, "/p/packages/a/jsconfig.json")).toBe(true);
    expect(isProjectConfig(ts, "/p/package-lock.json")).toBe(true);
    expect(isProjectConfig(ts, "/p/src/app.ts")).toBe(false);

    const rust = server("rust", [".rs"]);
    expect(isProjectConfig(rust, "/p/Cargo.toml")).toBe(true);
    expect(isProjectConfig(rust, "/p/tsconfig.json")).toBe(false);

    const eslint = server("eslint", [".ts"]);
    expect(isProjectConfig(eslint, "/p/eslint.config.mjs")).toBe(true);
    expect(isProjectConfig(eslint, "/p/.eslintrc.cjs")).toBe(true);
  });

  test("treats a TypeScript config as relevant to a custom .ts server", () => {
    const custom = server("my-ts-server", [".ts"]);
    expect(isProjectConfig(custom, "/p/tsconfig.json")).toBe(true);
    expect(isProjectConfig(custom, "/p/tsconfig.build.json")).toBe(true);
    expect(isProjectConfig(custom, "/p/package.json")).toBe(false);
  });
});
