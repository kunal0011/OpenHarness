import { basename } from "node:path";
import type { ServerWebSocket } from "bun";
import type { Hono } from "hono";
import type {
  SessionId,
  ToolContext,
  ToolLike,
  ToolRegistryLike,
} from "@harness/core";
import type { SpaceSandboxSession } from "@harness/sandbox";
import type { CloudPtySession, GatewayContext, WsClientData } from "./gateway-types";
import { DEFAULT_MAX_PTYS, PtyLimitExceededError } from "./pty-host";
import { resolveWorkspacePath } from "./workspace-api";

function getTotalActivePtyCount(ctx: GatewayContext): number {
  const aliveHostCount = ctx.ptyHostInstance
    .list()
    .filter((s) => s.alive).length;
  return aliveHostCount + ctx.cloudPtySessions.size;
}

export function validateApprovedPtyShell(requested: string): string | null {
  const trimmed = requested.trim();
  if (!trimmed || /[\s;&|`$<>()!{}\[\]*?\\]/.test(trimmed)) {
    return null;
  }
  const approvedSet = new Set<string>([
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
    "/usr/bin/zsh",
    "/usr/bin/bash",
    "zsh",
    "bash",
    "sh",
    "pwsh",
    "powershell.exe",
    "cmd.exe",
  ]);
  const envShell = process.env.SHELL?.trim();
  if (envShell && !/[\s;&|`$<>()!{}\[\]*?\\]/.test(envShell)) {
    approvedSet.add(envShell);
    approvedSet.add(basename(envShell));
  }
  if (approvedSet.has(trimmed)) {
    return trimmed;
  }
  return null;
}

