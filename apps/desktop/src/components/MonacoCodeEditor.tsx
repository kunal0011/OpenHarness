import React, { useEffect, useRef } from "react";
import { Bot, FileCode2, Save, X } from "lucide-react";
import type { WorkbenchThemeId } from "../lib/settings-store";
import type { OpenEditorTab } from "../lib/types";

export interface MonacoEditorPreferences {
  theme?: WorkbenchThemeId;
  fontSize?: number;
  tabSize?: 2 | 4;
  wordWrap?: "on" | "off";
  minimap?: boolean;
  lineNumbers?: "on" | "relative" | "off";
}

export interface MonacoCodeEditorProps {
  tabs: readonly OpenEditorTab[];
  activePath?: string;
  preferences?: MonacoEditorPreferences;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onAttachToAgent?: (path: string) => void;
  onCursorChange?: (pos: { line: number; column: number }) => void;
}

let monacoConfigured = false;

async function loadMonacoModule(): Promise<typeof import("monaco-editor")> {
  const monaco = await import("monaco-editor");
  if (!monacoConfigured && typeof window !== "undefined") {
    monacoConfigured = true;
    const [
      { default: EditorWorker },
      { default: JsonWorker },
      { default: CssWorker },
      { default: HtmlWorker },
      { default: TsWorker },
    ] = await Promise.all([
      import("monaco-editor/esm/vs/editor/editor.worker?worker"),
      import("monaco-editor/esm/vs/language/json/json.worker?worker"),
      import("monaco-editor/esm/vs/language/css/css.worker?worker"),
      import("monaco-editor/esm/vs/language/html/html.worker?worker"),
      import("monaco-editor/esm/vs/language/typescript/ts.worker?worker"),
    ]);

    const g = globalThis as unknown as {
      MonacoEnvironment?: {
        getWorker: (_moduleId: string, label: string) => Worker;
      };
    };
    g.MonacoEnvironment = {
      getWorker(_moduleId: string, label: string) {
        if (label === "json") return new JsonWorker();
        if (label === "css" || label === "scss" || label === "less") {
          return new CssWorker();
        }
        if (label === "html" || label === "handlebars" || label === "razor") {
          return new HtmlWorker();
        }
        if (label === "typescript" || label === "javascript") {
          return new TsWorker();
        }
        return new EditorWorker();
      },
    };

    monaco.editor.defineTheme("harness-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": "#0b0e14",
        "editor.lineHighlightBackground": "#131926",
        "editorLineNumber.foreground": "#475569",
        "editorLineNumber.activeForeground": "#94a3b8",
        "editor.selectionBackground": "#1d4ed855",
      },
    });
  }
  return monaco;
}

