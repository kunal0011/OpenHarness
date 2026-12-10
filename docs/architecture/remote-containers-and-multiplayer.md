# Remote Container Workspaces & Multiplayer Human + Agent Orchestration

> **Status:** Architecture Specification
> **Related Docs:** [Desktop App, Plugin Canvases, Interactive Diffs & ACP/LSP](./desktop-canvas-diff-and-acp.md) · [Codex, Antigravity & Copilot Deep Dive](../research/harnesses/codex-agy-copilot.md)

This document specifies the cloud execution substrate and real-time collaboration engine for the Harness platform:
- **Part 1** defines **Agentic Spaces**—fusing Perplexity-Space-style persistent team context with hardware-isolated, sub-second remote container sandboxes and zero-trust credential proxying.
- **Part 2** defines the **Multiplayer Human + Agent Orchestrator**—combining an Authoritative Room Actor with Yjs CRDTs, fenced block leases, shadow-worktree conflict resolution, RBAC ∩ ReBAC delegated memory scoping, and background `autoDream` consolidation.

---

## Part 1: Perplexity-Space-Style Remote Container Workspaces

### 1.1 The "Agentic Space" Model

Traditional cloud IDEs provide isolated compute without shared team memory; AI workspace tools (such as Perplexity Spaces / Projects) provide shared context without real execution environments. An **Agentic Space** unifies both into four durable primitives:

| Layer | Space Context Primitive | Remote Sandbox Primitive | Unified Agentic Space Behavior |
| :--- | :--- | :--- | :--- |
| **Space Blueprint** | Custom instructions (~8k chars), persona, formatting & grounding rules | Container image, dotfiles, `devcontainer.json`, MCP server configs | Declarative Space manifest binding instructions, skills, image hash, and egress policy |
| **Shared Files** | Uploaded reference docs (PDF/CSV/code, up to 10k files / 5 GB) + connectors | POSIX workspace volume, Git repo checkout, package caches | **Hybrid Storage:** NVMe CoW block volume for mutable code + read-only object store/index for reference assets |
| **Project Brain Memory** | Auto-summarized persistent Space Canon across threads | Ephemeral container RAM, shell state, FS snapshots | **Tiered Memory:** DB-backed Space Canon & Team Memory + resumable microVM/FS checkpoints |
| **Multi-Threaded Sessions** | Nested collaborative chat threads under one Space (`Owner`, `Editor`, `Viewer`) | Isolated or shared container sessions with PTY/WSS | **Multiplayer Rooms bound to Sandboxes:** N humans + M agents sharing Space context across live or forked sandboxes |

### 1.2 Container Runtime Selection & `< 1s` Resume Engineering

Because AI agents process untrusted repositories, web pages, and MCP payloads susceptible to prompt injection (OWASP LLM01), **shared-kernel Docker containers are unacceptable for multi-tenant execution**.

| Runtime / Pattern | Isolation Boundary | Provision / Resume Latency | Snapshot & Scaling Model | Adoption Decision |
| :--- | :--- | :--- | :--- | :--- |
| **Firecracker microVMs** (E2B, Vercel, Cloudflare) | Dedicated Linux kernel + KVM hardware virtualization per sandbox | **5–50 ms** snapshot resume | `memfile` + CoW `rootfs`; **`userfaultfd`** lazy RAM paging; 1:1 Pause/Resume & 1:N Forking | **Primary Multi-Tenant Runtime** for untrusted code, GitHub PRs, and rapid 1:N agent forking |
| **gVisor (`runsc`)** (Modal, Cloud Run) | User-space syscall-intercepting kernel | **~500 ms–1s** | OCI rootfs + FS snapshots | **Secondary Runtime** for Kubernetes-native VPC deployments or GPU/serverless control-plane jobs without nested KVM |
| **Daytona Pattern** | OCI default; opt-in Kata / Sysbox / VMs | **< 90 ms** via warm pools; ~700 ms cold | **Image-to-Snapshot** & **Sandbox-to-Snapshot**; semantic checkpointing | Adopt **Pre-Warmed Pools** + **Semantic Checkpointing** across our Firecracker/gVisor fleet |
| **OpenHands / Coder / DevPod** | Docker OCI (`ActionExecutor`), Terraform VMs (`WireGuard`/DERP), `devcontainer.json` | 1s–30s | Bind mounts, PVCs, `SSH over STDIO` | Adopt OpenHands' decoupled `Action -> Observation` executor and Coder's **WireGuard/DERP** traversal for private VPC bring-your-own-compute |

