export interface TauriDaemonConnection {
  url: string;
  ws_url: string;
  token: string;
  managed: boolean;
}

export type TauriDeepLinkPayload =
  | {
      intent: "install";
      kind: string;
      id: string;
      source?: string | null;
      scope?: string | null;
    }
  | {
      intent: "o_auth_callback";
      code: string;
      state: string;
    };

export interface TauriEventObject<T = unknown> {
  payload: T;
}

export type TauriUnlistenFn = () => void;

export interface TauriRuntimeLike {
  __TAURI_INTERNALS__?: {
    invoke?: <T = unknown>(
      cmd: string,
      args?: Record<string, unknown>,
    ) => Promise<T>;
  };
  __TAURI__?: {
    core?: {
      invoke?: <T = unknown>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>;
    };
    event?: {
      listen?: <T = unknown>(
        event: string,
        handler: (ev: TauriEventObject<T>) => void,
      ) => Promise<TauriUnlistenFn> | TauriUnlistenFn;
    };
  };
  addEventListener?: (
    type: string,
    listener: (ev: Event) => void,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: (ev: Event) => void,
  ) => void;
}

function resolveTauriInvoke(
  runtime: TauriRuntimeLike,
): (<T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>) | null {
  return (
    runtime.__TAURI__?.core?.invoke ??
    runtime.__TAURI_INTERNALS__?.invoke ??
    null
  );
}

/** Queries the Tauri Rust shell (`get_daemon_connection`) for the local sidecar URL & boot token. */
export async function fetchTauriDaemonConnection(
  runtime: TauriRuntimeLike = globalThis as unknown as TauriRuntimeLike,
): Promise<TauriDaemonConnection | null> {
  const invoke = resolveTauriInvoke(runtime);
  if (!invoke) {
    return null;
  }
  try {
    const conn = await invoke<TauriDaemonConnection>("get_daemon_connection");
    if (!conn || typeof conn.url !== "string" || typeof conn.token !== "string") {
      return null;
    }
    return conn;
  } catch {
    return null;
  }
}

/**
 * Subscribes to `harness://deep-link` events from Tauri (as well as synthetic
 * `harness:deep-link` DOM CustomEvents for browser/dev testing) and returns an unsubscribe handle.
 */
export function listenTauriDeepLinks(
  onIntent: (payload: TauriDeepLinkPayload) => void,
  runtime: TauriRuntimeLike = globalThis as unknown as TauriRuntimeLike,
): () => void {
  let disposed = false;
  let unlistenTauri: TauriUnlistenFn | null = null;

  const listen = runtime.__TAURI__?.event?.listen;
  if (typeof listen === "function") {
    void Promise.resolve(
      listen<TauriDeepLinkPayload>("harness://deep-link", (ev) => {
        if (!disposed && ev?.payload && typeof ev.payload === "object") {
          onIntent(ev.payload);
        }
      }),
    )
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenTauri = unlisten;
        }
      })
      .catch(() => {
        // Safe no-op when Tauri event bridge is unavailable
      });
  }

  const domListener = (ev: Event) => {
    const custom = ev as CustomEvent<TauriDeepLinkPayload>;
    if (!disposed && custom.detail && typeof custom.detail === "object") {
      onIntent(custom.detail);
    }
  };
  runtime.addEventListener?.("harness:deep-link", domListener);

  return () => {
    disposed = true;
    if (unlistenTauri) {
      try {
        unlistenTauri();
      } catch {
        // Ignore teardown errors
      }
      unlistenTauri = null;
    }
    runtime.removeEventListener?.("harness:deep-link", domListener);
  };
}
