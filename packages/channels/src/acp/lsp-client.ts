import { spawn, type ChildProcess } from "node:child_process";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Unsubscribe } from "@harness/core";
import {
  PathGuardError,
  classifyPath,
  type PathGuardOptions,
} from "@harness/sandbox";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: 1 | 2 | 3 | 4;
  code?: number | string;
  source?: string;
  message: string;
}

export interface LspInitializeParams {
  rootUri: string | null;
  processId?: number | null;
  capabilities?: Record<string, unknown>;
}

export interface LspInitializeResult {
  capabilities: Record<string, unknown>;
  serverInfo?: {
    name: string;
    version?: string;
  };
}

export interface LspDidOpenParams {
  uri: string;
  languageId: string;
  version: number;
  text: string;
}

export interface LspContentChangeEvent {
  text: string;
  range?: LspRange;
  rangeLength?: number;
}

export type LspDidChangeParams =
  | {
      uri: string;
      version: number;
      text: string;
      contentChanges?: never;
    }
  | {
      uri: string;
      version: number;
      contentChanges: LspContentChangeEvent[];
      text?: never;
    };

export type LspFileChangeType = 1 | 2 | 3;

export interface LspFileChangeEvent {
  uri: string;
  type: LspFileChangeType;
}

export interface LspClientOptions {
  /** Injectable readable stream from the LSP server (used in tests or custom transports). */
  input?: NodeJS.ReadableStream;
  /** Injectable writable stream to the LSP server (used in tests or custom transports). */
  output?: NodeJS.WritableStream;
  /** Optional command to spawn an LSP server over stdio if `input`/`output` are omitted. */
  command?: string;
  /** Arguments for `command`. */
  args?: string[];
  /** Working directory for spawned LSP server (and default PathGuard root). */
  cwd?: string;
  /** Explicit workspace directory for PathGuard containment checks. */
  workspaceDir?: string;
  /** Custom PathGuard options. */
  pathGuardOptions?: PathGuardOptions;
  /** Enforce PathGuard checks on document operations (default: true). */
  enforcePathGuard?: boolean;
  /** Request timeout in milliseconds (default: 15000). */
  requestTimeoutMs?: number;
  /** Maximum stdio receive buffer size in bytes (default: 16 MiB). */
  maxBufferBytes?: number;
}

export type DiagnosticsListener = (
  uri: string,
  diagnostics: LspDiagnostic[],
  version?: number,
) => void;

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;

