import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { GatewayServer } from "@harness/gateway";

export interface WebUiOptions {
  /** Page title shown in the browser tab and header. */
  title?: string;
  /** Default session ID pre-filled in the Web UI. */
  defaultSessionId?: string;
  /** Optional base path prefix (default: ""). */
  basePath?: string;
  /** Per-request CSP nonce applied to the inline script tag. */
  scriptNonce?: string;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Renders a self-contained HTML/CSS/JS thin Web UI bundle that connects to
 * `GatewayServer` `/event` (SSE) and `/ws` (WebSocket) for live token streaming,
 * unified diff visualization, and interactive permission approval.
 */
export function renderWebUiHtml(options: WebUiOptions = {}): string {
  const title = escapeHtmlAttr(options.title ?? "Harness Web UI");
  const defaultSessionId = escapeHtmlAttr(
    options.defaultSessionId ?? "web-default",
  );
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const scriptNonce = options.scriptNonce ?? randomBytes(16).toString("base64");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      --bg: #0d1117;
      --panel: #161b22;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --ok: #3fb950;
      --danger: #f85149;
      --warn: #d29922;
      --diff-add: rgba(63, 185, 80, 0.16);
      --diff-del: rgba(248, 81, 73, 0.16);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      flex-direction: column;
      height: 100vh;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 12px;
    }
    header h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .status { font-size: 12px; color: var(--muted); display: flex; gap: 12px; align-items: center; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: var(--muted); margin-right: 4px; }
    .dot.ok { background: var(--ok); }
    .dot.err { background: var(--danger); }
    #permissions {
      padding: 0 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .perm-card {
      margin-top: 10px;
      padding: 12px;
      border-radius: 8px;
      background: rgba(210, 153, 34, 0.12);
      border: 1px solid var(--warn);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .perm-actions { display: flex; gap: 8px; }
    button {
      cursor: pointer;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      padding: 6px 12px;
      font-size: 13px;
    }
    button.allow { background: var(--ok); color: #041308; border-color: var(--ok); font-weight: 600; }
    button.deny { background: var(--danger); color: #fff; border-color: var(--danger); font-weight: 600; }
    button.primary { background: var(--accent); color: #051323; border-color: var(--accent); font-weight: 600; }
    .workspace {
      flex: 1;
      min-height: 0;
      display: flex;
      overflow: hidden;
    }
    main {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    .canvas-pane {
      width: 42%;
      min-width: 320px;
      max-width: 640px;
      border-left: 1px solid var(--border);
      background: var(--panel);
      display: none;
      flex-direction: column;
      overflow-y: auto;
      padding: 12px;
      gap: 12px;
    }
    .canvas-pane.open { display: flex; }
    .canvas-pane-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
    }
    .canvas-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .canvas-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      font-size: 12px;
      gap: 8px;
    }
    .canvas-meta { color: var(--muted); font-size: 11px; }
    .canvas-frame {
      width: 100%;
      min-height: 260px;
      border: 0;
      background: #fff;
    }
    .msg {
      padding: 12px;
      border-radius: 8px;
      background: var(--panel);
      border: 1px solid var(--border);
      white-space: pre-wrap;
      line-height: 1.5;
      font-size: 14px;
    }
    .msg.user { border-left: 3px solid var(--accent); }
    .msg.tool { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .diff-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--panel);
      overflow: hidden;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
    .diff-card-header {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .diff-hunk-block { border-top: 1px solid var(--border); }
    .diff-hunk-block:first-child { border-top: 0; }
    .diff-hunk-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 10px;
      background: rgba(88, 166, 255, 0.08);
      gap: 8px;
    }
    .diff-hunk-actions { display: flex; gap: 6px; align-items: center; }
    .diff-status { font-size: 11px; color: var(--muted); text-transform: uppercase; }
    .diff-line { display: block; padding: 0 8px; white-space: pre-wrap; }
    .diff-add { background: var(--diff-add); color: #aff5b4; }
    .diff-del { background: var(--diff-del); color: #ffdcd7; }
    .diff-hunk { color: var(--accent); }
    footer {
      padding: 12px 16px;
      background: var(--panel);
      border-top: 1px solid var(--border);
      display: flex;
      gap: 8px;
    }
    input, textarea {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      font-family: inherit;
      font-size: 13px;
    }
    #prompt { flex: 1; resize: none; min-height: 40px; }
  </style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    <div class="status">
      <label>Session: <input id="sessionId" value="${defaultSessionId}" /></label>
      <label>Token: <input id="authToken" type="password" placeholder="Bearer token" /></label>
      <button id="tokenPromptBtn" type="button">Token</button>
      <span><span id="sseDot" class="dot"></span>SSE</span>
      <span><span id="wsDot" class="dot"></span>WS</span>
    </div>
  </header>
  <section id="permissions" aria-live="polite"></section>
  <div class="workspace">
    <main id="transcript"></main>
    <aside id="canvasPane" class="canvas-pane" aria-label="Canvas Aux Pane">
      <div class="canvas-pane-header">
        <span>Canvas Aux Pane</span>
      </div>
      <div id="canvasList"></div>
    </aside>
  </div>
  <footer>
    <textarea id="prompt" rows="2" placeholder="Send a prompt to Harness..."></textarea>
    <button id="sendBtn" class="primary">Send</button>
  </footer>
  <script nonce="${escapeHtmlAttr(scriptNonce)}">
    (() => {
      const transcript = document.getElementById("transcript");
      const canvasPane = document.getElementById("canvasPane");
      const canvasList = document.getElementById("canvasList");
      const permissions = document.getElementById("permissions");
      const sessionInput = document.getElementById("sessionId");
      const authTokenInput = document.getElementById("authToken");
      const tokenPromptBtn = document.getElementById("tokenPromptBtn");
      const promptInput = document.getElementById("prompt");
      const sendBtn = document.getElementById("sendBtn");
      const sseDot = document.getElementById("sseDot");
      const wsDot = document.getElementById("wsDot");

      const TOKEN_STORAGE_KEY = "harness_web_auth_token";
      let activeAssistantEl = null;
      let ws = null;
      let sse = null;
      let sseFetchController = null;
      const canvasFrames = new Map();
      const hunkElements = new Map();

      function extractAndScrubInitialToken() {
        try {
          const url = new URL(window.location.href);
          let found = url.searchParams.get("token") || "";
          let changed = false;
          if (url.searchParams.has("token")) {
            url.searchParams.delete("token");
            changed = true;
          }
          if (!found && url.hash && url.hash.includes("token=")) {
            const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
            const hashToken = hashParams.get("token") || "";
            if (hashToken) {
              found = hashToken;
              hashParams.delete("token");
              const nextHash = hashParams.toString();
              url.hash = nextHash ? "#" + nextHash : "";
              changed = true;
            }
          }
          if (changed && window.history && typeof window.history.replaceState === "function") {
            window.history.replaceState(null, "", url.pathname + url.search + url.hash);
          }
          if (found) {
            try { localStorage.setItem(TOKEN_STORAGE_KEY, found); } catch {}
            return found;
          }
        } catch {}
        try {
          return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
        } catch {
          return "";
        }
      }

      function getAuthToken() {
        return authTokenInput ? authTokenInput.value.trim() : "";
      }

      function setAuthToken(tok) {
        const clean = String(tok || "").trim();
        if (authTokenInput) authTokenInput.value = clean;
        try {
          if (clean) localStorage.setItem(TOKEN_STORAGE_KEY, clean);
          else localStorage.removeItem(TOKEN_STORAGE_KEY);
        } catch {}
      }

      if (authTokenInput) {
        authTokenInput.value = extractAndScrubInitialToken();
      }

      function esc(str) {
        return String(str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
      }

      function escAttr(str) {
        return esc(str).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
      }

      function sanitizeCspDomains(domains) {
        if (!Array.isArray(domains)) return [];
        const out = [];
        for (const item of domains) {
          if (typeof item !== "string") continue;
          const t = item.trim();
          if (!t || /[;\\r\\n\\0\\s'"<>]/.test(t)) continue;
          const lower = t.toLowerCase();
          if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("file:")) continue;
          out.push(t);
        }
        return Array.from(new Set(out));
      }

      function buildCanvasSandboxCsp(cspMeta) {
        const meta = cspMeta && typeof cspMeta === "object" ? cspMeta : {};
        const parts = [
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
        ];
        const res = sanitizeCspDomains(meta.resourceDomains);
        if (res.length > 0) {
          const joined = res.join(" ");
          parts.push("img-src " + joined, "media-src " + joined, "font-src " + joined);
        }
        // Never honor untrusted meta.connectDomains in srcdoc iframes (matching CanvasHost.tsx)
        const conn = meta.trustConnectDomains === true ? sanitizeCspDomains(meta.connectDomains) : [];
        if (conn.length > 0) parts.push("connect-src " + conn.join(" "));
        const frm = sanitizeCspDomains(meta.frameDomains);
        if (frm.length > 0) parts.push("frame-src " + frm.join(" "));
        const base = sanitizeCspDomains(meta.baseUriDomains);
        parts.push(base.length > 0 ? "base-uri " + base.join(" ") : "base-uri 'none'");
        return parts.join("; ");
      }

      function buildCanvasSrcdoc(ev) {
        const rawCspMeta = ev && ev.metadata && ev.metadata.ui ? ev.metadata.ui.csp : null;
        const cspMeta = rawCspMeta && typeof rawCspMeta === "object"
          ? { ...rawCspMeta, connectDomains: undefined, trustConnectDomains: false }
          : null;
        const csp = buildCanvasSandboxCsp(cspMeta);
        const cspTag = '<meta http-equiv="Content-Security-Policy" content="' + escAttr(csp) + '">';
        const rawHtml = typeof ev.html === "string" && ev.html.trim().length > 0
          ? ev.html
          : "<div><h3>" + esc(ev.title || "MCP App") + "</h3><p>" + esc(ev.resourceUri || "") + "</p></div>";
        if (/<head(?:\s[^>]*)?>/i.test(rawHtml)) {
          return rawHtml.replace(/<head(?:\s[^>]*)?>/i, (match) => match + cspTag);
        }
        return "<!DOCTYPE html><html><head><meta charset=\\"utf-8\\">" + cspTag + "</head><body>" + rawHtml + "</body></html>";
      }

      function renderCanvasItem(ev) {
        if (!ev || !ev.canvasId) return;
        canvasPane.classList.add("open");
        let entry = canvasFrames.get(ev.canvasId);
        if (!entry) {
          const card = document.createElement("div");
          card.className = "canvas-card";
          card.id = "canvas-" + ev.canvasId;
          card.innerHTML =
            '<div class="canvas-card-header">' +
            '<strong>' + esc(ev.title || ev.canvasId) + '</strong>' +
            '<span class="canvas-meta">' + esc((ev.serverName ? ev.serverName + " · " : "") + (ev.entrypoint || "inline")) + '</span>' +
            '</div>' +
            '<iframe class="canvas-frame" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>';
          const iframe = card.querySelector("iframe");
          canvasList.appendChild(card);
          entry = { card, iframe, ev };
          canvasFrames.set(ev.canvasId, entry);
        } else {
          entry.ev = ev;
        }
        entry.iframe.srcdoc = buildCanvasSrcdoc(ev);
      }

      function renderProposedDiff(ev) {
        if (!ev || !ev.path) return;
        const card = document.createElement("div");
        card.className = "diff-card";
        const header = document.createElement("div");
        header.className = "diff-card-header";
        header.innerHTML = "<span>" + esc(ev.path) + "</span><span class=\\"canvas-meta\\">proposed diff</span>";
        card.appendChild(header);

        const hunks = Array.isArray(ev.hunks) && ev.hunks.length > 0 ? ev.hunks : null;
        if (!hunks) {
          const body = document.createElement("div");
          body.innerHTML = renderDiffHtml(ev.unifiedDiff || "");
          card.appendChild(body);
        } else {
          for (const hunk of hunks) {
            const hunkKey = ev.path + "::" + hunk.id;
            const block = document.createElement("div");
            block.className = "diff-hunk-block";
            const bar = document.createElement("div");
            bar.className = "diff-hunk-bar";
            const title = document.createElement("span");
            title.className = "diff-hunk";
            title.textContent = hunk.header || ("@@ -" + hunk.oldStart + "," + hunk.oldLines + " +" + hunk.newStart + "," + hunk.newLines + " @@");

            const actions = document.createElement("div");
            actions.className = "diff-hunk-actions";
            const statusEl = document.createElement("span");
            statusEl.className = "diff-status";
            statusEl.textContent = hunk.status || "pending";

            const acceptBtn = document.createElement("button");
            acceptBtn.className = "allow";
            acceptBtn.textContent = "Accept";
            acceptBtn.setAttribute("data-resolution", "accepted");

            const rejectBtn = document.createElement("button");
            rejectBtn.className = "deny";
            rejectBtn.textContent = "Reject";
            rejectBtn.setAttribute("data-resolution", "rejected");

            const resolveHunk = (resolution) => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "diff.hunk_resolve",
                  sessionId: sessionInput.value.trim() || "web-default",
                  path: ev.path,
                  hunkId: hunk.id,
                  resolution,
                }));
              }
              statusEl.textContent = resolution;
              acceptBtn.disabled = true;
              rejectBtn.disabled = true;
            };
            acceptBtn.addEventListener("click", () => resolveHunk("accepted"));
            rejectBtn.addEventListener("click", () => resolveHunk("rejected"));

            actions.appendChild(statusEl);
            actions.appendChild(acceptBtn);
            actions.appendChild(rejectBtn);
            bar.appendChild(title);
            bar.appendChild(actions);
            block.appendChild(bar);

            const linesEl = document.createElement("div");
            const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
            linesEl.innerHTML = renderDiffHtml(lines.join("\\n"));
            block.appendChild(linesEl);
            card.appendChild(block);
            hunkElements.set(hunkKey, { statusEl, acceptBtn, rejectBtn });
          }
        }
        transcript.appendChild(card);
        transcript.scrollTop = transcript.scrollHeight;
      }

      window.addEventListener("message", (event) => {
        if (!event || !event.data || typeof event.data !== "object") return;
        for (const [canvasId, entry] of canvasFrames.entries()) {
          if (entry.iframe && entry.iframe.contentWindow === event.source) {
            const frame = event.data;
            if (frame.jsonrpc === "2.0" && typeof frame.method === "string") {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "canvas.rpc",
                  canvasId,
                  sessionId: sessionInput.value.trim() || "web-default",
                  frame,
                }));
              }
            }
            break;
          }
        }
      });

