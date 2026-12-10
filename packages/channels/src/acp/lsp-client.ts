import { spawn, type ChildProcess } from "node:child_process";
import type { Unsubscribe } from "@harness/core";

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
  /** Working directory for spawned LSP server. */
  cwd?: string;
  /** Request timeout in milliseconds (default: 15000). */
  requestTimeoutMs?: number;
}

export type DiagnosticsListener = (
  uri: string,
  diagnostics: LspDiagnostic[],
) => void;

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
  private readonly requestTimeoutMs: number;

  private child: ChildProcess | null = null;
  private spawnError: Error | null = null;
  private started = false;
  private closed = false;
  private nextId = 1;
  private buffer = Buffer.alloc(0);

  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnostics = new Map<string, LspDiagnostic[]>();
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
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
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
      this.child.on("error", this.onChildErrorHandler);
      this.child.stdin?.on("error", this.onChildErrorHandler);

      this.input = this.child.stdout;
      this.output = this.child.stdin;
    }

    this.started = true;

    this.onDataHandler = (chunk: Buffer | string) => {
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer();
    };

    this.onCloseHandler = () => {
      this.failAllPending(this.spawnError ?? new Error("LSP transport closed"));
    };

    this.input!.on("data", this.onDataHandler);
    this.input!.on("close", this.onCloseHandler);
    this.input!.on("end", this.onCloseHandler);
    this.child?.on("close", this.onCloseHandler);
  }

  /** Sends LSP `initialize` request and follows up with the `initialized` notification. */
  async initialize(params: LspInitializeParams): Promise<LspInitializeResult> {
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
    this.sendNotification("textDocument/didSave", {
      textDocument: { uri },
      ...(text !== undefined ? { text } : {}),
    });
  }

  /** Notifies the language server about watched file creations, changes, or deletions. */
  didChangeWatchedFiles(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): void {
    this.sendNotification("workspace/didChangeWatchedFiles", {
      changes,
    });
  }

  /** Notifies the language server that a document was closed. */
  didClose(uri: string): void {
    this.sendNotification("textDocument/didClose", {
      textDocument: { uri },
    });
    this.diagnostics.delete(uri);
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
      if (this.onChildErrorHandler) {
        this.child.off("error", this.onChildErrorHandler);
        this.child.stdin?.off("error", this.onChildErrorHandler);
      }
      if (this.onCloseHandler) {
        this.child.off("close", this.onCloseHandler);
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
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;

      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        // Skip malformed header chunk to avoid infinite loop
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(match[1]!, 10);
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
        | { uri?: unknown; diagnostics?: unknown }
        | undefined;
      if (
        params &&
        typeof params.uri === "string" &&
        Array.isArray(params.diagnostics)
      ) {
        const list = params.diagnostics as LspDiagnostic[];
        this.diagnostics.set(params.uri, list);
        for (const listener of this.listeners) {
          try {
            listener(params.uri, [...list]);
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
