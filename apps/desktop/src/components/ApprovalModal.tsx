import React from "react";
import type {
  InstallDeepLinkConfirmation,
  PendingPermissionPrompt,
  PermissionDecision,
} from "../lib/types";

export interface ApprovalModalProps {
  permissionRequest?: PendingPermissionPrompt | null;
  installConfirmation?: InstallDeepLinkConfirmation | null;
  onResolvePermission: (
    requestId: string,
    decision: PermissionDecision,
    scope: "allow_once" | "allow_session" | "deny",
  ) => void;
  onConfirmInstall?: (confirmation: InstallDeepLinkConfirmation) => void;
  onCancelInstall?: () => void;
}

export function ApprovalModal({
  permissionRequest,
  installConfirmation,
  onResolvePermission,
  onConfirmInstall,
  onCancelInstall,
}: ApprovalModalProps): React.JSX.Element | null {
  if (!permissionRequest && !installConfirmation) {
    return null;
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal-stack">
        {permissionRequest && (
          <div className="modal-card">
            <div className="modal-header">
              <span className="modal-badge">Permission Requested</span>
              <strong>{permissionRequest.toolName}</strong>
            </div>
            {permissionRequest.reason && (
              <p className="modal-reason">{permissionRequest.reason}</p>
            )}
            <pre className="modal-code">
              {JSON.stringify(permissionRequest.args, null, 2)}
            </pre>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-accept"
                onClick={() =>
                  onResolvePermission(
                    permissionRequest.requestId,
                    "allow",
                    "allow_once",
                  )
                }
              >
                Allow once
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onResolvePermission(
                    permissionRequest.requestId,
                    "allow",
                    "allow_session",
                  )
                }
              >
                Allow session
              </button>
              <button
                type="button"
                className="btn btn-reject"
                onClick={() =>
                  onResolvePermission(
                    permissionRequest.requestId,
                    "deny",
                    "deny",
                  )
                }
              >
                Deny
              </button>
            </div>
          </div>
        )}

        {installConfirmation && (
          <div className="modal-card modal-install-card">
            <div className="modal-header">
              <span className="modal-badge">Deep Link Install</span>
              <strong>{installConfirmation.id}</strong>
            </div>
            <div className="install-meta">
              <div>Type: {installConfirmation.type}</div>
              {installConfirmation.scope && (
                <div>Scope: {installConfirmation.scope}</div>
              )}
              {installConfirmation.source && (
                <div>Source: {installConfirmation.source}</div>
              )}
            </div>
            <code className="install-uri">{installConfirmation.rawUri}</code>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onConfirmInstall?.(installConfirmation)}
              >
                Install {installConfirmation.type}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onCancelInstall?.()}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
