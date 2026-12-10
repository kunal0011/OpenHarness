import React, { useState } from "react";
import { Globe, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { SpaceSummary } from "../lib/types";

export interface SpacesViewProps {
  spaces: readonly SpaceSummary[];
  onRefresh: () => void;
  onCreateSpace: (input: { name: string; description?: string; repoUrl?: string }) => void;
  onDeleteSpace: (spaceId: string) => void;
  onSelectSpaceSession: (space: SpaceSummary) => void;
}

export function SpacesView({
  spaces,
  onRefresh,
  onCreateSpace,
  onDeleteSpace,
  onSelectSpaceSession,
}: SpacesViewProps): React.JSX.Element {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repoUrl, setRepoUrl] = useState("");

  return (
    <div className="sidebar-panel" aria-label="Remote Cloud Spaces">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Remote Spaces</div>
          <div className="sidebar-panel-sub">
            Multiplayer rooms &amp; remote gVisor containers
          </div>
        </div>
        <button
          type="button"
          className="icon-toggle"
          onClick={onRefresh}
          title="Refresh Spaces"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="panel-scroll">
        <form
          className="mini-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            onCreateSpace({
              name: name.trim(),
              ...(description.trim() ? { description: description.trim() } : {}),
              ...(repoUrl.trim() ? { repoUrl: repoUrl.trim() } : {}),
            });
            setName("");
            setDescription("");
            setRepoUrl("");
          }}
        >
          <label className="field-label">Launch New Space</label>
          <input
            className="text-input text-input-sm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Space name (e.g. api-refactor)"
          />
          <input
            className="text-input text-input-sm"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="Optional git repo URL"
          />
          <input
            className="text-input text-input-sm"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Goal or shared notes"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            <Plus size={12} />
            <span>Create Space</span>
          </button>
        </form>

        {spaces.length === 0 ? (
          <div className="empty-state-compact">
            No active Spaces yet. Create a Space to share context, docs, and multiplayer sessions.
          </div>
        ) : (
          spaces.map((space) => (
            <div key={space.spaceId} className="catalog-card">
              <div className="catalog-card-top">
                <div className="catalog-name">
                  <Globe size={13} />
                  <span>{space.name}</span>
                </div>
                <span className="version-tag">{space.ownerId}</span>
              </div>
              {space.description && (
                <p className="catalog-desc">{space.description}</p>
              )}
              <div className="catalog-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onSelectSpaceSession(space)}
                >
                  Open Room Thread
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onDeleteSpace(space.spaceId)}
                  aria-label={`Delete ${space.name}`}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
