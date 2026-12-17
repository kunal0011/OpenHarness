import React from "react";
import type { LucideIcon } from "lucide-react";
import { Icon } from "./Icon";

export interface EmptyStateProps {
  /** Optional 16px Lucide icon rendered in `--text-3`. */
  icon?: LucideIcon;
  /** Single concise sentence rendered in `--text-2`. */
  message: string;
  /** Optional single CTA label. */
  actionLabel?: string;
  /** Optional single CTA handler. */
  onAction?: () => void;
  /** Visual prominence for the optional CTA button. Defaults to `"subtle"`. */
  actionVariant?: "primary" | "subtle";
  className?: string;
}

/**
 * Single calm EmptyState primitive (E08-S04):
 * 16px icon (`text-3`) + one concise sentence (`text-2`) + optional single CTA.
 * Enforces the "never more than one empty state per screen" guideline.
 */
export function EmptyState({
  icon,
  message,
  actionLabel,
  onAction,
  actionVariant = "subtle",
  className = "",
}: EmptyStateProps): React.JSX.Element {
  return (
    <div className={`empty-state ${className}`.trim()} role="region" aria-label={message}>
      {icon && (
        <span className="empty-state-icon" aria-hidden="true">
          <Icon icon={icon} size="ui" />
        </span>
      )}
      <p className="empty-state-message">{message}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          className={`btn empty-state-action ${
            actionVariant === "primary" ? "btn-primary" : "btn-subtle"
          }`}
          onClick={onAction}
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
