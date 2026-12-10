import React, { useEffect, useRef, useState } from "react";
import { Plus, RotateCw, TerminalSquare, Trash2, Wrench, FileText } from "lucide-react";
import type { WorkbenchThemeId } from "../lib/settings-store";
import type { BottomTab, DaemonLogRecord, TerminalLogEntry } from "../lib/types";

export interface TerminalPreferences {
  theme?: WorkbenchThemeId;
  fontSize?: number;
  cursorBlink?: boolean;
  cursorStyle?: "block" | "bar" | "underline";
  scrollback?: number;
}

export interface XtermTerminalProps {
  activeTab: BottomTab;
  getPtyWsUrl: (cols: number, rows: number, cwd?: string) => string;
  toolEntries: readonly TerminalLogEntry[];
  daemonLogs: readonly DaemonLogRecord[];
  workspaceDir?: string | null;
  preferences?: TerminalPreferences;
  onChangeTab: (tab: BottomTab) => void;
}

interface PtyTabSession {
  id: string;
  label: string;
}

function SinglePtyInstance({
  tabId,
  active,
  getPtyWsUrl,
  workspaceDir,
  restartCounter,
  preferences,
}: {
  tabId: string;
  active: boolean;
  getPtyWsUrl: (cols: number, rows: number, cwd?: string) => string;
  workspaceDir?: string | null;
  restartCounter: number;
  preferences?: TerminalPreferences;
}): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fitAddonRef = useRef<{ fit: () => void } | null>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || !hostRef.current) {
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let term: import("@xterm/xterm").Terminal | null = null;
    let resizeObserver: ResizeObserver | null = null;

    void Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/addon-web-links"),
    ]).then(([{ Terminal }, { FitAddon }, { WebLinksAddon }]) => {
      if (disposed || !hostRef.current) return;

      term = new Terminal({
        cursorBlink: preferences?.cursorBlink ?? true,
        cursorStyle: preferences?.cursorStyle ?? "block",
        fontSize: preferences?.fontSize ?? 12.5,
        scrollback: preferences?.scrollback ?? 5000,
        lineHeight: 1.35,
        fontFamily:
          '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
        theme:
          preferences?.theme === "daylight"
            ? {
                background: "#f8fafc",
                foreground: "#0f172a",
                cursor: "#2563eb",
                selectionBackground: "#bfdbfe",
              }
            : {
                background: "#090c10",
                foreground: "#e2e8f0",
                cursor: "#60a5fa",
                selectionBackground: "#2563eb44",
              },
        allowProposedApi: true,
      });
      termRef.current = term;

      const fitAddon = new FitAddon();
      fitAddonRef.current = fitAddon;
      term.loadAddon(fitAddon);
      term.loadAddon(new WebLinksAddon());
      term.open(hostRef.current);

      try {
        fitAddon.fit();
      } catch {
        // Ignore initial hidden container dimensions
      }

      const cols = term.cols || 80;
      const rows = term.rows || 24;
      const wsUrl = getPtyWsUrl(cols, rows);
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (fitAddonRef.current && term) {
          try {
            fitAddonRef.current.fit();
            ws?.send(
              JSON.stringify({
                type: "resize",
                cols: term.cols,
                rows: term.rows,
              }),
            );
          } catch {
            // Ignore fit error when collapsed
          }
        }
      };

      ws.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (frame.type === "output" && typeof frame.data === "string") {
            term?.write(frame.data);
          } else if (frame.type === "exit") {
            term?.writeln(
              `\r\n\x1b[33m[Process exited with code ${String(frame.exitCode ?? 0)}]\x1b[0m`,
            );
          } else if (frame.type === "error" && typeof frame.message === "string") {
            term?.writeln(`\r\n\x1b[31m[PTY Error: ${frame.message}]\x1b[0m`);
          }
        } catch {
          term?.write(String(ev.data));
        }
      };

      ws.onerror = () => {
        term?.writeln("\r\n\x1b[31m[Terminal WebSocket connection error]\x1b[0m");
      };

      const dataDisp = term.onData((data) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input", data }));
        }
      });

      resizeObserver = new ResizeObserver(() => {
        if (!term || !fitAddonRef.current) return;
        try {
          fitAddonRef.current.fit();
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "resize",
                cols: term.cols,
                rows: term.rows,
              }),
            );
          }
        } catch {
          // Ignore zero-size during collapse
        }
      });
      resizeObserver.observe(hostRef.current);

      return () => {
        dataDisp.dispose();
      };
    });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.send(JSON.stringify({ type: "kill" }));
          ws.close();
        } catch {
          // Ignore
        }
      }
      term?.dispose();
      termRef.current = null;
    };
  }, [tabId, workspaceDir, restartCounter]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !preferences) return;
    term.options.fontSize = preferences.fontSize ?? 12.5;
    term.options.cursorBlink = preferences.cursorBlink ?? true;
    term.options.cursorStyle = preferences.cursorStyle ?? "block";
    term.options.scrollback = preferences.scrollback ?? 5000;
    term.options.theme =
      preferences.theme === "daylight"
        ? {
            background: "#f8fafc",
            foreground: "#0f172a",
            cursor: "#2563eb",
            selectionBackground: "#bfdbfe",
          }
        : {
            background: "#090c10",
            foreground: "#e2e8f0",
            cursor: "#60a5fa",
            selectionBackground: "#2563eb44",
          };
    try {
      fitAddonRef.current?.fit();
    } catch {
      // Ignore fit while collapsed
    }
  }, [
    preferences?.theme,
    preferences?.fontSize,
    preferences?.cursorBlink,
    preferences?.cursorStyle,
    preferences?.scrollback,
  ]);

  useEffect(() => {
    if (active) {
      setTimeout(() => {
        try {
          fitAddonRef.current?.fit();
        } catch {
          // Ignore
        }
      }, 40);
    }
  }, [active]);

  return (
    <div
      ref={hostRef}
      className="xterm-host"
      style={{ display: active ? "block" : "none" }}
    />
  );
}