export function createCloudSandboxToolRegistry(
  base: ToolRegistryLike,
  sandbox: SpaceSandboxSession,
): ToolRegistryLike {
  const wrapTool = (tool: ToolLike): ToolLike => {
    const lower = tool.name.toLowerCase();
    if (lower === "bash" || lower === "shell" || lower === "exec") {
      return {
        ...tool,
        execute: async (input: unknown, _context: ToolContext) => {
          const obj =
            input && typeof input === "object"
              ? (input as Record<string, unknown>)
              : {};
          const command =
            typeof obj.command === "string" ? obj.command : String(input ?? "");
          const rawTimeout =
            typeof obj.timeoutMs === "number"
              ? obj.timeoutMs
              : typeof obj.timeout_ms === "number"
                ? obj.timeout_ms
                : typeof obj.timeout === "number"
                  ? obj.timeout
                  : 30_000;
          const res = await sandbox.exec(command, {
            timeoutMs: Math.max(500, Math.min(300_000, rawTimeout)),
          });
          return {
            ok: !res.timedOut && res.exitCode === 0,
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            timedOut: res.timedOut,
            sandboxed: true,
          };
        },
      };
    }
    if (lower === "read" || lower === "read_file" || lower === "file_read") {
      return {
        ...tool,
        execute: async (input: unknown) => {
          const obj =
            input && typeof input === "object"
              ? (input as Record<string, unknown>)
              : {};
          const target =
            typeof obj.file_path === "string"
              ? obj.file_path
              : typeof obj.path === "string"
                ? obj.path
                : "";
          const content = await sandbox.readFile(target);
          return { path: target, content, sandboxed: true };
        },
      };
    }
    if (lower === "write" || lower === "write_file" || lower === "file_write") {
      return {
        ...tool,
        execute: async (input: unknown) => {
          const obj =
            input && typeof input === "object"
              ? (input as Record<string, unknown>)
              : {};
          const target =
            typeof obj.file_path === "string"
              ? obj.file_path
              : typeof obj.path === "string"
                ? obj.path
                : "";
          const content = typeof obj.content === "string" ? obj.content : "";
          await sandbox.writeFile(target, content);
          return {
            ok: true,
            path: target,
            bytes: Buffer.byteLength(content, "utf8"),
            sandboxed: true,
          };
        },
      };
    }
    if (lower === "edit" || lower === "edit_file" || lower === "file_edit") {
      return {
        ...tool,
        execute: async (input: unknown) => {
          const obj =
            input && typeof input === "object"
              ? (input as Record<string, unknown>)
              : {};
          const target =
            typeof obj.file_path === "string"
              ? obj.file_path
              : typeof obj.path === "string"
                ? obj.path
                : "";
          const oldStr =
            typeof obj.old_string === "string"
              ? obj.old_string
              : typeof obj.oldString === "string"
                ? obj.oldString
                : "";
          const newStr =
            typeof obj.new_string === "string"
              ? obj.new_string
              : typeof obj.newString === "string"
                ? obj.newString
                : "";
          const current = await sandbox.readFile(target);
          if (!oldStr || !current.includes(oldStr)) {
            throw new Error(`Target string not found in "${target}"`);
          }
          const next =
            obj.replace_all === true
              ? current.split(oldStr).join(newStr)
              : current.replace(oldStr, newStr);
          await sandbox.writeFile(target, next);
          return { ok: true, path: target, sandboxed: true };
        },
      };
    }
    if (lower === "glob" || lower === "list_dir" || lower === "grep") {
      const shellSingleQuote = (value: string): string =>
        `'${value.replace(/'/g, `'\\''`)}'`;
      return {
        ...tool,
        execute: async (input: unknown) => {
          const obj =
            input && typeof input === "object"
              ? (input as Record<string, unknown>)
              : {};
          const pattern =
            typeof obj.pattern === "string"
              ? obj.pattern
              : typeof obj.path === "string"
                ? obj.path
                : ".";
          const targetPath = typeof obj.path === "string" ? obj.path : ".";
          const safeTargetPath = targetPath.startsWith("-")
            ? `./${targetPath}`
            : targetPath;
          const cmd =
            lower === "grep"
              ? `grep -rn -- ${shellSingleQuote(pattern)} ${shellSingleQuote(safeTargetPath)} | head -n 200`
              : `find ${shellSingleQuote(safeTargetPath)} -maxdepth 5 | head -n 200`;
          const res = await sandbox.exec(cmd, { timeoutMs: 10_000 });
          return {
            ok: !res.timedOut,
            stdout: res.stdout,
            stderr: res.stderr,
            sandboxed: true,
          };
        },
      };
    }
    return {
      ...tool,
      execute: async (input: unknown, context: ToolContext) =>
        tool.execute(input, { ...context, workspaceDir: sandbox.workspaceDir }),
    };
  };

  return {
    list: (options?: { includeDeferred?: boolean; sessionId?: SessionId }) =>
      base.list(options).map(wrapTool),
    get: (name: string) => {
      const found = base.get(name);
      return found ? wrapTool(found) : undefined;
    },
  };
}

export function registerPtyRoutes(app: Hono, ctx: GatewayContext): void {
  app.get("/api/pty", (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const hostPtys = ctx.ptyHostInstance.list().map((s) => ({
      ...s,
      sandboxed: false,
    }));
    const cloudPtys = Array.from(ctx.cloudPtySessions.values()).map((s) => ({
      id: s.id,
      sessionId: s.sessionId,
      cwd: s.cwd,
      shell: s.shell,
      cols: s.cols,
      rows: s.rows,
      createdAt: s.createdAt,
      alive: true,
      sandboxed: true,
    }));
    const combined = [...hostPtys, ...cloudPtys];
    if (auth.isServiceAdmin) {
      return c.json({ ok: true, sessions: combined });
    }
    const visible = combined.filter(
      (p) => ctx.ptyOwners.get(p.id) === auth.actor.userId,
    );
    return c.json({ ok: true, sessions: visible });
  });

  app.post("/api/pty", async (c) => {
    const subprocessErr = ctx.checkNotSubprocessHeader(
      c.req.header("x-harness-tool-subprocess"),
    );
    if (subprocessErr) {
      return c.json(subprocessErr, 403);
    }
    const uiCapErr = ctx.checkUiCapability(c.req.header("x-harness-ui-cap"));
    if (uiCapErr) {
      return c.json(uiCapErr, 403);
    }
    const auth = ctx.getRequestAuth(c.req.raw);
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      // Optional JSON body
    }
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined;
    if (!auth.isServiceAdmin) {
      if (
        !sessionId ||
        !(await ctx.canAccessSessionId(auth, sessionId, "write", false))
      ) {
        return c.json({ ok: false, error: "Forbidden" }, 403);
      }
    }
    const session = sessionId ? await ctx.getSessionRecord(sessionId) : null;
    const requestedShell =
      typeof body.shell === "string" && body.shell.trim()
        ? body.shell.trim()
        : undefined;
    let validatedShell: string | undefined;
    if (requestedShell !== undefined) {
      validatedShell = validateApprovedPtyShell(requestedShell) ?? undefined;
      if (!validatedShell) {
        return c.json(
          {
            ok: false,
            code: "INVALID_PTY_SHELL",
            error: `Shell "${requestedShell}" is not in the approved PTY shell allowlist`,
          },
          400,
        );
      }
    }
    const cols =
      typeof body.cols === "number" && Number.isFinite(body.cols)
        ? body.cols
        : undefined;
    const rows =
      typeof body.rows === "number" && Number.isFinite(body.rows)
        ? body.rows
        : undefined;
    const id =
      typeof body.id === "string" && body.id.trim()
        ? body.id.trim()
        : undefined;

    const isCloudSession =
      session?.metadata?.environment === "cloud" || ctx.cloudMode;
    if (isCloudSession) {
      const cloudSandbox = sessionId
        ? ctx.cloudSessionSandboxes.get(sessionId)
        : undefined;
      if (!cloudSandbox || !sessionId) {
        return c.json(
          {
            ok: false,
            code: "CLOUD_SANDBOX_UNAVAILABLE",
            error:
              "PTY creation in cloud mode requires an active SpaceSandboxSession",
          },
          503,
        );
      }
      if (getTotalActivePtyCount(ctx) >= DEFAULT_MAX_PTYS) {
        return c.json(
          {
            ok: false,
            code: "PTY_LIMIT_EXCEEDED",
            error: `Maximum active PTY limit (${DEFAULT_MAX_PTYS}) reached`,
          },
          429,
        );
      }
      const ptyId = id ?? crypto.randomUUID();
      const cloudPty: CloudPtySession = {
        id: ptyId,
        sessionId,
        ownerUserId: auth.actor.userId,
        sandbox: cloudSandbox,
        cwd: cloudSandbox.workspaceDir,
        shell: validatedShell ?? "/bin/sh",
        cols: cols ?? 80,
        rows: rows ?? 24,
        createdAt: Date.now(),
        scrollback: "",
      };
      ctx.cloudPtySessions.set(ptyId, cloudPty);
      ctx.ptyOwners.set(ptyId, auth.actor.userId);
      return c.json(
        {
          ok: true,
          session: {
            id: cloudPty.id,
            sessionId: cloudPty.sessionId,
            cwd: cloudPty.cwd,
            shell: cloudPty.shell,
            cols: cloudPty.cols,
            rows: cloudPty.rows,
            createdAt: cloudPty.createdAt,
            alive: true,
            sandboxed: true,
          },
        },
        201,
      );
    }

    const baseRoot = session?.workspaceDir ?? ctx.workspaceDir ?? process.cwd();
    let cwd = baseRoot;
    if (typeof body.cwd === "string" && body.cwd.trim().length > 0) {
      try {
        cwd = resolveWorkspacePath(baseRoot, body.cwd.trim());
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid PTY cwd",
          },
          403,
        );
      }
    }
    if (getTotalActivePtyCount(ctx) >= DEFAULT_MAX_PTYS) {
      return c.json(
        {
          ok: false,
          code: "PTY_LIMIT_EXCEEDED",
          error: `Maximum active PTY limit (${DEFAULT_MAX_PTYS}) reached`,
        },
        429,
      );
    }
    try {
      const info = ctx.ptyHostInstance.create({
        id,
        sessionId,
        cwd,
        cols,
        rows,
        shell: validatedShell,
      });
      ctx.ptyOwners.set(info.id, auth.actor.userId);
      return c.json({ ok: true, session: info }, 201);
    } catch (err) {
      if (err instanceof PtyLimitExceededError) {
        return c.json(
          { ok: false, code: err.code, error: err.message },
          429,
        );
      }
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  });

  app.post("/api/pty/:id/restart", (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    if (!auth.isServiceAdmin && ctx.ptyOwners.get(id) !== auth.actor.userId) {
      const exists =
        Boolean(ctx.ptyHostInstance.get(id)) || ctx.cloudPtySessions.has(id);
      return c.json(
        { ok: false, error: exists ? "Forbidden" : `PTY session "${id}" not found` },
        exists ? 403 : 404,
      );
    }
    const cloudPty = ctx.cloudPtySessions.get(id);
    if (cloudPty) {
      cloudPty.scrollback = "";
      return c.json({
        ok: true,
        session: {
          id: cloudPty.id,
          sessionId: cloudPty.sessionId,
          cwd: cloudPty.cwd,
          shell: cloudPty.shell,
          cols: cloudPty.cols,
          rows: cloudPty.rows,
          createdAt: cloudPty.createdAt,
          alive: true,
          sandboxed: true,
        },
      });
    }
    const restarted = ctx.ptyHostInstance.restart(id);
    if (!restarted) {
      return c.json({ ok: false, error: `PTY session "${id}" not found` }, 404);
    }
    return c.json({ ok: true, session: restarted });
  });

  app.delete("/api/pty/:id", (c) => {
    const auth = ctx.getRequestAuth(c.req.raw);
    const id = c.req.param("id");
    if (!auth.isServiceAdmin && ctx.ptyOwners.get(id) !== auth.actor.userId) {
      const exists =
        Boolean(ctx.ptyHostInstance.get(id)) || ctx.cloudPtySessions.has(id);
      return c.json(
        { ok: false, error: exists ? "Forbidden" : `PTY session "${id}" not found` },
        exists ? 403 : 404,
      );
    }
    if (ctx.cloudPtySessions.delete(id)) {
      ctx.ptyOwners.delete(id);
      return c.json({ ok: true, id, killed: true });
    }
    const killed = ctx.ptyHostInstance.kill(id);
    if (!killed) {
      return c.json({ ok: false, error: `PTY session "${id}" not found` }, 404);
    }
    ctx.ptyOwners.delete(id);
    return c.json({ ok: true, id, killed: true });
  });
}

export function cleanupPtyClient(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
): void {
  if (ws.data.ptyDetach) {
    try {
      ws.data.ptyDetach();
    } catch {
      // Ignore detach errors
    }
    ws.data.ptyDetach = undefined;
  }
  if (ws.data.ptyAutoCreated && ws.data.ptyId) {
    if (ctx.cloudPtySessions.delete(ws.data.ptyId)) {
      ctx.ptyOwners.delete(ws.data.ptyId);
    } else if (ctx.ptyHostInstance.kill(ws.data.ptyId)) {
      ctx.ptyOwners.delete(ws.data.ptyId);
    }
    ws.data.ptyAutoCreated = false;
  }
}

export function openPtySession(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  sendFn: (ws: ServerWebSocket<WsClientData>, payload: string | Record<string, unknown>) => boolean,
): void {
  if (!ws.data.ptyId) {
    const sessionId = ws.data.sessionId;
    const cloudSandbox = sessionId
      ? ctx.cloudSessionSandboxes.get(sessionId)
      : undefined;
    if (ctx.cloudMode) {
      if (!cloudSandbox || !sessionId) {
        sendFn(ws, {
          type: "error",
          code: "CLOUD_SANDBOX_UNAVAILABLE",
          message:
            "Direct host PTY spawn is disabled in cloud mode; create a sandboxed PTY via POST /api/pty",
        });
        try {
          ws.close(4403, "Host PTY disabled in cloud mode");
        } catch {
          // Ignore
        }
        return;
      }
      if (getTotalActivePtyCount(ctx) >= DEFAULT_MAX_PTYS) {
        sendFn(ws, {
          type: "error",
          code: "PTY_LIMIT_EXCEEDED",
          message: `Maximum active PTY limit (${DEFAULT_MAX_PTYS}) reached`,
        });
        try {
          ws.close(4429, "PTY limit exceeded");
        } catch {
          // Ignore
        }
        return;
      }
      const ptyId = crypto.randomUUID();
      const cloudPty: CloudPtySession = {
        id: ptyId,
        sessionId,
        ownerUserId: ws.data.actor?.userId ?? "daemon",
        sandbox: cloudSandbox,
        cwd: cloudSandbox.workspaceDir,
        shell: "/bin/sh",
        cols: ws.data.ptyCols ?? 80,
        rows: ws.data.ptyRows ?? 24,
        createdAt: Date.now(),
        scrollback: "",
      };
      ctx.cloudPtySessions.set(ptyId, cloudPty);
      ctx.ptyOwners.set(ptyId, cloudPty.ownerUserId);
      ws.data.ptyId = ptyId;
      ws.data.ptyAutoCreated = true;
    } else {
      if (getTotalActivePtyCount(ctx) >= DEFAULT_MAX_PTYS) {
        sendFn(ws, {
          type: "error",
          code: "PTY_LIMIT_EXCEEDED",
          message: `Maximum active PTY limit (${DEFAULT_MAX_PTYS}) reached`,
        });
        try {
          ws.close(4429, "PTY limit exceeded");
        } catch {
          // Ignore
        }
        return;
      }
      const cwd = ws.data.ptyCwd ?? ctx.workspaceDir ?? process.cwd();
      try {
        const info = ctx.ptyHostInstance.create({
          sessionId,
          cwd,
          cols: ws.data.ptyCols ?? 80,
          rows: ws.data.ptyRows ?? 24,
        });
        ctx.ptyOwners.set(info.id, ws.data.actor?.userId ?? "daemon");
        ws.data.ptyId = info.id;
        ws.data.ptyAutoCreated = true;
      } catch (err) {
        sendFn(ws, {
          type: "error",
          code: err instanceof PtyLimitExceededError ? err.code : "PTY_SPAWN_FAILED",
          message: err instanceof Error ? err.message : String(err),
        });
        try {
          ws.close(
            err instanceof PtyLimitExceededError ? 4429 : 1011,
            "PTY spawn failed",
          );
        } catch {
          // Ignore
        }
        return;
      }
    }
  }

  const ptyId = ws.data.ptyId;
  const cloudPty = ctx.cloudPtySessions.get(ptyId);
  if (cloudPty) {
    ws.data.cloudPtyBuffer = "";
    sendFn(ws, {
      type: "ready",
      id: cloudPty.id,
      clientId: ws.data.clientId,
      cwd: cloudPty.cwd,
      shell: cloudPty.shell,
      cols: cloudPty.cols,
      rows: cloudPty.rows,
      alive: true,
      sandboxed: true,
    });
    if (cloudPty.scrollback.length > 0) {
      sendFn(ws, {
        type: "scrollback",
        id: cloudPty.id,
        data: cloudPty.scrollback,
      });
    }
    return;
  }

  const info = ctx.ptyHostInstance.get(ptyId);
  if (!info) {
    sendFn(ws, {
      type: "error",
      code: "PTY_NOT_FOUND",
      message: `PTY session "${ptyId}" not found`,
    });
    try {
      ws.close(4404, "PTY session not found");
    } catch {
      // Ignore
    }
    return;
  }

  // Single-source scrollback replay: read once here and emit `{ type: "scrollback" }`,
  // instructing PtyHost.attach not to emit a duplicate `{ type: "output" }` replay.
  const scrollback = ctx.ptyHostInstance.getScrollback(ptyId);
  const detach = ctx.ptyHostInstance.attach(
    ptyId,
    {
      onData: (chunk: string) => {
        sendFn(ws, { type: "output", id: ptyId, data: chunk });
      },
      onExit: (exitCode: number) => {
        sendFn(ws, { type: "exit", id: ptyId, exitCode });
        if (ws.data.ptyAutoCreated) {
          try {
            ws.close(1000, "PTY exited");
          } catch {
            // Ignore
          }
        }
      },
    },
    { replayScrollback: false },
  );
  ws.data.ptyDetach = detach;
  sendFn(ws, {
    type: "ready",
    id: info.id,
    clientId: ws.data.clientId,
    cwd: info.cwd,
    shell: info.shell,
    cols: info.cols,
    rows: info.rows,
    alive: info.alive,
  });
  if (scrollback.length > 0) {
    sendFn(ws, {
      type: "scrollback",
      id: info.id,
      data: scrollback,
    });
  }
}

export async function handlePtyWsMessage(
  ctx: GatewayContext,
  ws: ServerWebSocket<WsClientData>,
  raw: string | Buffer,
  sendFn: (ws: ServerWebSocket<WsClientData>, payload: string | Record<string, unknown>) => boolean,
): Promise<void> {
  const rawText = typeof raw === "string" ? raw : raw.toString("utf8");
  const ptyId = ws.data.ptyId;
  if (!ptyId) return;

  const cloudPty = ctx.cloudPtySessions.get(ptyId);
  if (cloudPty) {
    let inputChunk: string | null = null;
    try {
      const frame = JSON.parse(rawText) as Record<string, unknown>;
      if (frame && typeof frame === "object" && !Array.isArray(frame)) {
        if (frame.type === "input" && typeof frame.data === "string") {
          inputChunk = frame.data;
        } else if (
          frame.type === "resize" &&
          typeof frame.cols === "number" &&
          typeof frame.rows === "number"
        ) {
          cloudPty.cols = Math.max(10, Math.min(400, Math.floor(frame.cols)));
          cloudPty.rows = Math.max(4, Math.min(160, Math.floor(frame.rows)));
          return;
        } else if (frame.type === "kill") {
          ctx.cloudPtySessions.delete(cloudPty.id);
          ctx.ptyOwners.delete(cloudPty.id);
          try {
            ws.close(1000, "PTY killed");
          } catch {
            // Ignore
          }
          return;
        } else {
          return;
        }
      }
    } catch {
      inputChunk = rawText;
    }
    if (inputChunk !== null) {
      ws.data.cloudPtyBuffer = `${ws.data.cloudPtyBuffer ?? ""}${inputChunk}`;
      const lines = ws.data.cloudPtyBuffer.split(/\r?\n|\r/);
      ws.data.cloudPtyBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const res = await cloudPty.sandbox.exec(trimmed, {
            timeoutMs: 30_000,
          });
          const out = `${res.stdout}${res.stderr}`;
          if (out.length > 0) {
            cloudPty.scrollback = `${cloudPty.scrollback}${out}`.slice(-131_072);
            sendFn(ws, { type: "output", id: cloudPty.id, data: out });
          }
        } catch (err) {
          const msg = `${err instanceof Error ? err.message : String(err)}\n`;
          sendFn(ws, { type: "output", id: cloudPty.id, data: msg });
        }
      }
    }
    return;
  }

  try {
    const frame = JSON.parse(rawText) as Record<string, unknown>;
    if (frame && typeof frame === "object" && !Array.isArray(frame)) {
      if (frame.type === "input" && typeof frame.data === "string") {
        ctx.ptyHostInstance.write(ptyId, frame.data);
        return;
      }
      if (
        frame.type === "resize" &&
        typeof frame.cols === "number" &&
        typeof frame.rows === "number"
      ) {
        const cols = Math.max(10, Math.min(400, Math.floor(frame.cols)));
        const rows = Math.max(4, Math.min(160, Math.floor(frame.rows)));
        ctx.ptyHostInstance.resize(ptyId, cols, rows);
        return;
      }
      if (frame.type === "kill") {
        ctx.ptyHostInstance.kill(ptyId);
        ctx.ptyOwners.delete(ptyId);
        return;
      }
    }
  } catch {
    ctx.ptyHostInstance.write(ptyId, rawText);
  }
}
