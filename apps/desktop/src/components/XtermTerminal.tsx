import React, { useEffect, useRef, useState } from "react";
import {
  Plus,
  RotateCw,
  Send,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import type { WorkbenchThemeId } from "../lib/settings-store";
import type {
  BottomTab,
  DaemonLogRecord,
  PtySummary,
  TerminalLogEntry,
} from "../lib/types";
import { Icon } from "./Icon";

export interface TerminalPreferences {
  theme?: WorkbenchThemeId;
  fontSize?: number;
  cursorBlink?: boolean;
  cursorStyle?: "block" | "bar" | "underline";
  scrollback?: number;
}

export interface AttachedTaskLog {
  taskId: string;
  title: string;
  output: string;
  status?: string;
}

export interface XtermTerminalProps {
  visible?: boolean;
  activeTab: BottomTab;
  getPtyWsUrl: (cols: number, rows: number, cwd?: string, ptyId?: string) => string;
  getPtyWsProtocols?: () => string[] | undefined;
  toolEntries?: readonly TerminalLogEntry[];
  daemonLogs?: readonly DaemonLogRecord[];
  workspaceDir?: string | null;
  preferences?: TerminalPreferences;
  attachedTaskLog?: AttachedTaskLog | null;
  onCreatePty?: (cwd?: string) => Promise<PtySummary | null>;
  onRestartPty?: (ptyId: string) => Promise<boolean>;
  onDeletePty?: (ptyId: string) => Promise<boolean>;
  onSendSelectionToAgent?: (snippet: string) => void;
  onCloseAttachedTask?: () => void;
  onChangeTab: (tab: BottomTab) => void;
  onCloseDock?: () => void;
}

interface PtyTabSession {
  id: string;
  label: string;
  remotePtyId?: string;
  restartCount: number;
}

function SinglePtyInstance({
  tabId,
  remotePtyId,
  active,
  visible,
  getPtyWsUrl,
  getPtyWsProtocols,
  workspaceDir,
  restartCount,
  preferences,
  onSelectionChange,
}: {
  tabId: string;
  remotePtyId?: string;
  active: boolean;
  visible: boolean;
  getPtyWsUrl: (cols: number, rows: number, cwd?: string, ptyId?: string) => string;
  getPtyWsProtocols?: () => string[] | undefined;
  workspaceDir?: string | null;
  restartCount: number;
  preferences?: TerminalPreferences;
  onSelectionChange?: (selection: string) => void;
}): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fitAddonRef = useRef<{ fit: () => void } | null>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const getPtyWsUrlRef = useRef(getPtyWsUrl);
  const getPtyWsProtocolsRef = useRef(getPtyWsProtocols);
  const onSelectionChangeRef = useRef(onSelectionChange);
  getPtyWsUrlRef.current = getPtyWsUrl;
  getPtyWsProtocolsRef.current = getPtyWsProtocols;
  onSelectionChangeRef.current = onSelectionChange;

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
    ]).then(([xtermMod, fitMod, linksMod]) => {
      if (disposed || !hostRef.current) return;

      const isLight = preferences?.theme === "daylight";
      const terminal = new xtermMod.Terminal({
        cursorBlink: preferences?.cursorBlink ?? true,
        cursorStyle: preferences?.cursorStyle ?? "block",
        scrollback: preferences?.scrollback ?? 5000,
        fontSize: preferences?.fontSize ?? 12,
        fontFamily:
          '"JetBrains Mono Variable", "SF Mono", "JetBrains Mono", Menlo, monospace',
        theme: isLight
          ? {
              background: "#f4f4f5",
              foreground: "#18181b",
              cursor: "#0f766e",
              selectionBackground: "rgba(15, 118, 110, 0.22)",
            }
          : {
              background: "#0a0b0d",
              foreground: "#ecedef",
              cursor: "#2dd4bf",
              selectionBackground: "rgba(45, 212, 191, 0.24)",
            },
      });
      const fitAddon = new fitMod.FitAddon();
      terminal.loadAddon(fitAddon);
      terminal.loadAddon(new linksMod.WebLinksAddon());
      hostRef.current.innerHTML = "";
      terminal.open(hostRef.current);
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit before layout
      }

      term = terminal;
      termRef.current = terminal;
      fitAddonRef.current = fitAddon;

      terminal.onSelectionChange(() => {
        const sel = terminal.getSelection();
        onSelectionChangeRef.current?.(sel);
      });

      const cols = Math.max(40, terminal.cols || 80);
      const rows = Math.max(10, terminal.rows || 24);
      const url = getPtyWsUrlRef.current(
        cols,
        rows,
        workspaceDir ?? undefined,
        remotePtyId,
      );
      const protocols = getPtyWsProtocolsRef.current?.();
      ws =
        protocols && protocols.length > 0
          ? new WebSocket(url, protocols)
          : new WebSocket(url);

      ws.onopen = () => {
        if (disposed) return;
        terminal.focus();
      };

      ws.onmessage = (event) => {
        if (disposed) return;
        const raw = String(event.data);
        try {
          const parsed = JSON.parse(raw) as {
            type?: string;
            data?: string;
            exitCode?: number;
          };
          if (
            (parsed.type === "output" || parsed.type === "scrollback") &&
            typeof parsed.data === "string"
          ) {
            terminal.write(parsed.data);
          } else if (parsed.type === "exit") {
            terminal.writeln(
              `\r\n\x1b[90m[shell exited with code ${parsed.exitCode ?? 0}]\x1b[0m`,
            );
          }
        } catch {
          terminal.write(raw);
        }
      };

      ws.onerror = () => {
        if (!disposed) {
          terminal.writeln(
            "\r\n\x1b[33m[terminal connection error — click restart to reconnect]\x1b[0m",
          );
        }
      };

      terminal.onData((data) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input", data }));
        }
      });

      terminal.onResize(({ cols: nextCols, rows: nextRows }) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({ type: "resize", cols: nextCols, rows: nextRows }),
          );
        }
      });

      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          try {
            fitAddon.fit();
          } catch {
            // Ignore hidden resize
          }
        });
        resizeObserver.observe(hostRef.current);
      }
    });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      // Detach cleanly without killing persistent daemon-owned PTYs when remotePtyId is set
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore close error
        }
      }
      term?.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [
    tabId,
    remotePtyId,
    workspaceDir,
    restartCount,
    preferences?.theme,
    preferences?.fontSize,
    preferences?.cursorBlink,
    preferences?.cursorStyle,
    preferences?.scrollback,
  ]);

  useEffect(() => {
    if (active && visible) {
      setTimeout(() => {
        try {
          fitAddonRef.current?.fit();
        } catch {
          // Ignore
        }
      }, 40);
    }
  }, [active, visible]);

  return (
    <div
      ref={hostRef}
      className="xterm-host"
      style={{ display: active ? "block" : "none" }}
    />
  );
}

