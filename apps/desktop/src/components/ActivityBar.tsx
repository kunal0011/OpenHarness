import React from "react";
import {
  Clock,
  Files,
  GitBranch,
  Globe,
  Inbox,
  Settings,
  Store,
} from "lucide-react";
import type { ActivityView } from "../lib/types";
import { HarnessLogo } from "./HarnessLogo";

export interface ActivityBarProps {
  activeView: ActivityView;
  inboxCount?: number;
  gitChangesCount: number;
  spacesCount: number;
  cronCount: number;
  onSelectView: (view: ActivityView) => void;
}

const PRIMARY_ITEMS: ReadonlyArray<{
  id: ActivityView;
  label: string;
  Icon: React.ComponentType<{ size?: number }>;
}> = [
  {
    id: "agent",
    label: "Projects & Threads",
    Icon: ({ size = 18 }) => <HarnessLogo size={size} variant="mark" />,
  },
  { id: "inbox", label: "Agent Inbox", Icon: Inbox },
  { id: "explorer", label: "File Explorer", Icon: Files },
  { id: "git", label: "Source Control & Diffs", Icon: GitBranch },
  { id: "marketplace", label: "Marketplace & Skills", Icon: Store },
  { id: "spaces", label: "Remote Spaces", Icon: Globe },
  { id: "automations", label: "Automations & Cron", Icon: Clock },
];

export const ActivityBar = React.memo(function ActivityBar({
  activeView,
  inboxCount = 0,
  gitChangesCount,
  spacesCount,
  cronCount,
  onSelectView,
}: ActivityBarProps): React.JSX.Element {
  return (
    <nav className="activity-bar" aria-label="Workbench Activity Bar">
      <div className="activity-top">
        {PRIMARY_ITEMS.map(({ id, label, Icon }) => {
          const active = activeView === id;
          const badge =
            id === "inbox" && inboxCount > 0
              ? inboxCount
              : id === "git" && gitChangesCount > 0
                ? gitChangesCount
                : id === "spaces" && spacesCount > 0
                  ? spacesCount
                  : id === "automations" && cronCount > 0
                    ? cronCount
                    : null;
          return (
            <button
              key={id}
              type="button"
              className={`activity-btn ${active ? "is-active" : ""}`}
              onClick={() => onSelectView(id)}
              title={label}
              aria-label={label}
            >
              <Icon size={18} />
              {badge !== null && <span className="activity-badge">{badge}</span>}
            </button>
          );
        })}
      </div>

      <div className="activity-bottom">
        <button
          type="button"
          className={`activity-btn ${activeView === "settings" ? "is-active" : ""}`}
          onClick={() => onSelectView("settings")}
          title="Settings & Providers"
          aria-label="Settings & Providers"
        >
          <Settings size={18} />
        </button>
      </div>
    </nav>
  );
});