**How `< 1s` (Target `< 100 ms`) Resume Works:**
1. **Pre-Warmed Pools:** Maintain an elastic pool of booted, idle sandboxes keyed by `(template_hash, region)`. Session creation claims a warm slot in `< 50 ms`, injects workspace diffs/git shadow refs, and replenishes the pool asynchronously.
2. **Memory + Disk Snapshot Resume (`userfaultfd`):** Instead of cold-booting kernel → `systemd` → `bun`/`python`, boot the template microVM once, initialize `harness-envd`, freeze vCPU state + `memfile` + CoW `rootfs`, and resume on demand. `userfaultfd` traps page faults in userspace and lazily pages only accessed 4 KB memory frames.
3. **OCI Lazy Pulling & Semantic Checkpointing:** Order layers from least-volatile (OS/toolchains) to most-volatile (deps) using eStargz/Nydus, and trigger CoW filesystem snapshots **only on mutating turns** (writes, installs, commits)—never on read-only `grep` or reasoning turns.

### 1.3 Filesystem Strategy: NVMe CoW + Git Shadow Refs vs. GCS FUSE

| Storage Mechanism | Use Case in Agentic Spaces | Why / Critical Constraints |
| :--- | :--- | :--- |
| **Local NVMe CoW Block Storage** (`overlayfs` / `dm-thin` / ZFS) | **Active Mutable Workspace** (`.git`, `node_modules`, `.venv`, SQLite, compiler caches) | Native POSIX (`< 1 ms` IOPS), full `flock()` and `mmap()` semantics, zero corruption on concurrent Git/SQLite writes |
| **Git Shadow-Ref Sync & 3-Tier Bundles** | **Durable Code Persistence & Checkpoints** (`refs/harness/spaces/<id>/<turn>`) | Incremental sub-second packs; **Local→Cloud Teleport** packs WIP via `git stash create` with 3-tier size fallback (`--all` → `HEAD`+stash → parentless `commit-tree` snapshot) |
| **GCS FUSE / S3 Mountpoint** | **Strictly Read-Only Reference Assets & Immutable Artifacts** (PDFs, datasets, build outputs) | **NEVER mount for mutable repos or SQLite:** lacks POSIX file locking (silent last-writer-wins corruption), enforces a 60s default stat-cache TTL (stale cross-node reads), lacks partial in-place edits (forces full-file read-modify-write), and buffers ~64 MiB RAM per streaming write (OOM risk) |

### 1.4 Zero-Trust Security: eBPF Egress, MITM TLS Proxy & `prctl` Hardening

Real API keys, database credentials, and GitHub PATs **must never enter sandbox environment variables or disk**—otherwise a single prompt-injected `env` or `curl` exfiltrates them.