function uriToFsPath(uriOrPath: string): string {
  if (uriOrPath.startsWith("file://")) {
    try {
      return fileURLToPath(uriOrPath);
    } catch {
      return uriOrPath.slice("file://".length);
    }
  }
  return uriOrPath;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const SEVERITY_LABELS: Record<number, string> = {
  1: "error",
  2: "warning",
  3: "info",
  4: "hint",
};

/**
 * Lightweight LSP stdio JSON-RPC 2.0 client using `Content-Length` framing.
 * Supports `initialize`, `textDocument/didOpen`, `textDocument/didChange`
 * (full-text and incremental `syncKind: 2`), `textDocument/didSave`,
 * `textDocument/didClose`, `workspace/didChangeWatchedFiles`, and collects
 * `textDocument/publishDiagnostics`.
 */
export class LspClient {
  private input: NodeJS.ReadableStream | null;
  private output: NodeJS.WritableStream | null;
  private readonly command?: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private workspaceDir?: string;
  private readonly pathGuardOptions?: PathGuardOptions;
  private readonly enforcePathGuard: boolean;
  private readonly requestTimeoutMs: number;
  private readonly maxBufferBytes: number;

  private child: ChildProcess | null = null;
  private spawnError: Error | null = null;
  private started = false;
  private closed = false;
  private nextId = 1;
  private buffer = Buffer.alloc(0);

  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnostics = new Map<string, LspDiagnostic[]>();
  private readonly diagnosticVersions = new Map<string, number | undefined>();
  private readonly documentVersions = new Map<string, number>();
  private readonly listeners = new Set<DiagnosticsListener>();
  private onDataHandler: ((chunk: Buffer | string) => void) | null = null;
  private onCloseHandler: (() => void) | null = null;
  private onChildErrorHandler: ((err: Error) => void) | null = null;

  constructor(options: LspClientOptions = {}) {
    this.input = options.input ?? null;
    this.output = options.output ?? null;
    this.command = options.command;
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.workspaceDir = options.workspaceDir ?? options.cwd;
    this.pathGuardOptions = options.pathGuardOptions;
    this.enforcePathGuard = options.enforcePathGuard ?? true;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.maxBufferBytes = Math.max(
      1024,
      options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
    );
  }

  private assertPathAllowed(uriOrPath: string, action: "read" | "write" = "read"): void {
    if (!this.enforcePathGuard) return;
    const fsPath = uriToFsPath(uriOrPath);
    const baseDir = this.workspaceDir ?? dirname(resolve(fsPath));
    const check = classifyPath(fsPath, baseDir, this.pathGuardOptions);
    if (
      check.zone === "protected" ||
      (this.workspaceDir !== undefined && check.zone === "outside_workspace")
    ) {
      throw new PathGuardError(check, action);
    }
  }

  /** Attaches to the configured stdio streams or spawns the language server process. */
  start(): void {
    if (this.started || this.closed) return;

    if (!this.input || !this.output) {
      if (!this.command) {
        throw new Error(
          "LspClient requires either (input & output) streams or a command to spawn",
        );
      }
      this.spawnError = null;
      try {
        this.child = spawn(this.command, this.args, {
          cwd: this.cwd,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        const spawnErr = err instanceof Error ? err : new Error(String(err));
        this.spawnError = spawnErr;
        this.failAllPending(spawnErr);
        return;
      }

      this.child.stderr?.resume();
      this.onChildErrorHandler = (err: Error) => {
        this.spawnError = err;
        this.failAllPending(err);
      };
      (this.child as unknown as NodeJS.EventEmitter).on("error", this.onChildErrorHandler);
      this.child.stdin?.on("error", this.onChildErrorHandler);

      this.input = this.child.stdout;
      this.output = this.child.stdin;
    }

    this.started = true;

    this.onDataHandler = (chunk: Buffer | string) => {
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (this.buffer.byteLength + buf.byteLength > this.maxBufferBytes) {
        this.buffer = Buffer.alloc(0);
        this.failAllPending(
          new Error(
            `LSP receive buffer exceeded maximum size (${this.maxBufferBytes} bytes)`,
          ),
        );
        return;
      }
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer();
    };

    this.onCloseHandler = () => {
      this.failAllPending(this.spawnError ?? new Error("LSP transport closed"));
    };

    this.input!.on("data", this.onDataHandler);
    this.input!.on("close", this.onCloseHandler);
    this.input!.on("end", this.onCloseHandler);
    if (this.child) {
      (this.child as unknown as NodeJS.EventEmitter).on("close", this.onCloseHandler);
    }
  }

  /** Sends LSP `initialize` request and follows up with the `initialized` notification. */
  async initialize(params: LspInitializeParams): Promise<LspInitializeResult> {
    if (!this.workspaceDir && params.rootUri?.startsWith("file://")) {
      this.workspaceDir = uriToFsPath(params.rootUri);
    }
    if (!this.started) {
      this.start();
    }
    const result = (await this.sendRequest("initialize", {
      processId: params.processId ?? process.pid,
      rootUri: params.rootUri,
      capabilities: params.capabilities ?? {
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: {},
        },
      },
    })) as LspInitializeResult;

    this.sendNotification("initialized", {});
    return result;
  }

  /** Notifies the language server that a document was opened. */
  didOpen(params: LspDidOpenParams): void {
    this.assertPathAllowed(params.uri, "read");
    this.documentVersions.set(params.uri, params.version);
    this.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri: params.uri,
        languageId: params.languageId,
        version: params.version,
        text: params.text,
      },
    });
  }

  /** Notifies the language server of full-text or incremental (`syncKind: 2`) document changes. */
  didChange(params: LspDidChangeParams): void {
    this.assertPathAllowed(params.uri, "read");
    this.documentVersions.set(params.uri, params.version);
    const contentChanges: LspContentChangeEvent[] =
      params.contentChanges !== undefined
        ? params.contentChanges
        : [{ text: params.text }];
    this.sendNotification("textDocument/didChange", {
      textDocument: {
        uri: params.uri,
        version: params.version,
      },
      contentChanges,
    });
  }

  /** Notifies the language server that a document was saved. */
  didSave(uri: string, text?: string): void {
    this.assertPathAllowed(uri, "read");
    this.sendNotification("textDocument/didSave", {
      textDocument: { uri },
      ...(text !== undefined ? { text } : {}),
    });
  }

  /** Notifies the language server about watched file creations, changes, or deletions. */
  didChangeWatchedFiles(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): void {
    for (const change of changes) {
      this.assertPathAllowed(change.uri, "read");
    }
    this.sendNotification("workspace/didChangeWatchedFiles", {
      changes,
    });
  }

  /** Notifies the language server that a document was closed. */
  didClose(uri: string): void {
    this.assertPathAllowed(uri, "read");
    this.sendNotification("textDocument/didClose", {
      textDocument: { uri },
    });
    this.diagnostics.delete(uri);
    this.diagnosticVersions.delete(uri);
    this.documentVersions.delete(uri);
  }

  /** Returns the latest document version sent via `didOpen` / `didChange` for `uri`. */
  getDocumentVersion(uri: string): number | undefined {
    return this.documentVersions.get(uri);
  }

  /** Returns the version associated with the latest diagnostics published for `uri` (if provided by the server). */
  getDiagnosticsVersion(uri: string): number | undefined {
    return this.diagnosticVersions.get(uri);
  }

  /** Subscribes to `textDocument/publishDiagnostics` updates. */
  onDiagnostics(listener: DiagnosticsListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Returns the latest diagnostics published for `uri`. */
  getDiagnostics(uri: string): LspDiagnostic[] {
    return [...(this.diagnostics.get(uri) ?? [])];
  }

  /** Returns a concise `line:col severity: message` summary of diagnostics for `uri`. */
  getDiagnosticsSummary(uri: string): string {
    const list = this.diagnostics.get(uri) ?? [];
    if (list.length === 0) return "";
    return list
      .map((diag) => {
        const line = diag.range.start.line + 1;
        const col = diag.range.start.character + 1;
        const severity = SEVERITY_LABELS[diag.severity ?? 1] ?? "error";
        return `${line}:${col} ${severity}: ${diag.message}`;
      })
      .join("\n");
  }

  /** Returns a snapshot of all collected diagnostics keyed by document URI. */
  getAllDiagnostics(): Record<string, LspDiagnostic[]> {
    const out: Record<string, LspDiagnostic[]> = {};
    for (const [uri, list] of this.diagnostics.entries()) {
      out[uri] = [...list];
    }
    return out;
  }

  /** Gracefully shuts down the language server (`shutdown` + `exit`) and closes streams. */
  async shutdown(): Promise<void> {
    if (this.closed) return;

    if (this.started && this.output) {
      try {
        await this.sendRequest("shutdown", null);
      } catch {
        // Ignore shutdown errors if server already exited
      }
      try {
        this.sendNotification("exit", null);
      } catch {
        // Ignore write errors on closing stream
      }
    }

    this.closed = true;
    this.started = false;

    if (this.input) {
      if (this.onDataHandler) this.input.off("data", this.onDataHandler);
      if (this.onCloseHandler) {
        this.input.off("close", this.onCloseHandler);
        this.input.off("end", this.onCloseHandler);
      }
    }

    this.failAllPending(new Error("LSP client shut down"));

    if (this.child) {
      const childEmitter = this.child as unknown as NodeJS.EventEmitter;
      if (this.onChildErrorHandler) {
        childEmitter.off("error", this.onChildErrorHandler);
        this.child.stdin?.off("error", this.onChildErrorHandler);
      }
      if (this.onCloseHandler) {
        childEmitter.off("close", this.onCloseHandler);
      }
      if (!this.child.killed) {
        this.child.kill();
      }
      this.child = null;
    }
    this.onChildErrorHandler = null;
  }

  sendRequest(method: string, params?: unknown): Promise<unknown> {
    if (this.spawnError) {
      return Promise.reject(this.spawnError);
    }
    if (!this.output || this.closed) {
      return Promise.reject(new Error("LSP client is not connected"));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  sendNotification(method: string, params?: unknown): void {
    if (!this.output || this.closed) return;
    this.writeFrame({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  private writeFrame(payload: Record<string, unknown>): void {
    if (!this.output) return;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(
      `Content-Length: ${body.byteLength}\r\n\r\n`,
      "utf8",
    );
    this.output.write(Buffer.concat([header, body]));
  }

  private drainBuffer(): void {
    while (true) {
      if (this.buffer.byteLength > this.maxBufferBytes) {
        this.buffer = Buffer.alloc(0);
        this.failAllPending(
          new Error(
            `LSP receive buffer exceeded maximum size (${this.maxBufferBytes} bytes)`,
          ),
        );
        break;
      }

      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (this.buffer.byteLength > MAX_HEADER_BYTES) {
          this.buffer = Buffer.alloc(0);
          this.failAllPending(
            new Error("LSP header exceeded maximum size without terminator"),
          );
        }
        break;
      }

      if (headerEnd > MAX_HEADER_BYTES) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        // Skip malformed header chunk to avoid infinite loop
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(match[1]!, 10);
      if (
        !Number.isFinite(contentLength) ||
        contentLength < 0 ||
        contentLength > this.maxBufferBytes
      ) {
        this.buffer = Buffer.alloc(0);
        this.failAllPending(
          new Error(
            `LSP frame Content-Length (${contentLength}) exceeds maxBufferBytes (${this.maxBufferBytes})`,
          ),
        );
        break;
      }

      const bodyStart = headerEnd + 4;
      if (this.buffer.byteLength < bodyStart + contentLength) {
        break;
      }

      const bodyText = this.buffer
        .subarray(bodyStart, bodyStart + contentLength)
        .toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + contentLength);

      try {
        const message = JSON.parse(bodyText) as Record<string, unknown>;
        this.handleMessage(message);
      } catch {
        // Ignore malformed JSON body
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    // Response to an outgoing request
    if (typeof msg.id === "number" && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject(
          new Error(
            typeof errObj.message === "string"
              ? errObj.message
              : "LSP request failed",
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification
    if (msg.method === "textDocument/publishDiagnostics") {
      const params = msg.params as
        | { uri?: unknown; version?: unknown; diagnostics?: unknown }
        | undefined;
      if (
        params &&
        typeof params.uri === "string" &&
        Array.isArray(params.diagnostics)
      ) {
        const version =
          typeof params.version === "number" && Number.isFinite(params.version)
            ? params.version
            : undefined;
        const currentDocVersion = this.documentVersions.get(params.uri);
        if (
          version !== undefined &&
          currentDocVersion !== undefined &&
          version < currentDocVersion
        ) {
          // Discard stale diagnostics published for an older document version
          return;
        }
        const list = params.diagnostics as LspDiagnostic[];
        this.diagnostics.set(params.uri, list);
        this.diagnosticVersions.set(params.uri, version);
        for (const listener of this.listeners) {
          try {
            listener(params.uri, [...list], version);
          } catch {
            // Isolate listener errors
          }
        }
      }
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(err);
    }
  }
}

export interface LspServerSpec {
  languageId: string;
  extensions: readonly string[];
  command: string;
  args: readonly string[];
}

export const DEFAULT_LSP_SERVER_SPECS: readonly LspServerSpec[] = [
  {
    languageId: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    command: "typescript-language-server",
    args: ["--stdio"],
  },
  {
    languageId: "python",
    extensions: [".py", ".pyi"],
    command: "pyright-langserver",
    args: ["--stdio"],
  },
  {
    languageId: "rust",
    extensions: [".rs"],
    command: "rust-analyzer",
    args: [],
  },
];

export interface FormattedLspDiagnostic {
  filePath: string;
  line: number;
  column: number;
  severity: number;
  message: string;
  code?: number | string;
  source?: string;
}

export interface PostEditDiagnosticsResult {
  available: boolean;
  languageId?: string;
  diagnostics: FormattedLspDiagnostic[];
  /** Concise `path:line:col message` lines (capped at `maxDiagnostics`, default 20). */
  formatted: string;
  /** Ready-to-append `<new_diagnostics>...</new_diagnostics>` block (empty string if no errors). */
  xmlBlock: string;
  timedOut: boolean;
}

export interface LazyLspManagerOptions {
  /** Override default language server specs (TypeScript, Python/Pyright, Rust). */
  specs?: readonly LspServerSpec[];
  /** Override binary lookup (`Bun.which` by default). */
  which?: (bin: string) => string | null;
  /** Optional custom `LspClient` factory (for deterministic unit tests). */
  createClient?: (spec: LspServerSpec, workspaceDir: string) => LspClient;
  /** Default diagnostics wait budget in ms (default: 750ms). */
  defaultDiagnosticsTimeoutMs?: number;
  /** Maximum error diagnostics returned per edit (default: 20). */
  defaultMaxDiagnostics?: number;
  /** Idle shutdown timeout in ms (default: 5 minutes). */
  idleTimeoutMs?: number;
  /** Optional PathGuard configuration for file inspections. */
  pathGuardOptions?: PathGuardOptions;
}

export function detectLspServerSpec(
  filePath: string,
  specs: readonly LspServerSpec[] = DEFAULT_LSP_SERVER_SPECS,
): LspServerSpec | null {
  const ext = extname(filePath).toLowerCase();
  if (!ext) return null;
  for (const spec of specs) {
    if (spec.extensions.includes(ext)) {
      return spec;
    }
  }
  return null;
}

interface ManagedLspEntry {
  client: LspClient;
  spec: LspServerSpec;
  workspaceDir: string;
  initPromise: Promise<void>;
  openedVersions: Map<string, number>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Lazy per-workspace / per-language LSP manager that auto-detects installed
 * language servers (`typescript-language-server`, `pyright-langserver`, `rust-analyzer`),
 * degrades cleanly to a zero-error no-op when a binary is missing, enforces a
 * bounded `750ms` post-edit diagnostics wait (`<= 20` errors), and shuts down idle servers.
 */
export class LazyLspManager {
  private readonly specs: readonly LspServerSpec[];
  private readonly which: (bin: string) => string | null;
  private readonly createClient?: LazyLspManagerOptions["createClient"];
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxDiagnostics: number;
  private readonly idleTimeoutMs: number;
  private readonly pathGuardOptions?: PathGuardOptions;
  private readonly pool = new Map<string, ManagedLspEntry>();
  private readonly uriQueues = new Map<string, Promise<void>>();

  constructor(options: LazyLspManagerOptions = {}) {
    this.specs = options.specs ?? DEFAULT_LSP_SERVER_SPECS;
    this.which = options.which ?? ((bin) => Bun.which(bin));
    this.createClient = options.createClient;
    this.defaultTimeoutMs = options.defaultDiagnosticsTimeoutMs ?? 750;
    this.defaultMaxDiagnostics = options.defaultMaxDiagnostics ?? 20;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60 * 1000;
    this.pathGuardOptions = options.pathGuardOptions;
  }

  private enqueueUri<T>(uri: string, task: () => Promise<T>): Promise<T> {
    const prev = this.uriQueues.get(uri) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.uriQueues.set(uri, tail);
    void tail.finally(() => {
      if (this.uriQueues.get(uri) === tail) {
        this.uriQueues.delete(uri);
      }
    });
    return next;
  }

  get activeServerCount(): number {
    return this.pool.size;
  }

  private getPoolKey(workspaceDir: string, languageId: string): string {
    return `${resolve(workspaceDir)}::${languageId}`;
  }

  private touchIdle(key: string, entry: ManagedLspEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      this.pool.delete(key);
      void entry.client.shutdown();
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private async ensureClient(
    workspaceDir: string,
    spec: LspServerSpec,
  ): Promise<ManagedLspEntry | null> {
    const absWorkspace = resolve(workspaceDir);
    const key = this.getPoolKey(absWorkspace, spec.languageId);
    const existing = this.pool.get(key);
    if (existing) {
      this.touchIdle(key, existing);
      try {
        await existing.initPromise;
        return existing;
      } catch {
        this.pool.delete(key);
        return null;
      }
    }

    if (!this.createClient) {
      const resolvedBin = this.which(spec.command);
      if (!resolvedBin) {
        return null;
      }
    }

    const client = this.createClient
      ? this.createClient(spec, absWorkspace)
      : new LspClient({
          command: spec.command,
          args: [...spec.args],
          cwd: absWorkspace,
          workspaceDir: absWorkspace,
          pathGuardOptions: this.pathGuardOptions,
          requestTimeoutMs: 5_000,
        });

    const entry: ManagedLspEntry = {
      client,
      spec,
      workspaceDir: absWorkspace,
      openedVersions: new Map(),
      idleTimer: null,
      initPromise: (async () => {
        await client.initialize({
          rootUri: pathToFileURL(absWorkspace).toString(),
        });
      })(),
    };

    this.pool.set(key, entry);
    this.touchIdle(key, entry);

    try {
      await entry.initPromise;
      return entry;
    } catch {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      this.pool.delete(key);
      await client.shutdown().catch(() => {});
      return null;
    }
  }

  /**
   * Notifies the relevant language server of a file edit (`didOpen`/`didChange` + `didSave`)
   * and waits up to `timeoutMs` (default 750ms) for error-severity diagnostics (`<= 20`).
   * Gracefully returns an empty no-op result when no language server binary exists.
   */
  async notifyFileEditedAndCollectErrors(
    filePath: string,
    content: string,
    opts?: {
      workspaceDir?: string;
      timeoutMs?: number;
      maxDiagnostics?: number;
    },
  ): Promise<PostEditDiagnosticsResult> {
    const spec = detectLspServerSpec(filePath, this.specs);
    if (!spec) {
      return {
        available: false,
        diagnostics: [],
        formatted: "",
        xmlBlock: "",
        timedOut: false,
      };
    }

    const workspaceDir = resolve(opts?.workspaceDir ?? process.cwd());
    const pathCheck = classifyPath(filePath, workspaceDir, this.pathGuardOptions);
    if (pathCheck.zone !== "workspace") {
      throw new PathGuardError(pathCheck, "read");
    }
    const absFile = pathCheck.resolvedPath;
    const uri = pathToFileURL(absFile).toString();

    return this.enqueueUri(uri, async () => {
      const entry = await this.ensureClient(workspaceDir, spec);
      if (!entry) {
        return {
          available: false,
          languageId: spec.languageId,
          diagnostics: [],
          formatted: "",
          xmlBlock: "",
          timedOut: false,
        };
      }

      const timeoutMs = Math.max(10, opts?.timeoutMs ?? this.defaultTimeoutMs);
      const maxDiagnostics = Math.max(
        1,
        Math.min(100, opts?.maxDiagnostics ?? this.defaultMaxDiagnostics),
      );

      const clientVersion = entry.client.getDocumentVersion(uri);
      const trackedVersion = entry.openedVersions.get(uri);
      const prevVersion =
        trackedVersion !== undefined && clientVersion !== undefined
          ? Math.max(trackedVersion, clientVersion)
          : (trackedVersion ?? clientVersion);
      const targetVersion = prevVersion === undefined ? 1 : prevVersion + 1;
      entry.openedVersions.set(uri, targetVersion);

      let timedOut = false;
      let rawDiagnostics: LspDiagnostic[] = [];

      const waitForDiag = new Promise<LspDiagnostic[]>((resolveDiag) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsub = entry.client.onDiagnostics((diagUri, diags, diagVersion) => {
          if (diagUri !== uri || settled) return;
          if (diagVersion !== undefined && diagVersion !== targetVersion) {
            if (diagVersion < targetVersion) {
              return;
            }
          }
          settled = true;
          if (timer) clearTimeout(timer);
          unsub();
          resolveDiag(diags);
        });
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          timedOut = true;
          unsub();
          const cachedVersion = entry.client.getDiagnosticsVersion(uri);
          if (cachedVersion !== undefined && cachedVersion < targetVersion) {
            resolveDiag([]);
            return;
          }
          resolveDiag(entry.client.getDiagnostics(uri));
        }, timeoutMs);
        timer.unref?.();
      });

      if (prevVersion === undefined) {
        entry.client.didOpen({
          uri,
          languageId: spec.languageId,
          version: targetVersion,
          text: content,
        });
      } else {
        entry.client.didChange({
          uri,
          version: targetVersion,
          text: content,
        });
      }
      entry.client.didSave(uri, content);

      rawDiagnostics = await waitForDiag;

      const realWorkspaceDir = classifyPath(
        ".",
        workspaceDir,
        this.pathGuardOptions,
      ).resolvedPath;
      const relDisplay = relative(realWorkspaceDir, absFile) || absFile;
      const errorsOnly = rawDiagnostics
        .filter((d) => d.severity === undefined || d.severity === 1)
        .slice(0, maxDiagnostics)
        .map<FormattedLspDiagnostic>((d) => ({
          filePath: relDisplay,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity ?? 1,
          message: d.message,
          ...(d.code !== undefined ? { code: d.code } : {}),
          ...(d.source !== undefined ? { source: d.source } : {}),
        }));

      const formatted = errorsOnly
        .map((d) => `${d.filePath}:${d.line}:${d.column} ${d.message}`)
        .join("\n");
      const xmlBlock =
        formatted.length > 0
          ? `<new_diagnostics>\n${formatted}\n</new_diagnostics>`
          : "";

      return {
        available: true,
        languageId: spec.languageId,
        diagnostics: errorsOnly,
        formatted,
        xmlBlock,
        timedOut,
      };
    });
  }

  /** Returns currently cached error/warning diagnostics across active servers for a workspace. */
  getWorkspaceDiagnostics(workspaceDir: string): FormattedLspDiagnostic[] {
    const absWorkspace = resolve(workspaceDir);
    const realWorkspaceDir = classifyPath(
      ".",
      absWorkspace,
      this.pathGuardOptions,
    ).resolvedPath;
    const out: FormattedLspDiagnostic[] = [];
    for (const entry of this.pool.values()) {
      if (entry.workspaceDir !== absWorkspace) continue;
      const all = entry.client.getAllDiagnostics();
      for (const [uri, list] of Object.entries(all)) {
        const fsPath = uriToFsPath(uri);
        const check = classifyPath(fsPath, absWorkspace, this.pathGuardOptions);
        if (check.zone !== "workspace") {
          continue;
        }
        const displayPath = uri.startsWith("file://")
          ? relative(realWorkspaceDir, check.resolvedPath) || uri
          : uri;
        for (const d of list) {
          out.push({
            filePath: displayPath,
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            severity: d.severity ?? 1,
            message: d.message,
            ...(d.code !== undefined ? { code: d.code } : {}),
            ...(d.source !== undefined ? { source: d.source } : {}),
          });
        }
      }
    }
    return out;
  }

  async shutdownAll(): Promise<void> {
    const entries = Array.from(this.pool.values());
    this.pool.clear();
    for (const entry of entries) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      await entry.client.shutdown().catch(() => {});
    }
  }
}