      function renderDiffHtml(text) {
        return String(text)
          .split("\\n")
          .map((line) => {
            if (line.startsWith("+") && !line.startsWith("+++")) {
              return '<span class="diff-line diff-add">' + esc(line) + "</span>";
            }
            if (line.startsWith("-") && !line.startsWith("---")) {
              return '<span class="diff-line diff-del">' + esc(line) + "</span>";
            }
            if (line.startsWith("@@")) {
              return '<span class="diff-line diff-hunk">' + esc(line) + "</span>";
            }
            return '<span class="diff-line">' + esc(line) + "</span>";
          })
          .join("");
      }

      function appendMessage(cls, content, isDiff) {
        const el = document.createElement("div");
        el.className = "msg " + cls;
        if (isDiff) {
          el.innerHTML = renderDiffHtml(content);
        } else {
          el.textContent = content;
        }
        transcript.appendChild(el);
        transcript.scrollTop = transcript.scrollHeight;
        return el;
      }

      function renderPermissionPrompt(req) {
        if (document.getElementById("perm-" + req.requestId)) return;
        const card = document.createElement("div");
        card.id = "perm-" + req.requestId;
        card.className = "perm-card";
        card.innerHTML =
          '<div><strong>Permission requested:</strong> ' +
          esc(req.toolName) +
          ' <code>' +
          esc(JSON.stringify(req.args || {})) +
          "</code></div>" +
          '<div class="perm-actions">' +
          '<button class="allow" data-decision="allow">Allow</button>' +
          '<button class="deny" data-decision="deny">Deny</button>' +
          "</div>";
        card.querySelectorAll("button").forEach((btn) => {
          btn.addEventListener("click", () => {
            const decision = btn.getAttribute("data-decision");
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: "permission.response",
                requestId: req.requestId,
                decision,
              }));
            }
            card.remove();
          });
        });
        permissions.appendChild(card);
      }

      let textStreamMode = "none";
      const startedToolCallIds = new Set();
      const completedToolCallIds = new Set();
      function recordSeenId(set, id) {
        if (!id) return true;
        if (set.has(id)) return false;
        if (set.size >= 1000) {
          const oldest = set.values().next().value;
          if (oldest !== undefined) set.delete(oldest);
        }
        set.add(id);
        return true;
      }
      function handleEvent(ev) {
        if (!ev || !ev.type) return;
        switch (ev.type) {
          case "turn.started":
            textStreamMode = "none";
            startedToolCallIds.clear();
            completedToolCallIds.clear();
            activeAssistantEl = appendMessage("assistant", "", false);
            break;
          case "text.delta":
            if (textStreamMode === "v2") break;
            textStreamMode = "legacy";
            if (!activeAssistantEl) {
              activeAssistantEl = appendMessage("assistant", "", false);
            }
            activeAssistantEl.textContent += ev.delta || "";
            transcript.scrollTop = transcript.scrollHeight;
            break;
          case "item.delta":
            if (ev.field === "text") {
              if (textStreamMode === "legacy") break;
              textStreamMode = "v2";
              if (!activeAssistantEl) {
                activeAssistantEl = appendMessage("assistant", "", false);
              }
              activeAssistantEl.textContent += ev.delta || "";
              transcript.scrollTop = transcript.scrollHeight;
            }
            break;
          case "item.started":
            if (ev.item && ev.item.kind === "tool_call") {
              const tcId = ev.item.toolCallId || ev.item.id;
              if (!recordSeenId(startedToolCallIds, tcId)) break;
              appendMessage("tool", "[tool] " + ev.item.toolName + " " + JSON.stringify(ev.item.args || {}), false);
            }
            break;
          case "item.completed":
            if (ev.item && ev.item.kind === "tool_call") {
              const tcId = ev.item.toolCallId || ev.item.id;
              if (!recordSeenId(completedToolCallIds, tcId)) break;
              const raw = ev.item.resultPreview !== undefined ? ev.item.resultPreview : ev.item.output;
              const out = typeof raw === "string" ? raw : JSON.stringify(raw || "");
              const looksLikeDiff = out.includes("@@") && (out.includes("\\n+") || out.includes("\\n-"));
              appendMessage("tool", "[done] " + ev.item.toolName + (ev.item.status === "completed" ? "" : " (failed)") + "\\n" + out, looksLikeDiff);
              if (ev.item.diff && ev.item.diff.unifiedDiff) {
                appendMessage("tool", "[diff] " + ev.item.diff.path + "\\n" + ev.item.diff.unifiedDiff, true);
              }
            }
            break;
          case "tool.call_started":
            if (!recordSeenId(startedToolCallIds, ev.toolCallId)) break;
            appendMessage("tool", "[tool] " + ev.toolName + " " + JSON.stringify(ev.args || {}), false);
            break;
          case "tool.call_completed": {
            if (!recordSeenId(completedToolCallIds, ev.toolCallId)) break;
            const raw = ev.resultPreview !== undefined ? ev.resultPreview : ev.output;
            const out = typeof raw === "string" ? raw : JSON.stringify(raw || "");
            const looksLikeDiff = out.includes("@@") && (out.includes("\\n+") || out.includes("\\n-"));
            appendMessage("tool", "[done] " + ev.toolName + (ev.ok ? "" : " (failed)") + "\\n" + out, looksLikeDiff);
            break;
          }
          case "permission.requested":
            renderPermissionPrompt(ev);
            break;
          case "permission.resolved": {
            const card = document.getElementById("perm-" + ev.requestId);
            if (card) card.remove();
            break;
          }
          case "diff.proposed":
            renderProposedDiff(ev);
            break;
          case "diff.hunk_resolved": {
            const entry = hunkElements.get(ev.path + "::" + ev.hunkId);
            if (entry) {
              entry.statusEl.textContent = ev.resolution || "resolved";
              entry.acceptBtn.disabled = true;
              entry.rejectBtn.disabled = true;
            }
            break;
          }
          case "canvas.render":
            renderCanvasItem(ev);
            break;
          case "canvas.update": {
            const entry = canvasFrames.get(ev.canvasId);
            if (entry && entry.iframe && entry.iframe.contentWindow) {
              if (ev.payload && typeof ev.payload.html === "string") {
                entry.iframe.srcdoc = buildCanvasSrcdoc({ ...entry.ev, html: ev.payload.html });
              } else {
                entry.iframe.contentWindow.postMessage(ev.payload || {}, "*");
              }
            }
            break;
          }
          case "turn.completed":
            activeAssistantEl = null;
            break;
          case "turn.failed":
            activeAssistantEl = null;
            appendMessage("tool", "[error] " + (ev.error || "Turn failed"), false);
            break;
        }
      }

      const BASE_PATH = ${JSON.stringify(basePath)};
      const SSE_EVENT_TYPES = [
        "turn.started",
        "text.delta",
        "thinking.delta",
        "item.started",
        "item.delta",
        "item.updated",
        "item.completed",
        "step.started",
        "step.retrying",
        "turn.plan_updated",
        "turn.diff_updated",
        "tool.call_started",
        "tool.call_completed",
        "permission.requested",
        "permission.resolved",
        "diff.proposed",
        "diff.hunk_resolved",
        "canvas.render",
        "canvas.update",
        "turn.completed",
        "turn.failed",
        "session.queued",
        "compaction.triggered",
        "error",
      ];

      function connectSse() {
        if (sse) {
          sse.close();
          sse = null;
        }
        if (sseFetchController) {
          sseFetchController.abort();
          sseFetchController = null;
        }
        const sid = encodeURIComponent(sessionInput.value.trim());
        const sseUrl = BASE_PATH + "/event" + (sid ? "?sessionId=" + sid : "");
        const token = getAuthToken();

        if (!token) {
          sse = new EventSource(sseUrl);
          sse.onopen = () => { sseDot.className = "dot ok"; };
          sse.onerror = () => { sseDot.className = "dot err"; };
          const onSseEvent = (msg) => {
            try { handleEvent(JSON.parse(msg.data)); } catch {}
          };
          sse.onmessage = onSseEvent;
          for (const eventType of SSE_EVENT_TYPES) {
            sse.addEventListener(eventType, onSseEvent);
          }
          return;
        }

        const controller = new AbortController();
        sseFetchController = controller;
        void (async () => {
          try {
            const res = await fetch(sseUrl, {
              headers: { Authorization: "Bearer " + token },
              signal: controller.signal,
            });
            if (!res.ok || !res.body) {
              sseDot.className = "dot err";
              return;
            }
            sseDot.className = "dot ok";
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            while (!controller.signal.aborted) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buf += decoder.decode(chunk.value, { stream: true });
              const blocks = buf.split("\\n\\n");
              buf = blocks.pop() || "";
              for (const block of blocks) {
                const lines = block.split("\\n");
                const dataLines = [];
                for (const line of lines) {
                  if (line.startsWith("data:")) {
                    dataLines.push(line.slice(5).trim());
                  }
                }
                if (dataLines.length > 0) {
                  try { handleEvent(JSON.parse(dataLines.join("\\n"))); } catch {}
                }
              }
            }
          } catch {
            if (!controller.signal.aborted) {
              sseDot.className = "dot err";
            }
          }
        })();
      }

      function connectWs() {
        if (ws) ws.close();
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const sid = encodeURIComponent(sessionInput.value.trim());
        const wsUrl = proto + "//" + location.host + BASE_PATH + "/ws" + (sid ? "?sessionId=" + sid : "");
        const token = getAuthToken();
        ws = token
          ? new WebSocket(wsUrl, ["harness-v1", "bearer." + token])
          : new WebSocket(wsUrl);
        ws.onopen = () => { wsDot.className = "dot ok"; };
        ws.onclose = () => { wsDot.className = "dot err"; };
        ws.onmessage = (msg) => {
          try {
            const frame = JSON.parse(msg.data);
            if (frame.type === "permission.request") {
              renderPermissionPrompt(frame);
            } else if (frame.type === "canvas.rpc_result" && frame.canvasId) {
              const entry = canvasFrames.get(frame.canvasId);
              if (entry && entry.iframe && entry.iframe.contentWindow) {
                entry.iframe.contentWindow.postMessage(frame.response || frame.frame || {}, "*");
              }
            }
          } catch {}
        };
      }

      async function sendPrompt() {
        const input = promptInput.value.trim();
        const sessionId = sessionInput.value.trim() || "web-default";
        if (!input) return;
        promptInput.value = "";
        appendMessage("user", input, false);
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "turn.submit", sessionId, input, channel: "web" }));
        } else {
          const headers = { "content-type": "application/json" };
          const token = getAuthToken();
          if (token) {
            headers["Authorization"] = "Bearer " + token;
          }
          await fetch(BASE_PATH + "/api/sessions/" + encodeURIComponent(sessionId) + "/turns", {
            method: "POST",
            headers,
            body: JSON.stringify({ input, channel: "web" }),
          });
        }
      }

      sendBtn.addEventListener("click", sendPrompt);
      promptInput.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          void sendPrompt();
        }
      });
      sessionInput.addEventListener("change", () => {
        connectSse();
        connectWs();
      });
      if (authTokenInput) {
        authTokenInput.addEventListener("change", () => {
          setAuthToken(authTokenInput.value);
          connectSse();
          connectWs();
        });
      }
      if (tokenPromptBtn) {
        tokenPromptBtn.addEventListener("click", () => {
          const entered = typeof window.prompt === "function"
            ? window.prompt("Enter Harness Bearer token:", getAuthToken())
            : null;
          if (entered !== null) {
            setAuthToken(entered);
            connectSse();
            connectWs();
          }
        });
      }

      connectSse();
      connectWs();
    })();
  </script>
</body>
</html>`;
}

/**
 * Mounts the thin Web UI bundle at `/` and `/ui` on a `GatewayServer` or Hono app.
 */
export function mountWebUi(
  target: Pick<GatewayServer, "app"> | Hono,
  options: WebUiOptions = {},
): void {
  const app = "app" in target ? target.app : target;
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");

  const handler = (c: Context) => {
    const nonce = randomBytes(16).toString("base64");
    const html = renderWebUiHtml({ ...options, scriptNonce: nonce });
    c.header(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'`,
    );
    return c.html(html, 200);
  };

  app.get(`${basePath}/`, handler);
  app.get(`${basePath}/ui`, handler);
}
