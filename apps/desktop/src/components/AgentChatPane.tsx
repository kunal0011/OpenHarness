import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FolderGit2,
  Loader2,
  Paperclip,
  Plus,
  Send,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import type {
  ApprovalMode,
  ChatMessageItem,
  DesktopSessionRecord,
  ToolCallCardItem,
} from "../lib/types";

export interface AgentChatPaneProps {
  session?: DesktopSessionRecord;
  messages: readonly ChatMessageItem[];
  promptDraft: string;
  attachedFiles: readonly string[];
  activeEditorPath?: string;
  workspaceDir: string | null;
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  modelId: string;
  availableModels: readonly string[];
  queueMode: "followUp" | "steer";
  showThinkingTraces?: boolean;
  showTokenUsage?: boolean;
  showWelcomePrompts?: boolean;
  statusNote?: string;
  onPromptDraftChange: (value: string) => void;
  onSendPrompt: (overridePrompt?: string) => void;
  onRemoveAttachment: (path: string) => void;
  onAttachActiveFile?: () => void;
  onModeChange: (mode: ApprovalMode) => void;
  onModelChange: (modelId: string) => void;
  onQueueModeChange: (queueMode: "followUp" | "steer") => void;
  onNewThread: () => void;
  onOpenFilePath?: (path: string) => void;
}

const STARTER_PROMPTS: ReadonlyArray<{
  title: string;
  description: string;
  prompt: string;
}> = [
  {
    title: "Architecture Audit",
    description: "Map entrypoints, packages, and data flow in this repo.",
    prompt:
      "Inspect this workspace structure and summarize the key packages, entrypoints, and architecture patterns.",
  },
  {
    title: "Git Diff Review",
    description: "Inspect uncommitted changes and identify risks or regressions.",
    prompt:
      "Review the current uncommitted git changes in this repository and flag any bugs, edge cases, or missing tests.",
  },
  {
    title: "Run & Fix Tests",
    description: "Execute tests inside the sandbox and summarize failures.",
    prompt:
      "Run the relevant unit tests for this workspace and report the exact pass/fail results.",
  },
];

