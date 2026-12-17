import React, { useEffect, useRef, useState } from "react";
import { GitFork, Pencil, RotateCcw } from "lucide-react";
import type { ThreadProgressState } from "../lib/types";
import { Icon } from "./Icon";

export interface ConversationTurnDot {
  id: string;
  index: number;
  prompt: string;
  checkpointId?: string;
  state: ThreadProgressState;
}

export interface ConversationTurnRailProps {
  turns: readonly ConversationTurnDot[];
  activeTurnId: string;
  /** Override 1-turn threshold (e.g. for focused unit tests). Defaults to 1. */
  minTurnsToShow?: number;
  /** Collapse earlier turns into grouped single lines once turns exceed this threshold. Defaults to 5. */
  collapseThreshold?: number;
  /** Maximum turns per collapsed single-line group. Defaults to 5. */
  groupSize?: number;
  onSelectTurn: (turnId: string) => void;
  onRestoreBoth?: (checkpointId: string) => void;
  onRestoreCodeOnly?: (checkpointId: string) => void;
  onFork?: (checkpointId: string) => void;
  onEditAndResubmit?: (prompt: string) => void;
}

interface TurnGroupSegment {
  kind: "group";
  id: string;
  startIndex: number;
  endIndex: number;
  turns: readonly ConversationTurnDot[];
}

interface TurnDotSegment {
  kind: "dot";
  turn: ConversationTurnDot;
}

type RailSegment = TurnGroupSegment | TurnDotSegment;

function buildRailSegments(
  turns: readonly ConversationTurnDot[],
  collapseThreshold: number,
  groupSize: number,
): RailSegment[] {
  if (turns.length <= collapseThreshold) {
    return turns.map((turn) => ({ kind: "dot", turn }));
  }

  const segments: RailSegment[] = [];
  const collapsedCount = turns.length - 1;
  const safeGroupSize = Math.max(2, groupSize);
  for (let i = 0; i < collapsedCount; i += safeGroupSize) {
    const chunk = turns.slice(i, Math.min(i + safeGroupSize, collapsedCount));
    if (chunk.length === 1) {
      segments.push({ kind: "dot", turn: chunk[0]! });
    } else {
      const startIndex = chunk[0]!.index;
      const endIndex = chunk[chunk.length - 1]!.index;
      segments.push({
        kind: "group",
        id: `group-${startIndex}-${endIndex}`,
        startIndex,
        endIndex,
        turns: chunk,
      });
    }
  }
  const latest = turns[turns.length - 1];
  if (latest) {
    segments.push({ kind: "dot", turn: latest });
  }
  return segments;
}

/**
 * Right-gutter turn minimap:
 * - Shows every prompt in the active thread as a dot on the right side
 * - When turns exceed `collapseThreshold` (5), collapses earlier turns into single vertical line segments
 * - Hovering a collapsed line reveals an attached sidebar menu listing every prompt in that group
 * - Clicking a turn dot scrolls to it and opens a checkpoint time-travel popover
 */
