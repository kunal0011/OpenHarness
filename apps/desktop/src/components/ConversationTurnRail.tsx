import React, { useEffect, useRef } from "react";
import type { ThreadProgressState } from "../lib/types";

export interface ConversationTurnDot {
  id: string;
  index: number;
  prompt: string;
  state: ThreadProgressState;
}

export interface ConversationTurnRailProps {
  turns: readonly ConversationTurnDot[];
  activeTurnId: string;
  onSelectTurn: (turnId: string) => void;
}

export const ConversationTurnRail = React.memo(function ConversationTurnRail({
  turns,
  activeTurnId,
  onSelectTurn,
}: ConversationTurnRailProps): React.JSX.Element | null {
  const railDotsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const rail = railDotsRef.current;
    if (!rail) return;
    const activeBtn = rail.querySelector<HTMLElement>(".thread-dot-btn.is-active");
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

  if (turns.length === 0) {
    return null;
  }

  return (
    <nav
      className="chat-turn-rail"
      role="tablist"
      aria-orientation="vertical"
      aria-label="Conversation follow-up turns"
    >
      <div className="chat-turn-rail-dots" ref={railDotsRef}>
        {turns.map((turn) => {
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
              onClick={() => onSelectTurn(turn.id)}
              title={`Q${turn.index + 1}: ${preview || "Question"}`}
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
    </nav>
  );
});