/**
 * Persistent Integrated Terminal Dock (E07-S01..S03):
 * - Stays mounted & alive when collapsed (`display: none`) so toggling ⌘J never kills shells
 * - Per-tab restart (restarting Tab 1 never resets Tab 2)
 * - Persistent `PtyHost` integration when available with `/ws/pty` fallback
 * - Redundant *Tool Runs* & *Daemon Logs* tabs removed; supports read-only attached task log tab
 * - `"Send selection to agent"` button attaches highlighted terminal output to SmartComposer
 */
export function XtermTerminal({
  visible = true,
  activeTab,
  getPtyWsUrl,
  getPtyWsProtocols,
  workspaceDir,
  preferences,
  attachedTaskLog,
  onCreatePty,
  onRestartPty,
  onDeletePty,
  onSendSelectionToAgent,
  onCloseAttachedTask,
  onChangeTab,
  onCloseDock,
}: XtermTerminalProps): React.JSX.Element {
  const [ptyTabs, setPtyTabs] = useState<PtyTabSession[]>([
    { id: "pty-1", label: "zsh", restartCount: 0 },
  ]);
  const [activePtyId, setActivePtyId] = useState("pty-1");
  const [selectionText, setSelectionText] = useState("");
  const [viewingTaskLog, setViewingTaskLog] = useState(false);
  const [hasOpenedOnce, setHasOpenedOnce] = useState(visible);

  useEffect(() => {
    if (visible && !hasOpenedOnce) {
      setHasOpenedOnce(true);
    }
  }, [visible, hasOpenedOnce]);

  useEffect(() => {
    if (attachedTaskLog) {
      setViewingTaskLog(true);
    }
  }, [attachedTaskLog?.taskId]);

  const addPtyTab = async () => {
    const num = ptyTabs.length + 1;
    const created = onCreatePty ? await onCreatePty(workspaceDir ?? undefined) : null;
    const id = created?.ptyId ?? `pty-${Date.now()}`;
    setPtyTabs((prev) => [
      ...prev,
      {
        id,
        label: `zsh ${num}`,
        remotePtyId: created?.ptyId,
        restartCount: 0,
      },
    ]);
    setActivePtyId(id);
    setViewingTaskLog(false);
    onChangeTab("pty");
  };

  const restartActiveTab = async () => {
    const target = ptyTabs.find((t) => t.id === activePtyId);
    if (!target) return;
    if (target.remotePtyId && onRestartPty) {
      await onRestartPty(target.remotePtyId);
    }
    setPtyTabs((prev) =>
      prev.map((t) =>
        t.id === activePtyId ? { ...t, restartCount: t.restartCount + 1 } : t,
      ),
    );
  };

  const closePtyTab = async (id: string) => {
    const target = ptyTabs.find((t) => t.id === id);
    if (target?.remotePtyId && onDeletePty) {
      await onDeletePty(target.remotePtyId);
    }
    setPtyTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (next.length === 0) {
        const fresh: PtyTabSession = {
          id: `pty-${Date.now()}`,
          label: "zsh",
          restartCount: 0,
        };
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
    <section
      className="bottom-dock"
      aria-label="Terminal"
      style={{ display: visible ? "flex" : "none" }}
    >
      <div className="bottom-dock-bar">
        <div className="bottom-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={!viewingTaskLog}
            className={`dock-tab ${!viewingTaskLog ? "is-active" : ""}`}
            onClick={() => {
              setViewingTaskLog(false);
              onChangeTab("pty");
            }}
          >
            <Icon icon={TerminalSquare} size="meta" />
            <span>Terminal</span>
          </button>

          {attachedTaskLog && (
            <div className={`pty-subtab ${viewingTaskLog ? "is-active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={viewingTaskLog}
                className="pty-subtab-btn"
                onClick={() => setViewingTaskLog(true)}
              >
                Task: {attachedTaskLog.title}
              </button>
              {onCloseAttachedTask && (
                <button
                  type="button"
                  className="pty-subtab-close"
                  aria-label="Close task output tab"
                  onClick={() => {
                    setViewingTaskLog(false);
                    onCloseAttachedTask();
                  }}
                >
                  <Icon icon={X} size="meta" />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="pty-tab-controls">
          {!viewingTaskLog &&
            ptyTabs.map((tab) => (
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
                  onClick={() => void closePtyTab(tab.id)}
                  title="Close shell"
                  aria-label={`Close ${tab.label}`}
                >
                  <Icon icon={Trash2} size="meta" />
                </button>
              </div>
            ))}

          {selectionText.trim().length > 0 && onSendSelectionToAgent && (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={() => {
                onSendSelectionToAgent(selectionText.trim());
                setSelectionText("");
              }}
            >
              <Icon icon={Send} size="meta" />
              <span>Send selection to agent</span>
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            onClick={() => void addPtyTab()}
            title="New Terminal"
            aria-label="New Terminal"
          >
            <Icon icon={Plus} size="meta" />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void restartActiveTab()}
            title="Restart Active Shell"
            aria-label="Restart Active Shell"
          >
            <Icon icon={RotateCw} size="meta" />
          </button>
          {onCloseDock && (
            <button
              type="button"
              className="icon-btn"
              onClick={onCloseDock}
              title="Hide Terminal (⌘J)"
              aria-label="Hide Terminal"
            >
              <Icon icon={X} size="meta" />
            </button>
          )}
        </div>
      </div>

      <div className="bottom-dock-body">
        <div
          className="pty-container"
          style={{ display: viewingTaskLog ? "none" : "block" }}
        >
          {hasOpenedOnce &&
            ptyTabs.map((tab) => (
              <SinglePtyInstance
                key={tab.id}
                tabId={tab.id}
                remotePtyId={tab.remotePtyId}
                active={tab.id === activePtyId}
                visible={visible && !viewingTaskLog}
                getPtyWsUrl={getPtyWsUrl}
                getPtyWsProtocols={getPtyWsProtocols}
                workspaceDir={workspaceDir}
                restartCount={tab.restartCount}
                preferences={preferences}
                onSelectionChange={setSelectionText}
              />
            ))}
        </div>

        {viewingTaskLog && attachedTaskLog && (
          <div className="dock-list-scroll logs-mono">
            <pre className="terminal-pre">
              {attachedTaskLog.output ||
                (attachedTaskLog.status === "running"
                  ? "Waiting for task output…"
                  : "Task finished with no output.")}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