1. **Kernel Default-Deny Egress (`eBPF` + NetNS):** Attach eBPF cgroup hooks (`cgroup/connect4`, `cgroup/connect6`, `sock_ops`) in the microVM host network namespace enforcing default-deny outbound TCP/UDP/DNS. Block RFC1918 private ranges and cloud metadata endpoints (`169.254.169.254`), forcing all allowed traffic through the harness Egress Proxy—preventing raw-socket proxy bypass.
2. **Process Memory Lockdown (`prctl(PR_SET_DUMPABLE, 0)`):** During sandbox bootstrap (`harness-envd` / upstream-proxy relay), read the ephemeral bootstrap session token into heap memory, immediately invoke Linux **`prctl(PR_SET_DUMPABLE, 0)`** via `bun:ffi` (`libc.so.6`) so prompt-injected subprocesses cannot attach `ptrace`/`gdb -p $PPID` to dump heap secrets, bind the local loopback proxy (`127.0.0.1:0`), and **only then `unlink()`** the bootstrap token file.
3. **MITM TLS Proxy with On-the-Wire Secret Injection:**
   - The sandbox trusts a per-Space ephemeral CA bundle (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`) and receives only **opaque placeholder tokens** (e.g., `GITHUB_TOKEN=harness_ph_9f8a2c...`) plus `HTTPS_PROXY` pointing to the local CONNECT-over-WebSocket relay.
   - When a subprocess calls `https://api.github.com/...`, the external Egress Proxy terminates TLS, verifies the destination hostname matches the placeholder's bound scope and Space allowlist, resolves the real secret from Vault/KMS, swaps the authorization header on the wire, and forwards upstream. Sending a placeholder to an unapproved host triggers immediate rejection with zero secret substitution.

### 1.5 PTY / `inotify` WSS Multiplexing & Rate-Limit Coalescer

Inside each sandbox, `harness-envd` multiplexes streams over a single authenticated WebSocket (or WireGuard/DERP tunnel) back to the Gateway / Room Actor:

- **PTY Stream (`openpty`):** Streams raw UTF-8/binary chunks and `SIGWINCH` (`cols`/`rows`) resize frames.
  - *Desktop (`xterm.js`) & CLI (raw TTY):* Receive unbuffered, low-latency PTY frames.
  - *Telegram / Slack Chat Adapters:* Cannot render VT100 escape sequences or high-frequency edits (Telegram enforces ~1 message edit/sec and 4,096-character caps). A **Rate-Limit Coalescer** strips ANSI escape codes, maintains a bounded tail ring buffer, and flushes coalesced status cards every **1.5–3s** with inline HITL buttons (`Approve`, `Abort`, `Open Terminal`).
- **Debounced `inotify` File-Sync Stream:** Watches the workspace via Linux `inotify` (50–150 ms debounce), computes unified patches, and pushes structured `file.changed` events over the room WebSocket so Desktop `@pierre/diffs` panels update live without polling.

```mermaid
flowchart TB
    subgraph Clients["Multi-Surface Clients"]
        Desktop["Desktop App (xterm.js + @pierre/diffs)"]
        CLI["Local CLI / TUI (Raw TTY)"]
        TG["Telegram / Chat Adapter"]
    end

    subgraph ControlPlane["Control Plane & Egress Security"]
        GW["Space Gateway / Room Actor (WSS + WireGuard DERP)"]
        Coalescer["ANSI Stripper & 1.5-3s Rate-Limit Coalescer"]
        Egress["MITM TLS Egress Proxy + Vault Secret Swap"]
    end

    subgraph ComputeHost["Compute Plane (Warm Pool / Firecracker or gVisor Host)"]
        eBPF["eBPF Default-Deny NetNS (Blocks RFC1918 & 169.254.169.254)"]
        subgraph MicroVM["Sandboxed Workspace"]
            Envd["harness-envd (prctl PR_SET_DUMPABLE=0 + CONNECT Relay)"]
            PTY["PTY + inotify (50-150ms debounce)"]
            NVMe["NVMe CoW Block FS (POSIX / Git / SQLite)"]
            Tools["Agent Subprocesses (Opaque Placeholder Tokens Only)"]
        end
    end

    subgraph Storage["Tiered Persistence"]
        ObjRO["GCS / S3 Read-Only Mount (Space Docs & Artifacts)"]
        SnapStore["Snapshot Cache (memfile + userfaultfd + CoW rootfs)"]
        GitRefs["Git Shadow Refs (refs/harness/spaces/*)"]
    end

    Desktop <-->|"WSS Raw PTY + file.changed"| GW
    CLI <-->|"WSS / WireGuard PTY"| GW
    TG <-->|"Throttled Edits + Inline Buttons"| Coalescer
    Coalescer <--> GW
    GW <-->|"Multiplexed WSS"| Envd
    Envd <--> PTY
    PTY <--> NVMe
    Tools -->|"HTTPS_PROXY + Placeholder"| Envd
    Envd -->|"CONNECT-over-WS"| eBPF
    eBPF -->|"Allowlisted Host Check"| Egress
    Egress -->|"Real Secret Injected"| Internet["External APIs & Registries"]
    NVMe <-->|"Lazy Paging & Mutating Checkpoints"| SnapStore
    NVMe <-->|"Incremental Packs"| GitRefs
    ObjRO -.->|"Read-Only Assets Only"| MicroVM
```

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client (Desktop / CLI / Telegram)
    participant GW as Space Gateway & Pool Manager
    participant VM as Firecracker MicroVM (Warm Slot)
    participant Envd as harness-envd / Local Relay
    participant eBPF as Host eBPF + MITM Egress Proxy
    participant Vault as KMS / Secret Vault

    Client->>GW: Open / Resume Agentic Space
    GW->>VM: Claim warm slot + userfaultfd memfile & Git shadow ref
    VM->>Envd: Boot / unfreeze (<100ms) with /run/harness/boot_token
    Envd->>Envd: Read token to heap + prctl(PR_SET_DUMPABLE, 0)
    Envd->>Envd: Bind 127.0.0.1:0 CONNECT relay + unlink(boot_token)
    GW-->>Client: Connected (PTY + file.changed streams ready)

    Note over Envd,Vault: Agent runs curl https://api.github.com with placeholder token
    Envd->>eBPF: CONNECT api.github.com:443 (via eBPF-allowed proxy route)
    eBPF->>eBPF: Verify domain in Space allowlist & placeholder scope
    eBPF->>Vault: Fetch scoped GitHub PAT for Space
    eBPF->>eBPF: TLS MITM decrypt & swap placeholder -> real token on wire
    eBPF-->>Envd: Upstream HTTPS response (real secret never enters VM)
```

---

## Part 2: Multiplayer Human + Agent Orchestrator & Shared Memory Artifacts

### 2.1 Hybrid Authoritative Room Actor + Yjs CRDT Sub-Documents

Multiplayer Spaces combine **two incompatible state classes**:
1. **Orchestration & Control State** (turn ownership, tool approval gates, sandbox file leases, RBAC checks, token quotas) requires **strict linearizability** and single-writer serialization.
2. **Collaborative Freeform State** (shared Space specs, markdown notes, whiteboard canvases, prompt drafts) benefits from **0 ms local optimistic rendering**, automatic convergence, and offline reconnection.

Harness resolves this with a **two-plane hybrid**:

- **Control Plane — Authoritative Room Actor:** Each Space Room maps 1:1 to a single-threaded actor—**Cloudflare Durable Objects + embedded SQLite WAL + WebSocket Hibernation** in cloud deployments, or a **Bun Gateway Room Actor + SQLite WAL** (with Redis Streams/PubSub fan-out when horizontally scaled) in self-hosted mode. All turns, lease acquisitions, HITL approvals, and RBAC checks serialize inside this actor.
- **Document / Canvas Plane — Authoritative Yjs Peer:** Collaborative notes, specs, and diagrams bind to `Y.Doc` CRDT sub-documents synced over the **same** WebSocket. Rather than trusting a dumb relay, the Room Actor acts as the **authoritative Yjs peer**: it validates the sender's `Editor` RBAC scope before applying and rebroadcasting binary Yjs updates, compacting deltas into its SQLite WAL and checkpointing snapshots to object storage.

### 2.2 First-Class Agent Awareness & Presence

Presence is high-frequency and ephemeral—never persisted to SQLite WAL. Broadcast over volatile WebSocket awareness frames (15s TTL heartbeats), agents join the room alongside humans with typed awareness metadata:

```json
{
  "actorId": "agent:refactor-v2",
  "actorType": "agent",
  "delegatedBy": "user:alice",
  "state": "editing",
  "focus": { "artifactId": "src/auth.ts", "range": [42, 78] },
  "intent": "Extracting JWT verification helper",
  "color": "#7C3AED"
}
```

Clients render **pre-edit intent banners** and glowing gutter cursors (`RefactorAgent (for Alice)`) before an agent streams mutations into a shared file or canvas block, preventing human-agent collisions.

### 2.3 TTL Block/AST Leases with Monotonic Fencing Tokens

Character-level CRDT merges fail semantically on source code (interleaving human and agent edits inside a function breaks AST validity). Harness protects concurrent execution using **granular leases with fencing tokens**:

- **Semantic Scope:** Locks target individual files, AST symbols, Markdown sections, or canvas nodes—never the whole Space.
- **Monotonic Fencing Token:** Before editing, an agent requests a short-lived lease (e.g., **30s TTL**, heartbeat-renewed) from the Room Actor, which issues a monotonically increasing `lease_epoch` (`42`, `43`, ...).
- **Zombie Write Rejection:** Every sandbox write and Room mutation must present `lease_epoch`. If a paused or stalled agent wakes up after its TTL expired, the Room Actor and `harness-envd` reject writes carrying stale epochs.
- **Explicit vs. Implicit Turns:** Explicit `@mentions` grant prioritized turn slots and scoped worktree leases; background agents (linters, synthesizers) claim implicit micro-turns only after an idle cooldown (e.g., 5s) and yield immediately when human keystroke presence resumes.
- **HITL Approval Queue:** Destructive tool invocations (`rm`, DB migrations, external writes, git force-push) transition the agent state machine to `awaiting_approval`, surfacing a shared Room Approval Drawer where any `Editor`/`Owner` can inspect arguments, edit parameters inline, approve, or steer.

### 2.4 Shadow Worktree Diff-Preview Conflict Resolution

For source code and critical specs, agents never clobber a live human-edited buffer:
1. The agent runs inside an isolated **Git worktree / CoW overlay** (or stages a structured patch against `base_revision`).
2. When the agent finishes, if `head_revision === base_revision` and Space policy allows auto-apply, the Room Actor atomically applies the patch and broadcasts the update.
3. If a human modified overlapping lines concurrently (`head_revision !== base_revision`), the Room Actor holds the patch and renders an **inline Diff-Preview** (using [`@pierre/diffs`](./desktop-canvas-diff-and-acp.md#31-pierrediffs--monaco-editor-architecture)) so an authorized human can `Accept`, `Cherry-Pick Hunk`, `Re-run Agent on Latest`, or `Discard`.

### 2.5 RBAC ∩ ReBAC Delegated Identity, Pre-Retrieval Filtering & Shared Memory (`autoDream` / Team Memory)

Shared Space memory introduces the **confused deputy problem**: a `Viewer` must never be able to instruct an agent running under a privileged service account to summarize `Owner`-restricted files.

1. **Delegated Identity (`RBAC ∩ ReBAC`):**
   - Humans hold Space RBAC roles (`Owner`, `Editor`, `Viewer`); agents hold typed capability roles (`ResearchAgent`, `CoderAgent`).
   - At runtime, a Zanzibar/OpenFGA-style policy evaluator computes effective clearance as the **intersection** of the agent's capability role and its delegating human's Space permissions:
     $$\text{EffectivePerms}(\text{Agent}, \text{User}, \text{Space}) = \text{AgentRolePerms} \cap \text{UserSpacePerms}$$
2. **Pre-Retrieval SQL / Vector Filtering:**
   - Memory partitions (`Space Canon`, `Shared Artifacts`, `Thread Episodic`, `Private User Scratchpad`) are enforced at the database layer (Postgres RLS / per-Space isolated SQLite).
   - Every hybrid vector and full-text query injects `WHERE tenant_id = $1 AND space_id = $2 AND acl_tag = ANY($3)` **before** nearest-neighbor scoring—restricted chunks never enter the LLM context window.
3. **Immutable Dual-Identity Audit Trail:**
   - Every memory mutation, artifact write, and tool execution appends an audit tuple containing `{ event_id, timestamp, space_id, room_epoch, actor_agent_id, on_behalf_of_user_id, approved_by_user_id, action_type, target_resource, input_hash, output_diff_hash, provenance_refs[] }`.
4. **Team Memory Delta Sync & `autoDream` Consolidation:**
   - **Two-Tier Memory Index:** Both personal and Space/Team memory maintain a compact entrypoint index (`MEMORY.md`, capped at **200 lines / 25 KB**) pointing to frontmatter-typed topic files (`user`, `feedback`, `project`, `reference`).
   - **Background `autoDream` Consolidation:** Gated by three ordered checks—time elapsed (e.g., `>= 24h`), distinct sessions touched (`>= 5`), and a cross-process consolidation lock—a read-restricted forked agent executes a 4-phase loop (**Orient → Gather recent signal → Consolidate & resolve contradictions → Prune & re-index**).
   - **Hardened Delta Sync:** Org-wide Team Memory syncs per-repo deltas via checksum comparison (`?view=hashes` `sha256:<hex>`), rejecting null bytes, Unicode NFKC fullwidth path traversals, and symlink escapes, scanning payloads for leaked secrets before upload, and batching `PUT` deltas under 200 KB gateway caps with ETag / server-wins conflict semantics.

```mermaid
flowchart TB
    subgraph Clients["Connected Room Clients"]
        HumanA["Human A (Owner / Editor)"]
        HumanB["Human B (Viewer)"]
        AgentWorker["Agent Worker (in Shadow Worktree)"]
    end

    subgraph Room["Authoritative Room Actor (DO / Bun SQLite WAL + WS Hibernation)"]
        Serial["Linearized Control Loop (Turns, HITL Queue, Lease Epoch)"]
        YjsPeer["Authoritative Yjs Peer (RBAC-Validated CRDT Sub-Docs)"]
        Awareness["Volatile Presence & Intent Bus (15s TTL)"]
        Audit["Dual-Identity Audit Log (actor_agent_id + on_behalf_of_user_id)"]
    end

    subgraph AuthMem["Authorization & Tiered Memory"]
        ReBAC["RBAC ∩ ReBAC Evaluator"]
        MemDB["Pre-Filtered Vector/SQL Store (RLS + acl_tag)"]
        Dream["autoDream Consolidator + Team Memory sha256 Delta Sync"]
    end

    HumanA <-->|"WSS (Yjs + Presence + Approvals)"| Room
    HumanB <-->|"WSS (Read-Only Yjs + Presence)"| Room
    AgentWorker <-->|"WSS (Lease Epoch + Diff-Preview)"| Room

    Serial -->|"Check EffectivePerms"| ReBAC
    ReBAC -->|"Scoped ACL Tags"| MemDB
    Serial --> Audit
    MemDB <-->|"4-Phase Consolidation & Secret-Scanned Deltas"| Dream
```

```mermaid
sequenceDiagram
    autonumber
    participant Alice as Human A (Editor)
    participant Bob as Human B (Viewer)
    participant Actor as Room Actor (SQLite WAL + Yjs Peer)
    participant Auth as RBAC ∩ ReBAC & Pre-Filtered Memory
    participant Agent as Coding Agent (Shadow Worktree)

    Alice->>Actor: Connect WSS (Yjs sync + Awareness)
    Bob->>Actor: Connect WSS (Yjs sync + Awareness)
    Alice->>Actor: "@coder refactor src/auth.ts"
    Actor->>Auth: Evaluate EffectivePerms(Agent ∩ Alice)
    Auth-->>Actor: Permitted (sandbox.exec, artifacts.write) + ACL filter
    Actor->>Auth: Vector/SQL query (WHERE space_id=$1 AND acl_tag=ANY(AliceACLs))
    Actor->>Actor: Mint Lease(src/auth.ts, lease_epoch=42, ttl=30s)
    Actor->>Agent: Dispatch Turn (base_rev=9, lease_epoch=42)

    Agent-->>Actor: Awareness(focus=src/auth.ts:42-78, intent="Extract JWT")
    Actor-->>Alice: Broadcast Agent Cursor + Intent Banner
    Actor-->>Bob: Broadcast Agent Cursor + Intent Banner

    par Concurrent Human Edit
        Alice->>Actor: Yjs Edit on src/auth.ts:45 (commits head_rev=10 to WAL)
    and Agent Shadow Execution
        Agent->>Actor: Propose Shadow Worktree Patch (base_rev=9, epoch=42)
    end

    Actor->>Actor: Verify lease_epoch==42 & detect rev mismatch (9 != 10)
    Actor-->>Alice: Surface Inline @pierre/diffs Preview (Accept / Cherry-Pick / Discard)
    Alice->>Actor: Accept Hunk (authorizes commit)
    Actor->>Auth: Append Audit(actor=Agent, on_behalf_of=Alice, approved_by=Alice)
    Actor-->>Bob: Broadcast Merged Read-Only State

    Note over Auth: Async post-turn (>=24h & >=5 sessions & lock)
    Auth->>Auth: autoDream Orient->Gather->Consolidate->Prune + Secret-Scanned Delta Sync
```