function CodeBlockWithCopy({
  language,
  code,
}: {
  language?: string;
  code: string;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{language || "text"}</span>
        <button
          type="button"
          className="md-copy-btn"
          onClick={handleCopy}
          title="Copy code"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function ToolCallCard({ card }: { card: ToolCallCardItem }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tool-card is-${card.status}`}>
      <button
        type="button"
        className="tool-card-head"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="tool-card-left">
          {card.status === "running" ? (
            <Loader2 size={13} className="spin tool-icon-running" />
          ) : card.status === "completed" ? (
            <CheckCircle2 size={13} className="tool-icon-ok" />
          ) : (
            <XCircle size={13} className="tool-icon-fail" />
          )}
          <Wrench size={12} className="muted-icon" />
          <span className="tool-card-name">{card.toolName}</span>
          <span className="tool-card-args">{card.argsPreview}</span>
        </span>
        <span className="tool-card-right">
          {card.durationMs !== undefined && (
            <span className="tool-card-duration">{card.durationMs}ms</span>
          )}
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>
      {open && (
        <div className="tool-card-body">
          <div className="tool-card-label">Arguments</div>
          <pre className="tool-card-pre">{card.argsPreview}</pre>
          {card.output && (
            <>
              <div className="tool-card-label">Output</div>
              <pre className="tool-card-pre">{card.output}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking-accordion">
      <button
        type="button"
        className="thinking-toggle"
        onClick={() => setOpen((o) => !o)}
      >
        <Brain size={12} />
        <span>Reasoning trace ({text.length} chars)</span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <pre className="thinking-body">{text}</pre>}
    </div>
  );
}

export function AgentChatPane({
  session,
  messages,
  promptDraft,
  attachedFiles,
  activeEditorPath,
  workspaceDir,
  mode,
  approvalModes,
  modelId,
  availableModels,
  queueMode,
  showThinkingTraces = true,
  showTokenUsage = true,
  showWelcomePrompts = true,
  statusNote,
  onPromptDraftChange,
  onSendPrompt,
  onRemoveAttachment,
  onAttachActiveFile,
  onModeChange,
  onModelChange,
  onQueueModeChange,
  onNewThread,
  onOpenFilePath,
}: AgentChatPaneProps): React.JSX.Element {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, messages[messages.length - 1]?.text]);

  return (
    <section className="chat-pane" aria-label="Agent HQ Thread">
      <header className="chat-topbar">
        <div className="chat-thread-meta">
          <Bot size={15} className="accent-icon" />
          <div>
            <div className="chat-thread-title">
              {session?.title || session?.id || "Agent HQ"}
            </div>
            <div className="chat-thread-sub">
              {workspaceDir ?? "No workspace mounted"}
            </div>
          </div>
        </div>

        <div className="chat-controls">
          <div className="control-pill-group">
            <label className="control-label" htmlFor="mode-select">
              Approval
            </label>
            <select
              id="mode-select"
              className="select-input select-input-sm"
              value={mode}
              onChange={(e) => onModeChange(e.target.value as ApprovalMode)}
            >
              {approvalModes.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>

          <div className="control-pill-group">
            <label className="control-label" htmlFor="model-select">
              Model
            </label>
            <select
              id="model-select"
              className="select-input select-input-sm"
              value={modelId}
              onChange={(e) => onModelChange(e.target.value)}
            >
              {availableModels.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onNewThread}
            title="New Agent Thread (⌘N)"
          >
            <Plus size={13} />
            <span>New Thread</span>
          </button>
        </div>
      </header>

      <div className="messages-scroll">
        {messages.length === 0 ? (
          <div className="welcome-stage">
            <div className="welcome-badge">
              <Sparkles size={14} />
              <span>Harness Mission Control</span>
            </div>
            <h1 className="welcome-title">
              Autonomous coding, diffs, and tools in one workspace.
            </h1>
            <p className="welcome-subtitle">
              Switch models seamlessly between local Ollama, Anthropic, OpenAI,
              and Gemini. Every tool execution writes ShadowGit checkpoints you
              can inspect or rewind at any step.
            </p>

            {showWelcomePrompts && (
              <div className="starter-grid">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    className="starter-card"
                    onClick={() => onSendPrompt(item.prompt)}
                  >
                    <div className="starter-title">{item.title}</div>
                    <div className="starter-desc">{item.description}</div>
                  </button>
                ))}
              </div>
            )}

            <div className="welcome-hints">
              <span>
                <kbd className="kbd-chip">⌘K</kbd> Command Palette
              </span>
              <span>
                <kbd className="kbd-chip">⌘J</kbd> PTY Terminal
              </span>
              <span>
                <kbd className="kbd-chip">⌘2</kbd> IDE Split View
              </span>
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <article key={msg.id} className={`message-card role-${msg.role}`}>
              <header className="message-head">
                <span className="message-role">
                  {msg.role === "user"
                    ? "You"
                    : msg.role === "assistant"
                      ? "Harness Agent"
                      : "System"}
                </span>
                {showTokenUsage && msg.usage && (
                  <span className="message-usage">
                    {msg.usage.inputTokens ?? 0} in / {msg.usage.outputTokens ?? 0} out
                  </span>
                )}
              </header>

              {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                <div className="msg-attachments">
                  {msg.attachedFiles.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      className="attachment-chip"
                      onClick={() => onOpenFilePath?.(filePath)}
                    >
                      <FileCode2 size={11} />
                      <span>{filePath}</span>
                    </button>
                  ))}
                </div>
              )}

              {showThinkingTraces && msg.thinking && <ThinkingBlock text={msg.thinking} />}

              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="tool-cards-stack">
                  {msg.toolCalls.map((card) => (
                    <ToolCallCard key={card.id} card={card} />
                  ))}
                </div>
              )}

              <div className="message-markdown">
                {msg.text ? (
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      code({ className, children, ...props }) {
                        const match = /language-(\w+)/.exec(className || "");
                        const raw = String(children).replace(/\n$/, "");
                        if (match || raw.includes("\n")) {
                          return (
                            <CodeBlockWithCopy
                              language={match?.[1]}
                              code={raw}
                            />
                          );
                        }
                        return (
                          <code className="md-inline-code" {...props}>
                            {children}
                          </code>
                        );
                      },
                    }}
                  >
                    {msg.text}
                  </ReactMarkdown>
                ) : (
                  <span className="streaming-placeholder">
                    <Loader2 size={13} className="spin" /> Thinking…
                  </span>
                )}
              </div>
            </article>
          ))
        )}
        <div ref={bottomRef} />
      </div>

      <form
        className="composer-dock"
        onSubmit={(e) => {
          e.preventDefault();
          onSendPrompt();
        }}
      >
        {statusNote && (
          <div className="composer-status-banner">{statusNote}</div>
        )}

        {attachedFiles.length > 0 && (
          <div className="composer-attachments">
            {attachedFiles.map((filePath) => (
              <span key={filePath} className="attachment-chip">
                <FileCode2 size={11} />
                <span>{filePath}</span>
                <button
                  type="button"
                  className="chip-remove"
                  onClick={() => onRemoveAttachment(filePath)}
                  aria-label={`Remove ${filePath}`}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          className="composer-textarea"
          value={promptDraft}
          onChange={(e) => onPromptDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSendPrompt();
            }
          }}
          placeholder="Ask Harness to edit code, review diffs, run tests, or inspect services… (Enter to send, Shift+Enter newline)"
          rows={3}
        />

        <div className="composer-footer">
          <div className="composer-footer-left">
            {activeEditorPath && onAttachActiveFile && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onAttachActiveFile}
                title={`Attach ${activeEditorPath}`}
              >
                <Paperclip size={12} />
                <span>Attach {activeEditorPath.split("/").pop()}</span>
              </button>
            )}
            <span className="composer-meta-pill">
              <FolderGit2 size={11} />
              <span>{modelId}</span>
            </span>
          </div>

          <div className="composer-footer-right">
            <select
              aria-label="Turn Queue Mode"
              className="select-input select-input-sm"
              value={queueMode}
              onChange={(e) =>
                onQueueModeChange(e.target.value as "followUp" | "steer")
              }
            >
              <option value="followUp">Queue: followUp</option>
              <option value="steer">Queue: steer</option>
            </select>

            <button
              type="submit"
              className="btn btn-primary btn-send"
              disabled={!promptDraft.trim()}
            >
              <Send size={13} />
              <span>Send</span>
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
