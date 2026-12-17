import React, { useEffect, useState } from "react";
import { Globe, Plus, RefreshCw, Send, ShieldAlert, Trash2, Users } from "lucide-react";
import type { RoomApprovalRecord, RoomAwarenessEntry } from "../lib/daemon-client";
import type { SpaceSummary } from "../lib/types";

export interface RoomYjsUpdateEntry {
  actorId: string;
  update: number[];
  receivedAt: number;
}

export interface SpacesViewProps {
  spaces: readonly SpaceSummary[];
  activeRoomSpaceId?: string | null;
  roomAwareness?: readonly RoomAwarenessEntry[];
  roomApprovals?: readonly RoomApprovalRecord[];
  roomSnapshot?: readonly number[];
  roomYjsUpdates?: readonly RoomYjsUpdateEntry[];
  onRefresh: () => void;
  onCreateSpace: (input: { name: string; description?: string; repoUrl?: string }) => void;
  onDeleteSpace: (spaceId: string) => void;
  onSelectSpaceSession: (space: SpaceSummary) => void;
  onResolveRoomApproval?: (
    spaceId: string,
    approvalId: string,
    decision: "allow" | "deny",
  ) => void;
  onSendRoomYjsUpdate?: (
    spaceId: string,
    update: number[] | string,
  ) => Promise<{ applied: boolean; stateVector: number[] } | null> | void;
}

export function SpacesView({
  spaces,
  activeRoomSpaceId,
  roomAwareness = [],
  roomApprovals = [],
  roomSnapshot = [],
  roomYjsUpdates = [],
  onRefresh,
  onCreateSpace,
  onDeleteSpace,
  onSelectSpaceSession,
  onResolveRoomApproval,
  onSendRoomYjsUpdate,
}: SpacesViewProps): React.JSX.Element {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [crdtNoteDraft, setCrdtNoteDraft] = useState("");
  const [liveYjsUpdates, setLiveYjsUpdates] = useState<
    Array<{ spaceId: string; actorId: string; update: number[]; receivedAt: number }>
  >([]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleIncoming = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          spaceId?: string;
          actorId?: string;
          update?: number[];
        }>
      ).detail;
      if (!detail?.spaceId || !Array.isArray(detail.update)) return;
      setLiveYjsUpdates((prev) => [
        ...prev.slice(-24),
        {
          spaceId: detail.spaceId!,
          actorId: detail.actorId ?? "peer",
          update: detail.update!,
          receivedAt: Date.now(),
        },
      ]);
    };
    window.addEventListener("harness:room-yjs-updated", handleIncoming);
    return () =>
      window.removeEventListener("harness:room-yjs-updated", handleIncoming);
  }, []);

  const dispatchYjsUpdate = (spaceId: string, noteText: string) => {
    const clean = noteText.trim();
    if (!clean) return;
    const bytes = Array.from(new TextEncoder().encode(clean));
    if (onSendRoomYjsUpdate) {
      void onSendRoomYjsUpdate(spaceId, bytes);
    } else if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("harness:room-yjs-send", {
          detail: { spaceId, update: bytes },
        }),
      );
    }
    setCrdtNoteDraft("");
  };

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
          spaces.map((space) => {
            const isJoined = activeRoomSpaceId === space.spaceId;
            return (
              <div key={space.spaceId} className="catalog-card">
                <div className="catalog-card-top">
                  <div className="catalog-name">
                    <Globe size={13} />
                    <span>{space.name}</span>
                  </div>
                  <span className="version-tag">
                    {isJoined ? "Connected" : space.ownerId}
                  </span>
                </div>
                {space.description && (
                  <p className="catalog-desc">{space.description}</p>
                )}
                {isJoined && roomAwareness.length > 0 && (
                  <div className="catalog-desc">
                    <Users size={11} />{" "}
                    {roomAwareness.length} active{" "}
                    {roomAwareness.length === 1 ? "peer" : "peers"}:{" "}
                    {roomAwareness.map((a) => a.userId || a.actorId).join(", ")}
                  </div>
                )}
                {isJoined && (() => {
                  const spaceLiveUpdates = liveYjsUpdates.filter(
                    (u) => u.spaceId === space.spaceId,
                  );
                  const allUpdates =
                    roomYjsUpdates.length > 0 ? roomYjsUpdates : spaceLiveUpdates;
                  const latest = allUpdates[allUpdates.length - 1];
                  return (
                    <div className="setting-group-block">
                      <div className="catalog-desc">
                        CRDT Sync: {roomSnapshot.length}B snapshot · {allUpdates.length}{" "}
                        update{allUpdates.length === 1 ? "" : "s"}
                        {latest
                          ? ` · last from ${latest.actorId} (${latest.update.length}B)`
                          : ""}
                      </div>
                      <div className="setting-inline-input">
                        <input
                          type="text"
                          className="text-input text-input-sm"
                          value={crdtNoteDraft}
                          onChange={(e) => setCrdtNoteDraft(e.target.value)}
                          placeholder="Broadcast CRDT room note…"
                          aria-label={`CRDT room note for ${space.name}`}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              dispatchYjsUpdate(space.spaceId, crdtNoteDraft);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-subtle"
                          disabled={!crdtNoteDraft.trim()}
                          onClick={() => dispatchYjsUpdate(space.spaceId, crdtNoteDraft)}
                        >
                          <Send size={12} />
                          <span>Sync Note</span>
                        </button>
                      </div>
                    </div>
                  );
                })()}
                {isJoined &&
                  roomApprovals
                    .filter((a) => a.status === "pending")
                    .map((app) => (
                      <div key={app.approvalId} className="inbox-card is-approval">
                        <div className="inbox-card-head">
                          <ShieldAlert size={12} />
                          <strong>{app.toolName}</strong>
                        </div>
                        {onResolveRoomApproval && (
                          <div className="inbox-card-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() =>
                                onResolveRoomApproval(
                                  space.spaceId,
                                  app.approvalId,
                                  "allow",
                                )
                              }
                            >
                              Allow
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() =>
                                onResolveRoomApproval(
                                  space.spaceId,
                                  app.approvalId,
                                  "deny",
                                )
                              }
                            >
                              Deny
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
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
            );
          })
        )}
      </div>
    </div>
  );
}
