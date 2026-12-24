import React, { useState } from "react";
import { CheckCircle2, FolderOpen, KeyRound, Sparkles, X } from "lucide-react";
import { HarnessLogo } from "./HarnessLogo";
import { Icon } from "./Icon";

export interface OnboardingModalProps {
  open: boolean;
  workspaceDir: string | null;
  ollamaHost: string;
  onPickWorkspace: () => void;
  onSaveProviderKey: (envVar: string, value: string) => Promise<void> | void;
  onTestConnection: (payload: {
    provider: string;
    apiKey?: string;
    baseUrl?: string;
  }) => Promise<{ ok: boolean; message?: string }>;
  onDismiss: () => void;
}

const PROVIDERS = [
  { id: "anthropic", label: "Anthropic Claude", envVar: "ANTHROPIC_API_KEY", placeholder: "sk-ant-..." },
  { id: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", placeholder: "sk-..." },
  { id: "google", label: "Google Gemini", envVar: "GOOGLE_GENERATIVE_AI_API_KEY", placeholder: "AIza..." },
  { id: "ollama", label: "Local Ollama", envVar: "", placeholder: "http://127.0.0.1:11434" },
] as const;

/**
 * First-run Onboarding Wizard (E10-S03):
 * Workspace picker + Anthropic/OpenAI/Gemini/Ollama provider setup with live Test Connection.
 */
export function OnboardingModal({
  open,
  workspaceDir,
  ollamaHost,
  onPickWorkspace,
  onSaveProviderKey,
  onTestConnection,
  onDismiss,
}: OnboardingModalProps): React.JSX.Element | null {
  const [inputs, setInputs] = useState<Record<string, string>>({
    ollama: ollamaHost,
  });
  const [statuses, setStatuses] = useState<
    Record<string, { state: "idle" | "testing" | "ok" | "error"; text?: string }>
  >({});

  if (!open) return null;

  const handleTest = async (providerId: string, envVar: string) => {
    setStatuses((prev) => ({
      ...prev,
      [providerId]: { state: "testing", text: "Testing…" },
    }));
    const raw = (inputs[providerId] ?? "").trim();
    if (envVar && raw) {
      await onSaveProviderKey(envVar, raw);
    }
    const res = await onTestConnection({
      provider: providerId,
      ...(providerId === "ollama" ? { baseUrl: raw || ollamaHost } : { apiKey: raw }),
    });
    setStatuses((prev) => ({
      ...prev,
      [providerId]: {
        state: res.ok ? "ok" : "error",
        text: res.message || (res.ok ? "Connected" : "Connection failed"),
      },
    }));
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to OpenHarness"
    >
      <div className="modal-card onboarding-modal-card">
        <div className="onboarding-head">
          <div className="onboarding-brand">
            <HarnessLogo size={24} variant="app" />
            <div>
              <h2 className="type-title">Set up OpenHarness Desktop</h2>
              <p className="type-meta">
                Choose a workspace and connect at least one local or cloud model provider.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close onboarding"
            onClick={onDismiss}
          >
            <Icon icon={X} size="ui" />
          </button>
        </div>

        <div className="onboarding-section">
          <div className="onboarding-section-title">1. Workspace folder</div>
          <div className="onboarding-workspace-row">
            <span className="truncate-text type-ui">
              {workspaceDir || "No folder selected"}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={onPickWorkspace}
            >
              <Icon icon={FolderOpen} size="meta" />
              <span>Choose folder</span>
            </button>
          </div>
        </div>

        <div className="onboarding-section">
          <div className="onboarding-section-title">2. Model provider</div>
          <div className="onboarding-provider-grid">
            {PROVIDERS.map((p) => {
              const st = statuses[p.id];
              return (
                <div key={p.id} className="onboarding-provider-card">
                  <div className="onboarding-provider-head">
                    <span className="type-ui">{p.label}</span>
                    {st?.state === "ok" && (
                      <span className="onboarding-status-ok">
                        <Icon icon={CheckCircle2} size="meta" />
                        <span>{st.text}</span>
                      </span>
                    )}
                    {st?.state === "error" && (
                      <span className="onboarding-status-err">{st.text}</span>
                    )}
                  </div>
                  <div className="onboarding-provider-controls">
                    <input
                      type={p.id === "ollama" ? "url" : "password"}
                      className="text-input"
                      value={inputs[p.id] ?? ""}
                      onChange={(e) =>
                        setInputs((prev) => ({ ...prev, [p.id]: e.target.value }))
                      }
                      placeholder={p.placeholder}
                      aria-label={`${p.label} credential`}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      disabled={st?.state === "testing"}
                      onClick={() => void handleTest(p.id, p.envVar)}
                    >
                      <Icon icon={p.id === "ollama" ? Sparkles : KeyRound} size="meta" />
                      <span>
                        {st?.state === "testing" ? "Testing…" : "Test Connection"}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="onboarding-footer">
          <button
            type="button"
            className="btn btn-sm btn-subtle"
            onClick={onDismiss}
          >
            Skip for now
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={onDismiss}
          >
            Start coding
          </button>
        </div>
      </div>
    </div>
  );
}