export function XtermTerminal({
  activeTab,
  getPtyWsUrl,
  toolEntries,
  daemonLogs,
  workspaceDir,
  preferences,
  onChangeTab,
}: XtermTerminalProps): React.JSX.Element {
  const [ptyTabs, setPtyTabs] = useState<PtyTabSession[]>([
    { id: "pty-1", label: "zsh" },
  ]);
  const [activePtyId, setActivePtyId] = useState("pty-1");
  const [restartCounter, setRestartCounter] = useState(0);

  const addPtyTab = () => {
    const num = ptyTabs.length + 1;
    const id = `pty-${Date.now()}`;
    setPtyTabs((prev) => [...prev, { id, label: `zsh ${num}` }]);
    setActivePtyId(id);
    onChangeTab("pty");
  };

  const closePtyTab = (id: string) => {
    setPtyTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (next.length === 0) {
        const fresh = { id: `pty-${Date.now()}`, label: "zsh" };
        setActivePtyId(fresh.id);
        return [fresh];
      }
      if (activePtyId === id) {
        setActivePtyId(next[next.length - 1]!.id);
      }
      return next;
    });
  };

  return (
    <section className="bottom-dock" aria-label="Integrated Terminal and Logs">
      <div className="bottom-dock-bar">
        <div className="bottom-tabs" role="tablist">
          <button
            type="button"
            className={`dock-tab ${activeTab === "pty" ? "is-active" : ""}`}
            onClick={() => onChangeTab("pty")}
          >
            <TerminalSquare size={13} />
            <span>Terminal (PTY)</span>
          </button>
          <button
            type="button"
            className={`dock-tab ${activeTab === "tools" ? "is-active" : ""}`}
            onClick={() => onChangeTab("tools")}
          >
            <Wrench size={13} />
            <span>Tool Runs ({toolEntries.length})</span>
          </button>
          <button
            type="button"
            className={`dock-tab ${activeTab === "logs" ? "is-active" : ""}`}
            onClick={() => onChangeTab("logs")}
          >
            <FileText size={13} />
            <span>Daemon Logs ({daemonLogs.length})</span>
          </button>
        </div>

        {activeTab === "pty" && (
          <div className="pty-tab-controls">
            {ptyTabs.map((tab) => (
              <div
                key={tab.id}
                className={`pty-subtab ${tab.id === activePtyId ? "is-active" : ""}`}
              >
                <button
                  type="button"
                  className="pty-subtab-btn"
                  onClick={() => setActivePtyId(tab.id)}
                >
                  {tab.label}
                </button>
                <button
                  type="button"
                  className="pty-subtab-close"
                  onClick={() => closePtyTab(tab.id)}
                  title="Kill Terminal"
                  aria-label="Kill Terminal"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="icon-toggle"
              onClick={addPtyTab}
              title="New Terminal"
              aria-label="New Terminal"
            >
              <Plus size={13} />
            </button>
            <button
              type="button"
              className="icon-toggle"
              onClick={() => setRestartCounter((c) => c + 1)}
              title="Restart Terminal Shell"
              aria-label="Restart Terminal Shell"
            >
              <RotateCw size={12} />
            </button>
          </div>
        )}
      </div>

      <div className="bottom-dock-body">
        {activeTab === "pty" && (
          <div className="pty-container">
            {ptyTabs.map((tab) => (
              <SinglePtyInstance
                key={tab.id}
                tabId={tab.id}
                active={tab.id === activePtyId}
                getPtyWsUrl={getPtyWsUrl}
                workspaceDir={workspaceDir}
                restartCounter={restartCounter}
                preferences={preferences}
              />
            ))}
          </div>
        )}

        {activeTab === "tools" && (
          <div className="dock-list-scroll">
            {toolEntries.length === 0 ? (
              <div className="empty-state-compact">
                No agent tool invocations recorded in this session yet.
              </div>
            ) : (
              toolEntries.map((entry) => (
                <article key={entry.id} className={`terminal-entry is-${entry.status}`}>
                  <header className="terminal-entry-header">
                    <span className="terminal-tool">{entry.toolName}</span>
                    <span className={`terminal-status is-${entry.status}`}>
                      {entry.status}
                    </span>
                    {entry.durationMs !== undefined && (
                      <span className="terminal-duration">{entry.durationMs}ms</span>
                    )}
                  </header>
                  {entry.argsPreview && (
                    <pre className="terminal-pre">{entry.argsPreview}</pre>
                  )}
                  {entry.output && <pre className="terminal-pre">{entry.output}</pre>}
                </article>
              ))
            )}
          </div>
        )}

        {activeTab === "logs" && (
          <div className="dock-list-scroll logs-mono">
            {daemonLogs.length === 0 ? (
              <div className="empty-state-compact">
                Daemon output appears here when launched by Harness Desktop.
              </div>
            ) : (
              daemonLogs.map((entry, idx) => (
                <div key={`${entry.timestamp}-${idx}`} className={`log-line is-${entry.stream}`}>
                  <span className="log-time">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span className="log-stream">[{entry.stream}]</span>
                  <span className="log-text">{entry.line}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