export const ConversationTurnRail = React.memo(function ConversationTurnRail({
  turns,
  activeTurnId,
  minTurnsToShow = 1,
  collapseThreshold = 5,
  groupSize = 5,
  onSelectTurn,
  onRestoreBoth,
  onRestoreCodeOnly,
  onFork,
  onEditAndResubmit,
}: ConversationTurnRailProps): React.JSX.Element | null {
  const navRef = useRef<HTMLElement | null>(null);
  const railDotsRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [popoverTurnId, setPopoverTurnId] = useState<string | null>(null);
  const [hoveredGroupId, setHoveredGroupId] = useState<string | null>(null);

  const clearHoverCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openGroupMenu = (groupId: string) => {
    clearHoverCloseTimer();
    setHoveredGroupId(groupId);
  };

  const scheduleCloseGroupMenu = (groupId: string) => {
    clearHoverCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      setHoveredGroupId((curr) => (curr === groupId ? null : curr));
    }, 180);
  };

  useEffect(() => {
    return () => clearHoverCloseTimer();
  }, []);

  useEffect(() => {
    const rail = railDotsRef.current;
    if (!rail) return;
    const activeBtn = rail.querySelector<HTMLElement>(
      ".thread-dot-btn.is-active, .turn-rail-group-btn.is-active",
    );
    if (!activeBtn) return;
    const top = activeBtn.offsetTop;
    const bottom = top + activeBtn.offsetHeight;
    if (top < rail.scrollTop || bottom > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = Math.max(
        0,
        top - rail.clientHeight / 2 + activeBtn.offsetHeight / 2,
      );
    }
  }, [activeTurnId, turns.length]);

  useEffect(() => {
    if (!popoverTurnId && !hoveredGroupId) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (navRef.current && !navRef.current.contains(e.target as Node)) {
        setPopoverTurnId(null);
        setHoveredGroupId(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPopoverTurnId(null);
        setHoveredGroupId(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [popoverTurnId, hoveredGroupId]);

  if (turns.length < minTurnsToShow) {
    return null;
  }

  const segments = buildRailSegments(turns, collapseThreshold, groupSize);
  const activePopoverTurn = turns.find((t) => t.id === popoverTurnId);
  const activeHoveredGroup = segments.find(
    (s): s is TurnGroupSegment => s.kind === "group" && s.id === hoveredGroupId,
  );

  return (
    <nav
      ref={navRef}
      className="chat-turn-rail is-left-gutter"
      role="tablist"
      aria-orientation="vertical"
      aria-label="Conversation turn minimap"
    >
      <div className="chat-turn-rail-dots" ref={railDotsRef}>
        {segments.map((segment) => {
          if (segment.kind === "group") {
            const hasActive = segment.turns.some((t) => t.id === activeTurnId);
            const hasRunning = segment.turns.some((t) => t.state === "running");
            const hasError = segment.turns.some((t) => t.state === "error");
            const groupState: ThreadProgressState = hasRunning
              ? "running"
              : hasError
                ? "error"
                : "idle";
            const rangeLabel = `Turns ${segment.startIndex + 1}–${segment.endIndex + 1}`;
            return (
              <div
                key={segment.id}
                className="turn-rail-group-wrap"
                onMouseEnter={() => openGroupMenu(segment.id)}
                onMouseLeave={() => scheduleCloseGroupMenu(segment.id)}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={hasActive}
                  aria-expanded={hoveredGroupId === segment.id}
                  aria-label={`${rangeLabel} (${segment.turns.length} prompts)`}
                  title={`${rangeLabel} (${segment.turns.length} prompts)`}
                  className={`turn-rail-group-btn is-${groupState}${hasActive ? " is-active" : ""}`}
                  onFocus={() => openGroupMenu(segment.id)}
                  onClick={() => {
                    const target =
                      segment.turns.find((t) => t.id === activeTurnId) ??
                      segment.turns[segment.turns.length - 1];
                    if (target) {
                      onSelectTurn(target.id);
                    }
                    setHoveredGroupId((curr) =>
                      curr === segment.id ? null : segment.id,
                    );
                  }}
                >
                  <span className="turn-rail-group-line" aria-hidden="true" />
                </button>
              </div>
            );
          }

          const { turn } = segment;
          const active = turn.id === activeTurnId;
          const preview = turn.prompt.replace(/\s+/g, " ").trim().slice(0, 80);
          return (
            <button
              key={turn.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={`Question ${turn.index + 1}: ${preview || "Turn"}`}
              className={`thread-dot-btn is-${turn.state}${active ? " is-active" : ""}`}
              onClick={() => {
                onSelectTurn(turn.id);
                setPopoverTurnId((prev) => (prev === turn.id ? null : turn.id));
              }}
              title={`Turn ${turn.index + 1}: ${preview || "Turn"}`}
            >
              <span
                className={`progress-dot state-${turn.state}${active ? " is-active" : ""}`}
                aria-hidden="true"
              />
              <span className="sr-only">
                Question {turn.index + 1}: {preview || "Turn"}
              </span>
            </button>
          );
        })}
      </div>

      {activeHoveredGroup && (
        <div
          className="turn-rail-group-menu"
          role="menu"
          aria-label={`Turns ${activeHoveredGroup.startIndex + 1}–${activeHoveredGroup.endIndex + 1} prompts`}
          onMouseEnter={() => openGroupMenu(activeHoveredGroup.id)}
          onMouseLeave={() => scheduleCloseGroupMenu(activeHoveredGroup.id)}
        >
          <div className="turn-rail-group-menu-header">
            <span>
              Turns {activeHoveredGroup.startIndex + 1}–{activeHoveredGroup.endIndex + 1}
            </span>
            <span className="turn-rail-group-menu-count">
              {activeHoveredGroup.turns.length} prompts
            </span>
          </div>
          <div className="turn-rail-group-menu-list">
            {activeHoveredGroup.turns.map((turn) => {
              const active = turn.id === activeTurnId;
              const summary =
                turn.prompt.replace(/\s+/g, " ").trim().slice(0, 96) ||
                `Turn ${turn.index + 1}`;
              return (
                <button
                  key={turn.id}
                  type="button"
                  role="menuitem"
                  className={`turn-rail-group-menu-item${active ? " is-active" : ""}`}
                  onClick={() => {
                    onSelectTurn(turn.id);
                    setPopoverTurnId(turn.id);
                    setHoveredGroupId(null);
                  }}
                >
                  <span
                    className={`progress-dot state-${turn.state}${active ? " is-active" : ""}`}
                    aria-hidden="true"
                  />
                  <span className="turn-rail-group-menu-index">
                    {turn.index + 1}.
                  </span>
                  <span className="turn-rail-group-menu-text">{summary}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {activePopoverTurn && (
        <div
          className="turn-rail-popover"
          role="menu"
          aria-label={`Turn ${activePopoverTurn.index + 1} actions`}
        >
          <div className="turn-rail-popover-title">
            Turn {activePopoverTurn.index + 1}
          </div>
          <div className="turn-rail-popover-preview">
            {activePopoverTurn.prompt.slice(0, 90)}
          </div>
          <div className="turn-rail-popover-actions">
            <button
              type="button"
              role="menuitem"
              className="thread-row-menu-item"
              onClick={() => {
                onSelectTurn(activePopoverTurn.id);
                setPopoverTurnId(null);
              }}
            >
              <span>Scroll to turn</span>
            </button>
            {activePopoverTurn.checkpointId && onRestoreBoth && (
              <button
                type="button"
                role="menuitem"
                className="thread-row-menu-item"
                onClick={() => {
                  onRestoreBoth(activePopoverTurn.checkpointId!);
                  setPopoverTurnId(null);
                }}
              >
                <Icon icon={RotateCcw} size="meta" />
                <span>Restore code &amp; chat</span>
              </button>
            )}
            {activePopoverTurn.checkpointId && onRestoreCodeOnly && (
              <button
                type="button"
                role="menuitem"
                className="thread-row-menu-item"
                onClick={() => {
                  onRestoreCodeOnly(activePopoverTurn.checkpointId!);
                  setPopoverTurnId(null);
                }}
              >
                <Icon icon={RotateCcw} size="meta" />
                <span>Restore code only</span>
              </button>
            )}
            {activePopoverTurn.checkpointId && onFork && (
              <button
                type="button"
                role="menuitem"
                className="thread-row-menu-item"
                onClick={() => {
                  onFork(activePopoverTurn.checkpointId!);
                  setPopoverTurnId(null);
                }}
              >
                <Icon icon={GitFork} size="meta" />
                <span>Fork from here</span>
              </button>
            )}
            {onEditAndResubmit && (
              <button
                type="button"
                role="menuitem"
                className="thread-row-menu-item"
                onClick={() => {
                  onEditAndResubmit(activePopoverTurn.prompt);
                  setPopoverTurnId(null);
                }}
              >
                <Icon icon={Pencil} size="meta" />
                <span>Edit &amp; resubmit</span>
              </button>
            )}
          </div>
        </div>
      )}
    </nav>
  );
});