export function MonacoCodeEditor({
  tabs,
  activePath,
  preferences,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveFile,
  onAttachToAgent,
  onCursorChange,
}: MonacoCodeEditorProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<import("monaco-editor").editor.IStandaloneCodeEditor | null>(
    null,
  );
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  const activeTab = tabs.find((t) => t.path === activePath) ?? tabs[0];
  const onChangeRef = useRef(onChangeContent);
  onChangeRef.current = onChangeContent;
  const onSaveRef = useRef(onSaveFile);
  onSaveRef.current = onSaveFile;
  const activePathRef = useRef(activeTab?.path);
  activePathRef.current = activeTab?.path;

  useEffect(() => {
    if (typeof window === "undefined" || !containerRef.current) {
      return;
    }
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;

    void loadMonacoModule().then((monaco) => {
      if (disposed || !containerRef.current) return;
      monacoRef.current = monaco;
      const editor = monaco.editor.create(containerRef.current, {
        value: activeTab?.content ?? "",
        language: activeTab?.language ?? "plaintext",
        theme: preferences?.theme === "daylight" ? "vs" : "harness-dark",
        automaticLayout: true,
        minimap: { enabled: preferences?.minimap ?? true },
        fontSize: preferences?.fontSize ?? 13,
        lineHeight: 20,
        fontFamily:
          '"JetBrains Mono", "SF Mono", "Fira Code", Menlo, Consolas, monospace',
        tabSize: preferences?.tabSize ?? 2,
        wordWrap: preferences?.wordWrap ?? "off",
        lineNumbers: preferences?.lineNumbers ?? "on",
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        cursorBlinking: "smooth",
        readOnly: Boolean(activeTab?.binary),
      });
      editorRef.current = editor;

      editor.onDidChangeModelContent(() => {
        const currentPath = activePathRef.current;
        if (currentPath) {
          onChangeRef.current(currentPath, editor.getValue());
        }
      });

      editor.onDidChangeCursorPosition((ev) => {
        onCursorChange?.({
          line: ev.position.lineNumber,
          column: ev.position.column,
        });
      });

      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        if (activePathRef.current) {
          onSaveRef.current(activePathRef.current);
        }
      });

      resizeObserver = new ResizeObserver(() => {
        editor.layout();
      });
      resizeObserver.observe(containerRef.current);
    });

    useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !preferences) return;
    monaco.editor.setTheme(
      preferences.theme === "daylight" ? "vs" : "harness-dark",
    );
    editor.updateOptions({
      fontSize: preferences.fontSize ?? 13,
      tabSize: preferences.tabSize ?? 2,
      wordWrap: preferences.wordWrap ?? "off",
      minimap: { enabled: preferences.minimap ?? true },
      lineNumbers: preferences.lineNumbers ?? "on",
    });
  }, [
    preferences?.theme,
    preferences?.fontSize,
    preferences?.tabSize,
    preferences?.wordWrap,
    preferences?.minimap,
    preferences?.lineNumbers,
  ]);

  return () => {
      disposed = true;
      resizeObserver?.disconnect();
      editorRef.current?.dispose();
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !activeTab) return;

    const model = editor.getModel();
    if (model) {
      if (editor.getValue() !== activeTab.content) {
        editor.setValue(activeTab.content);
      }
      monaco.editor.setModelLanguage(model, activeTab.language || "plaintext");
      editor.updateOptions({ readOnly: activeTab.binary });
    }
  }, [activeTab?.path, activeTab?.language, activeTab?.binary]);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !preferences) return;
    monaco.editor.setTheme(
      preferences.theme === "daylight" ? "vs" : "harness-dark",
    );
    editor.updateOptions({
      fontSize: preferences.fontSize ?? 13,
      tabSize: preferences.tabSize ?? 2,
      wordWrap: preferences.wordWrap ?? "off",
      minimap: { enabled: preferences.minimap ?? true },
      lineNumbers: preferences.lineNumbers ?? "on",
    });
  }, [
    preferences?.theme,
    preferences?.fontSize,
    preferences?.tabSize,
    preferences?.wordWrap,
    preferences?.minimap,
    preferences?.lineNumbers,
  ]);

  return (
    <section className="editor-pane" aria-label="Monaco Code Editor">
      <div className="editor-tabs-bar">
        <div className="editor-tabs-scroll" role="tablist">
          {tabs.map((tab) => {
            const isActive = tab.path === activeTab?.path;
            useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !preferences) return;
    monaco.editor.setTheme(
      preferences.theme === "daylight" ? "vs" : "harness-dark",
    );
    editor.updateOptions({
      fontSize: preferences.fontSize ?? 13,
      tabSize: preferences.tabSize ?? 2,
      wordWrap: preferences.wordWrap ?? "off",
      minimap: { enabled: preferences.minimap ?? true },
      lineNumbers: preferences.lineNumbers ?? "on",
    });
  }, [
    preferences?.theme,
    preferences?.fontSize,
    preferences?.tabSize,
    preferences?.wordWrap,
    preferences?.minimap,
    preferences?.lineNumbers,
  ]);

  return (
              <div
                key={tab.path}
                role="tab"
                aria-selected={isActive}
                className={`editor-tab ${isActive ? "is-active" : ""}`}
              >
                <button
                  type="button"
                  className="editor-tab-main"
                  onClick={() => onSelectTab(tab.path)}
                  title={tab.path}
                >
                  <FileCode2 size={13} />
                  <span>{tab.name}</span>
                  {tab.dirty && <span className="dirty-dot" title="Unsaved changes" />}
                </button>
                <button
                  type="button"
                  className="editor-tab-close"
                  onClick={() => onCloseTab(tab.path)}
                  aria-label={`Close ${tab.name}`}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>

        {activeTab && (
          <div className="editor-actions">
            {onAttachToAgent && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onAttachToAgent(activeTab.path)}
                title="Attach active file to Agent HQ prompt"
              >
                <Bot size={12} />
                <span>Ask Agent</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!activeTab.dirty}
              onClick={() => onSaveFile(activeTab.path)}
              title="Save File (⌘S)"
            >
              <Save size={12} />
              <span>Save</span>
            </button>
          </div>
        )}
      </div>

      {!activeTab ? (
        <div className="editor-empty">
          <FileCode2 size={28} />
          <p>Select a file from the Explorer or switch to Agent HQ.</p>
          <span className="hint-text">⌘K to quick-open any file or command</span>
        </div>
      ) : activeTab.binary ? (
        <div className="editor-empty">
          <p>Binary file ({activeTab.path}) cannot be edited in text mode.</p>
        </div>
      ) : (
        <div ref={containerRef} className="monaco-mount" />
      )}
    </section>
  );
}
