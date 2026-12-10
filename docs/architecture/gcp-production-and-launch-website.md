# GCP Production Architecture (<$40/mo), Cross-Platform Distribution & Launch Website

> **Document Scope:** Production infrastructure blueprint, cross-platform binary/Desktop distribution pipeline, and launch website architecture for Harness v2. Designed to run an always-available control plane, multiplayer rooms, and on-demand remote container Spaces strictly under **$40/month** in Google Cloud Platform (GCP) credits.
>
> **Related Docs:** [Documentation Hub](../README.md) · [v2 Epics & Stories](../roadmap/v2-epics-and-stories.md) · [OpenCode / Sandbox & Distribution Research](../research/categories/multi-channel-and-user-flows.md)

---

## Part 1 — GCP Production Architecture Under $40/Month Credits

All pricing schedules and Always Free quotas below are anchored to **Google Cloud (`us-central1`, Tier 1)** and **Firebase** pay-as-you-go schedules. The architecture deliberately prioritizes **scale-to-zero serverless compute**, **managed Always Free NoSQL/Auth tiers**, **object-backed SQLite/Git state**, and **ephemeral Spot VMs** over always-on managed SQL or warm containers.

### 1.1 Verified GCP Pricing & Always Free Tier Reference (`us-central1`)

| GCP / External Service | Always Free / Free Quota | Pay-As-You-Go Overage Rate (`us-central1`) | Architectural Constraints & Budget Traps |
| :--- | :--- | :--- | :--- |
| **Cloud Run Services (Request-based)** | **2,000,000 requests/mo**<br>**180,000 vCPU-sec/mo**<br>**360,000 GiB-sec/mo** (billing-account aggregate) | `$0.00002400` / vCPU-sec (`$0.0864`/vCPU-hr)<br>`$0.00000250` / GiB-sec (`$0.0090`/GiB-hr)<br>`$0.40` / 1M requests | Default request timeout is 5 min; configurable up to **60 min (3,600 s)** for WebSockets. Open WebSocket connections keep the container billed as active for the socket lifetime. |
| **Cloud Run (Instance-based / Warm / Jobs)** | Small separate free allotment; Jobs bill full container lifetime | `$0.00001800` / vCPU-sec (`$0.0648`/vCPU-hr)<br>`$0.00000200` / GiB-sec (`$0.0072`/GiB-hr) | **Budget Trap:** A single warm `--min-instances=1` (1 vCPU, 512 MiB) 24/7 costs **~$49.93/mo**, blowing the entire $40/mo budget alone. Always set `--min-instances=0` + `--max-instances` caps. |
| **Cloud Firestore (Native)** | **1 free DB/project:** **1 GiB** storage, **50,000 reads/day**, **20,000 writes/day**, **20,000 deletes/day**, **10 GiB/mo** egress | `$0.06` / 100k reads<br>`$0.18` / 100k writes<br>`$0.02` / 100k deletes<br>`$0.18` / GiB-mo | Covers multiplayer room state, throttled presence, approval queues, shared memory metadata, and marketplace registry indices at `$0/mo` for solo and small-team usage. |
| **Cloud Storage (GCS Standard)** | **5 GB-mo** Standard regional storage (eligible US regions) | **`$0.020` / GB-mo** (`us-central1`) + low Class A/B op fees | Ideal for Litestream SQLite WAL replicas, `JsonlTree` transcript archives, `ShadowGit` bundles, and Remote Space workspace snapshots. |
| **Compute Engine (`e2-micro` Always Free)** | **1 non-preemptible `e2-micro`** (2 shared vCPU, 1 GB RAM) 24/7 in `us-central1`/`us-west1`/`us-east1`, **30 GB `pd-standard`**, **1 GB/mo** NA egress | In-use external IPv4: **`$0.005`/hr (~`$3.65`/mo)** (unused static IP: `$0.010`/hr) | 1 GB RAM cannot host Docker/gVisor dev Spaces, but works well as a **$0/mo** solo always-on Gateway + Litestream node when paired with Cloudflare Tunnel (eliminating the IPv4 charge). |
| **Compute Engine Spot VMs** | None (billed per second, 1-min minimum) | `e2-medium` (2 shared vCPU, 4 GB RAM): **~`$0.0052–$0.0201`/hr** (~`$14.68`/mo 24/7)<br>`e2-standard-2` (2 dedicated vCPU, 8 GB RAM): **~`$0.0402`/hr** (up to 70% off `$0.0670`/hr on-demand)<br>Disk: `pd-standard` **`$0.04`/GB-mo**, `pd-balanced` **`$0.10`/GB-mo** | Spot VMs can be preempted with 30s ACPI notice—safe for Remote Spaces backed by GCS workspace sync + `ShadowGit` snapshots. Enforcing a **15-min idle auto-stop** cuts compute cost by >80%. |
| **Cloud SQL Enterprise (`db-f1-micro`)** | None | ~`$0.0150`/hr (~`$10.95`/mo) + 10 GB SSD (~`$1.70`/mo) + backups/IP = **`$13–$16/mo`** | **Rejected:** Burns 35–40% of a $40 budget while completely idle. Unnecessary when Firestore + SQLite/Litestream cover all relational, FTS5, and realtime needs for `<$1/mo`. |
| **AlloyDB for PostgreSQL** | None | Minimum 1 vCPU (C4A dev/test) @ ~`$0.07`/vCPU-hr = **`$51+/mo`** + storage | **Rejected:** Immediately exceeds the $40/mo total budget on compute alone. |
| **Firebase Hosting** | **10 GB** storage, **360 MB/day** (~10.8 GB/mo) transfer | `$0.026`/GB-mo storage, `$0.15`/GB transfer | Hosts the Launch Website, Fumadocs static hub, and web SPA shell at `$0/mo`. |
| **GitHub Releases (External)** | Unlimited public repo binary downloads (up to **2 GB** per asset) | **`$0.00/mo`** | Offloads all CLI binaries (`bun build --compile`), Desktop installers (`.dmg`, `.msi`, `.AppImage`/`.deb`), and `latest.json` feeds to eliminate GCP bandwidth egress. |
| **Artifact Registry** | **0.5 GB (500 MB)** storage/mo (billing-account aggregate) | **`$0.10` / GiB-mo** | Slim Alpine/distroless Bun images (~120–180 MB) + cleanup policy retaining latest 2 digests keeps storage at `$0.00–$0.15/mo`. |
| **Secret Manager** | **6 active secret versions/mo**, **10,000 access ops/mo**, 3 rotation notifications | **`$0.06` / active version/mo**, `$0.03` / 10k access ops | Pack non-rotating application config into 1 JSON secret to remain at `<=6` active versions (`$0/mo`). |
| **Identity Platform / Firebase Auth** | **50,000 MAU/mo** (Email/Password, Google, GitHub OAuth) | `$0.0055` / MAU (50k–100k tier) | `$0/mo` across solo, beta, and early-growth cohorts. |
| **Cloud Logging** | **50 GiB/mo** ingestion (30-day default retention) | **`$0.50` / GiB** | `$0/mo` with log sink exclusion filters dropping `/health` probes and `DEBUG` noise. |

---

### 1.2 Recommended <$40/mo Production Topology

```mermaid
flowchart TB
    subgraph Clients["Multi-Surface Clients"]
        Desktop["Desktop App (Tauri v2 + Bun Sidecar)"]
        CLI["CLI / TUI (bun build --compile)"]
        Web["Web SPA & Launch Site (Firebase Hosting)"]
        Chat["Telegram / Slack / Discord Webhooks"]
    end

    subgraph EdgeAuth["Edge, Auth & Static Assets ($0/mo Tiers)"]
        FBHost["Firebase Hosting (Launch Site + Docs + SPA)"]
        FBAuth["Identity Platform / Firebase Auth (50k MAU Free)"]
        GHRel["GitHub Releases CDN (CLI & Desktop Binaries, $0 Egress)"]
    end

    subgraph ControlPlane["Control Plane — Cloud Run (us-central1, min=0, max=3)"]
        GW["@harness/gateway (Hono HTTP/SSE/WS, 1 vCPU, 512 MiB, concurrency=80, timeout=3600s)"]
        Jobs["Cloud Run Jobs (Headless Cron & Batch Tasks)"]
        Secrets["Secret Manager (<=6 versions)"]
    end

    subgraph DataLayer["Hybrid State Layer (<$1/mo)"]
        Firestore["Cloud Firestore Native (Rooms, Presence, Approvals, Registries, Space State)"]
        GCS["GCS Standard (Litestream SQLite WAL, JsonlTree, ShadowGit Bundles, Space Snapshots)"]
    end

    subgraph ComputePlane["On-Demand Remote Spaces — GCE Spot VM"]
        SpotVM["GCE Spot VM (e2-medium / e2-standard-2, Auto-Stop 15m Idle)"]
        gVisor["Docker + gVisor (runsc) + harness-envd"]
        Egress["eBPF NetNS + MITM TLS Egress Proxy (Placeholder Secrets)"]
    end

    subgraph Guardrails["3-Tier Budget Circuit Breaker ($25 / $35 / $40)"]
        Billing["Cloud Billing Budget Alerts"]
        PubSub["Pub/Sub Topic: budget-alerts"]
        GuardFn["budget-guard Function (Shrink Idle / Stop VMs / Kill Switch)"]
    end

    Web --> FBHost
    Desktop & CLI & Web --> FBAuth
    Desktop & CLI --> GHRel
    Desktop & CLI & Web & Chat <-->|"HTTPS / WSS (JWT Verified)"| GW

    GW <--> Firestore
    GW <--> GCS
    GW --> Secrets
    GW -->|"Start / Stop Spot VM"| SpotVM
    GW -->|"Trigger Async Batch"| Jobs
    Jobs <--> GCS
    Jobs <--> Firestore

    SpotVM --> gVisor
    gVisor <-->|"Multiplexed WSS + PTY + Diffs"| GW
    gVisor --> Egress
    gVisor <-->|"Sync Workspace & ShadowGit on Boot/Stop/SIGTERM"| GCS

    Billing --> PubSub --> GuardFn
    GuardFn -->|"Tier 1/2/3 Throttle & Stop"| SpotVM
    GuardFn -->|"Update RemoteSpace Flag & Cap"| GW
```

#### Component Responsibilities & Design Decisions

1. **Control Plane & Multiplayer Gateway (`Cloud Run Service`, `--min-instances=0`)**
   - Hosts `@harness/gateway` (Hono HTTP/SSE/WebSocket server, Multiplayer Room Orchestrator, Approval Queue router, and Marketplace Registry proxy) in `us-central1`.
   - **Configuration:** Request-based billing, `1 vCPU`, `512 MiB RAM`, `concurrency=80`, `--min-instances=0`, `--max-instances=3`, `--timeout=3600` (60-minute max WebSocket session).
   - **Flat Concurrency Economics:** With `concurrency=80`, up to 80 concurrent multiplayer WebSocket/SSE clients share a single `1 vCPU` container, keeping billing independent of room participant count.
   - **Seamless Reconnection:** Clients implement exponential-backoff WebSocket reconnection carrying `lastEventId`. On reconnect (after a 60-minute Cloud Run boundary or scale-from-zero cold start), the Gateway replays missed events from Firestore so user sessions never drop context.
   - **Cloud-Mode Gateway Hardening:** Listens on `0.0.0.0:$PORT` (via `process.env.PORT`), drains active WS/SSE connections cleanly on `SIGTERM`, validates Firebase Auth / Identity Platform JWTs, enforces CORS origin allowlists and per-user rate limits, and emits GCP Cloud Logging structured JSON (`severity`, `trace`, `sessionId`).
   - **Slim Containerization:** Multi-stage `Dockerfile` built on `oven/bun:1-alpine` producing a ~120–180 MB image stored in Artifact Registry with a retention policy keeping only the latest 2 image digests.

2. **Hybrid Database & State Layer (`Firestore Native` + `SQLite/Litestream → GCS`)**
   - **Why no Cloud SQL or AlloyDB:** Eliminates `$13–$16/mo` (`db-f1-micro`) and `$51+/mo` (AlloyDB) baseline idle burn.
   - **Cloud Firestore (Always Free Tier):** Stores high-concurrency mutable state—multiplayer rooms, throttled presence heartbeats (30s TTL or WS-only), HITL approval requests, Shared Memory Artifact metadata/revisions, Remote Space lifecycle state (`stopped` | `starting` | `running` | `stopping`), and custom Marketplace Registry indices.
   - **GCS Standard (`$0.020/GB-mo`) + Litestream:** Stores heavy immutable or append-only payloads—Litestream-replicated SQLite WAL snapshots (for FTS5 `messages_fts`), `JsonlTree` session transcripts, `ShadowGit` packfile bundles, offloaded tool results, and Remote Space workspace tarballs. Keeping bulk text out of Firestore guarantees staying comfortably inside Firestore's **1 GiB** storage and **20,000 writes/day** Always Free ceiling.
   - **`StorageAdapter` Abstraction:** `packages/storage` exposes a unified interface implemented by `SqliteStore` (local CLI/Desktop/daemon) and `CloudStorageAdapter` (Firestore + GCS + Litestream in Cloud Run).

3. **Remote Container Spaces (`On-Demand GCE Spot VM + gVisor` & `Cloud Run Jobs`)**
   - **Why not Cloud Run for interactive dev Spaces?** Cloud Run has no persistent local POSIX disk (GCS FUSE lacks `flock`/mmap, uses a 60s stat-cache TTL, buffers ~64 MiB per open write, and corrupts `.git/objects`, `node_modules`, and SQLite), cannot run nested Docker, and drops stateful PTY shells at 60 min.
   - **Interactive Remote Spaces → GCE Spot VM (`e2-medium` 4 GB or `e2-standard-2` 8 GB):**
     - Runs a lightweight `harness-envd` Space daemon + **Docker with gVisor (`runsc`)** (`--runtime=runsc --cap-drop=ALL --read-only --tmpfs /tmp`) over an eBPF default-deny network namespace routed to a MITM TLS egress proxy (injecting real secrets on the wire only for allowlisted domains; sandbox sees opaque placeholder tokens only).
     - **Lifecycle:** Gateway calls Compute Engine API `instances.start` when a user opens a Space (~15–25s cold boot), downloads the workspace tarball + `ShadowGit` bundle from GCS onto local POSIX NVMe/SSD storage, and opens a multiplexed WSS tunnel (raw PTY + `inotify` diffs + tool execution).
     - **15-Minute Idle Watchdog:** After 15 minutes with zero active WS clients or running agent turns, `harness-envd` commits dirty changes to `ShadowGit`, uploads the incremental snapshot to GCS, and executes `gcloud compute instances stop`.
     - **30-Second Spot Preemption Resilience:** GCE sends an ACPI power-button / metadata preemption signal 30s before reclaiming Spot capacity. `harness-envd` traps `SIGTERM`, flushes the active `ShadowGit` + `JsonlTree` checkpoint to GCS, and notifies the room via Firestore/WS so the next restart resumes from the exact pre-preemption state.
   - **Headless Batch / Scheduled Cron Spaces → Cloud Run Jobs:** Short 1–10 minute automated tasks (scheduled codebase audits, PR reviews, dream consolidation) run as ephemeral Cloud Run Jobs billed per second (`$0.000018/vCPU-sec`) with zero VM boot overhead.

4. **Optional `$0/mo` Solo Always-Free Alternative (`e2-micro` + Cloudflare Tunnel)**
   - For solo developers or private alpha testing requiring **zero cold starts** at literally **`$0.00/mo`**:
     - Run `@harness/gateway` + SQLite/Litestream on the single Always Free **`e2-micro`** (`us-central1`, 2 shared vCPU, 1 GB RAM, 30 GB `pd-standard`).
     - Attach **Cloudflare Tunnel (`cloudflared`)** so the VM needs **no external IPv4 address** (avoiding the `$3.65/mo` in-use IPv4 fee).
     - Pair with Firestore Free Tier + 5 GB GCS Free Tier + Firebase Hosting + GitHub Releases for a **$0.00/mo** always-on control plane, migrating to Cloud Run + Spot VMs as team concurrency grows.

---

### 1.3 Itemized Monthly GCP Cost Tables (Strictly <$40/mo)

| Line Item | Idle / Solo Profile (1 user, ~2–3 hr/day) | Moderate Active Team (5–15 users, daily Spaces + Multiplayer) | Pricing Basis & Assumptions (`us-central1`) |
| :--- | :---: | :---: | :--- |
| **Cloud Run Gateway Service** (`1 vCPU`, `512 MiB`, `min=0`, `max=3`) | **`$2.59`** | **`$12.96`** | Solo: 80 hr/mo (`288k − 180k free = 108k vCPU-s × $0.000024`). Moderate: 200 hr/mo (`720k − 180k free = 540k vCPU-s × $0.000024`). RAM within 360k GiB-s Always Free quota. |
| **Cloud Run Jobs** (Burst headless/cron tasks, `1 vCPU`, `1 GiB`) | **`$0.00`** | **`$2.16`** | Solo: unused/covered. Moderate: 30 hr/mo (`108k s × $0.000018` CPU + `$0.000002` RAM). |
| **GCE Spot Sandbox Host** (On-demand auto-start/stop + gVisor) | **`$2.40`** | **`$10.42`** | Solo: `e2-medium` Spot 60 hr/mo (`$0.90`) + 30 GB `pd-standard` (`$1.20`) + ephemeral IPv4 60 hr (`$0.30`). Moderate: `e2-standard-2` Spot 120 hr/mo (`$4.82`) + 50 GB `pd-balanced` (`$5.00`) + IPv4 120 hr (`$0.60`). |
| **Cloud Firestore (Native)** | **`$0.00`** | **`$0.54`** | Solo: Always Free (`<1 GiB`, `<50k R / 20k W` per day). Moderate: free tier + ~200k extra writes (`$0.36`) + 1 GiB extra (`$0.18`). |
| **Cloud Storage (GCS Standard + Litestream + Snapshots)** | **`$0.10`** | **`$0.75`** | Solo: 10 GB total (`5 GB free + 5 GB × $0.020`). Moderate: 30 GB total (`25 GB × $0.020 = $0.50` + `$0.25` Class A/B ops). |
| **Artifact Registry** | **`$0.00`** | **`$0.15`** | Solo: `<500 MB` (2 slim Alpine digests). Moderate: 2 GiB (`1.5 GiB × $0.10`). |
| **Secret Manager** | **`$0.00`** | **`$0.24`** | Solo: `<=6` active versions. Moderate: 10 active versions (`4 × $0.06`). |
| **Firebase Hosting + GitHub Releases** | **`$0.00`** | **`$0.00`** | Static website within 10 GB / 360 MB/day free tier; all binaries hosted on GitHub Releases. |
| **Identity Platform / Firebase Auth** | **`$0.00`** | **`$0.00`** | Within 50,000 MAU Always Free tier. |
| **Cloud Logging & Monitoring** | **`$0.00`** | **`$0.00`** | Within 50 GiB/mo free ingestion via healthcheck/debug exclusion filters. |
| **Network Egress (Internet)** | **`$0.60`** | **`$2.40`** | Solo: ~5 GB @ `$0.12`/GB. Moderate: ~20 GB @ `$0.12`/GB (heavy binary downloads offloaded to GitHub). |
| **TOTAL ESTIMATED MONTHLY COST** | **`$5.69 / mo`** | **`$29.62 / mo`** | **Strictly under $40/mo** (`$10.38/mo` safety buffer at Moderate Active Team scale) |

---

### 1.4 3-Tier Automated Budget Guardrails ($25 / $35 / $40)

Because GCP Compute Engine does not halt running VMs automatically on budget notifications alone, production deploys a **3-tier defense-in-depth guardrail system**:

1. **Always-On Preemptive Resource Ceilings:**
   - **Cloud Run:** `--min-instances=0 --max-instances=3 --cpu-throttling` (caps worst-case runaway scaling).
   - **GCE Spot Host:** In-guest 15-minute idle watchdog (`sync to GCS → gcloud compute instances stop`) + hard VM quota (`MAX_SANDBOX_VMS=1` for solo, `2` for team).
   - **Cloud Logging:** Log sink exclusion filter dropping `httpRequest.requestUrl="/health"` and `severity=DEBUG`.

2. **Cloud Billing Budget + Pub/Sub Circuit Breaker (`budget-guard` Cloud Run Function):**
   Cloud Billing publishes threshold events to `projects/<id>/topics/budget-alerts`, invoking `budget-guard` with deterministic actions at each tier:

   | Threshold | Trigger | Automated Action | User Experience Impact |
   | :--- | :--- | :--- | :--- |
   | **Tier 1 — Warning** | **`$25.00` (62.5%)** | Send Slack/Discord/email alert to operator; tighten GCE Spot idle auto-stop from `15 min` → `5 min`; pause non-critical Cloud Run Jobs (cron digests). | Transparent; Spaces sleep faster when idle. |
   | **Tier 2 — Throttle & Pause Spaces** | **`$35.00` (87.5%)** | Immediately execute `compute.instances.stop` on all running GCE Spot VMs (after triggering GCS workspace flush); update Cloud Run Gateway to `--max-instances=1`; flip Firestore flag `remoteSpacesEnabled=false`. | Graceful degradation: remote cloud containers pause, while local CLI/Desktop execution, chat rooms, and auth remain online. |
   | **Tier 3 — Hard Cap & Kill Switch** | **`$40.00` (100%)** | 1. **GCP Native Spend Caps** (configured at `$40/mo` for Cloud Run, Cloud Run functions, Firebase App Hosting, and Gemini API) automatically pause metered requests without deleting data.<br>2. Pub/Sub `$40` handler enforces final GCE VM stop.<br>3. If `ENABLE_BILLING_KILLSWITCH=true`, calls Cloud Billing API `projects.updateBillingInfo` (`billingAccountName: ""`) to detach billing as an absolute zero-overage last resort. | Zero possibility of exceeding $40/mo credit limit; state remains safely persisted in GCS/Firestore. |

3. **IaC & Repository Deployment Layout (`deploy/`):**
   - `deploy/docker/gateway.Dockerfile`: Multi-stage `oven/bun:1-alpine` build for `@harness/gateway`.
   - `deploy/docker/space-sandbox.Dockerfile`: Debian/Ubuntu dev toolchain + `harness-envd` + `runsc` config for GCE Spot Spaces.
   - `deploy/terraform/`: Modular Terraform configs (`cloud_run.tf`, `firestore_gcs.tf`, `spot_sandbox.tf`, `budget_guard.tf`, `firebase_auth.tf`, `iam.tf`).
   - `deploy/gcloud/bootstrap.sh`: Idempotent `gcloud` CLI setup script for single-command deployment.

---

## Part 2 — Cross-Platform CLI & Desktop Binary Distribution

Following the decoupled client-server architecture proven by OpenCode (`opencode serve`) and Codex (`codex app-server`), the Desktop UI and CLI share the exact same **compiled Bun daemon** (`harness`). The Desktop shell never embeds agent state or SQLite directly—it supervises the local Bun binary as an `externalBin` sidecar (in Local Mode) or connects over WSS to the GCP Cloud Run Gateway (in Remote Spaces Mode).

### 2.1 Standalone CLI Cross-Compilation (`bun build --compile` 8 Targets)

Bun compiles TypeScript, workspace packages, and the Bun runtime into a single zero-dependency executable across **8 OS/architecture targets**:

```bash
# macOS (Apple Silicon & Intel)
bun build --compile --minify --sourcemap --target=bun-darwin-arm64       ./packages/cli/src/index.ts --outfile dist/harness-darwin-arm64
bun build --compile --minify --sourcemap --target=bun-darwin-x64         ./packages/cli/src/index.ts --outfile dist/harness-darwin-x64

# Linux (glibc & musl/Alpine for minimal containers and distros)
bun build --compile --minify --sourcemap --target=bun-linux-x64          ./packages/cli/src/index.ts --outfile dist/harness-linux-x64
bun build --compile --minify --sourcemap --target=bun-linux-x64-musl     ./packages/cli/src/index.ts --outfile dist/harness-linux-x64-musl
bun build --compile --minify --sourcemap --target=bun-linux-arm64        ./packages/cli/src/index.ts --outfile dist/harness-linux-arm64
bun build --compile --minify --sourcemap --target=bun-linux-arm64-musl   ./packages/cli/src/index.ts --outfile dist/harness-linux-arm64-musl

# Windows (x64 & ARM64 — .exe appended automatically by Bun)
bun build --compile --minify --sourcemap --target=bun-windows-x64        ./packages/cli/src/index.ts --outfile dist/harness-windows-x64
bun build --compile --minify --sourcemap --target=bun-windows-arm64      ./packages/cli/src/index.ts --outfile dist/harness-windows-arm64
```

**Production Cross-Compilation Guardrails:**
- Keep runtime dependencies **pure TypeScript / WASM** or use Bun built-ins (`bun:sqlite` is statically linked inside the Bun binary).
- Avoid third-party `.node` N-API native addons, which do not cross-compile across OS targets and would force per-OS native compilation matrices.
- Embed TUI/web fallback assets explicitly via Bun static asset imports (`import ... with { type: "file" }`).

---

### 2.2 Code Signing, Notarization & Hardened Runtime

#### A. macOS JSC JIT Hardened Runtime (`entitlements.plist` + `codesign` + `notarytool`)
Bun's JavaScriptCore (JSC) JIT engine allocates executable memory pages at runtime. Under macOS Hardened Runtime (`--options runtime`), signed binaries **crash immediately on launch** unless explicit JIT entitlements are embedded:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-executable-page-protection</key><true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict>
</plist>
```

On a `macos-latest` GitHub Actions runner:
```bash
# 1. Sign standalone Mach-O CLI binary (and Desktop .app bundle) with Hardened Runtime
codesign --options runtime --timestamp --entitlements entitlements.plist \
  --force --sign "$APPLE_DEVELOPER_ID" ./dist/harness-darwin-arm64

# 2. Archive and submit to Apple Notarization service
ditto -c -k --keepParent ./dist/harness-darwin-arm64 harness-darwin-arm64.zip
xcrun notarytool submit harness-darwin-arm64.zip \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_APP_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --wait

# 3. Staple offline ticket to .app / .dmg bundles (Mach-O CLI binaries verify online automatically)
xcrun stapler staple ./dist/Harness.dmg
```

#### B. Windows Authenticode Signing
To prevent Microsoft Defender SmartScreen warnings on first launch:
- Sign both `harness-windows-*.exe` CLI executables and Tauri `.msi` / NSIS setup installers using `signtool.exe` (backed by **Azure Trusted Signing** or an EV Code Signing certificate).
- Always attach an RFC-3161 SHA-256 timestamp (`http://timestamp.digicert.com`, `/fd sha256`, `/tr ...`, `/td sha256`) so signatures remain valid after certificate expiration.

---

### 2.3 Desktop Packaging & Auto-Updater (`Tauri v2` + Ed25519)

| Attribute | Tauri v2 Desktop Shell (`apps/desktop`) | Design Rationale |
| :--- | :--- | :--- |
| **Bundle Footprint** | **3–15 MB** shell + bundled Bun CLI sidecar | Rapid cold downloads and minimal GitHub Release bandwidth. |
| **Idle RAM & Launch** | **40–80 MB** RAM · **200–500 ms** cold start | Co-exists smoothly with Docker Desktop, local IDEs, and local LLMs. |
| **Sidecar Supervision** | `tauri.conf.json` `bundle.externalBin` (`harness`) | Rust supervisor checks `~/.harness/daemon.sock` (or `127.0.0.1:18789`); if absent, spawns the bundled Bun binary with an ephemeral per-boot bearer token and restarts on crash. |
| **Deep Linking** | `tauri-plugin-deep-link` (`harness://...`) | Handles OAuth callbacks and one-click `harness://install?type=plugin&id=<slug>` Marketplace installs from the web browser. |
| **Cryptographic Auto-Updater** | `tauri-plugin-updater` + **Ed25519** signature verification | Verifies `latest.json` against the baked-in Ed25519 public key before applying `.dmg` / `.msi` / `.AppImage` updates; CLI mirrors this via `harness upgrade` verifying `SHA256SUMS.txt`. |
| **WebView Parity Guardrail** | Automated Playwright/WebKit visual matrix for macOS `WKWebView`, Windows `WebView2`, and Linux `WebKitGTK` | Mitigates Linux `WebKitGTK` CSS/iframe quirks via Flatpak/AppImage packaging; keeps an Electron fallback target documented if heavy WebGPU/Chromium-only workflows are added later. |

---

### 2.4 GitHub Actions Multi-Channel Release Pipeline

On pushing a semver tag (`vX.Y.Z`), `.github/workflows/release.yml` executes a deterministic 4-stage pipeline:

1. **Cross-Compile & Desktop Matrix:**
   - `ubuntu-latest` compiles the 4 Linux + 2 Windows Bun CLI targets and builds Linux `.AppImage` / `.deb`.
   - `macos-latest` compiles `darwin-arm64` / `darwin-x64` CLIs and builds the macOS Tauri `.app` / `.dmg` (universal or per-arch).
   - `windows-latest` builds `.msi` / NSIS Desktop installers.
2. **Sign, Checksum & SLSA Attestations:**
   - Sign macOS binaries/bundles (`codesign` + `notarytool`) and Windows binaries/installers (`signtool.exe`).
   - Generate canonical `SHA256SUMS.txt` (`shasum -a 256`) and sign Ed25519 Tauri updater metadata (`latest.json`).
   - Emit **GitHub Artifact Attestations** (`actions/attest-build-provenance`) for verifiable SLSA Level 2/3 build provenance.
3. **Publish to GitHub Releases (`$0/mo` CDN):**
   - Upload all 8 CLI archives, Desktop installers, `SHA256SUMS.txt`, `SHA256SUMS.txt.sig`, and `latest.json`.
4. **Update Downstream Package Managers & Installers:**
   - **Homebrew Tap (`org/homebrew-tap`):** Automated commit updating `Formula/harness.rb` (with `on_macos`/`on_linux` + `on_arm`/`on_intel` SHA-256 blocks) and `Casks/harness.rb` (`brew install org/tap/harness`, `brew install --cask org/tap/harness`).
   - **WinGet (`microsoft/winget-pkgs`):** Automated PR via `wingetcreate update` (`winget install Org.Harness`).
   - **POSIX Shell Installer (`install.sh`):** Hosted on the Launch Website; detects `uname -s`/`uname -m` and `ldd --version` (`musl` vs `glibc`), fetches the matching GitHub Release tarball, verifies against `SHA256SUMS.txt`, and atomically installs to `~/.local/bin/harness` (or `$HARNESS_INSTALL_DIR`).
   - **PowerShell Installer (`install.ps1`):** Detects Windows `x64`/`ARM64`, downloads the GitHub Release `.zip`, validates `Get-FileHash -Algorithm SHA256`, installs to `%LOCALAPPDATA%\Harness\bin`, and updates User `PATH`.

```mermaid
sequenceDiagram
    autonumber
    actor Maintainer
    participant GHA as GitHub Actions (vX.Y.Z)
    participant Sign as Apple notarytool / Win signtool
    participant GHRel as GitHub Releases + SLSA
    participant PkgMgr as Homebrew / WinGet / install.sh
    participant Browser as User Browser (Launch Site)
    actor User

    Maintainer->>GHA: git push tag vX.Y.Z
    GHA->>GHA: Compile 8 Bun CLIs + Tauri v2 Desktop Bundles
    GHA->>Sign: Sign macOS (JIT entitlements + notarytool) & Win (Authenticode)
    Sign-->>GHA: Signed Binaries & Notarized .dmg/.msi
    GHA->>GHRel: Upload Assets + SHA256SUMS.txt + SLSA Attestations + latest.json
    GHA->>PkgMgr: Auto-update Homebrew Formula/Cask & open WinGet PR

    User->>Browser: Visit https://harness.dev
    Browser->>Browser: Tier 1: navigator.userAgentData.getHighEntropyValues(['architecture','platform'])
    alt Safari / Firefox (UA-CH unavailable)
        Browser->>Browser: Tier 2: WebGL UNMASKED_RENDERER_WEBGL (/Apple\s(M\d|GPU)/i)
    end
    alt Ambiguous / Restricted
        Browser->>Browser: Tier 3: Universal macOS .dmg + OS/Arch Switcher Dropdown
    end
    Browser-->>User: Render Matched Installer + Copyable CLI Command (brew / curl / winget)
    User->>GHRel: Download Verified Binary (Direct CDN, $0 GCP Egress)
```

---

## Part 3 — Launch Website & Marketplace Portal (`apps/web`)

### 3.1 Stack & Hosting Architecture

- **Framework:** **Next.js (App Router) + Fumadocs (`fumadocs-ui`, `fumadocs-mdx`)** for hybrid static marketing/docs + dynamic Marketplace catalog & Space preview routes (or **Astro + React Islands + Fumadocs** if deployed purely statically).
- **Hosting:** Static shell, marketing landing pages, `/docs`, and `/llms.txt` served from **Firebase Hosting (`$0/mo`)**, calling the Cloud Run Gateway / Firestore read endpoints for live Marketplace ratings or Space demo tokens.

### 3.2 Key User-Facing Surfaces

1. **3-Tier OS & CPU Auto-Detection Download Hero**
   - Because modern browsers intentionally freeze `navigator.userAgent` on macOS as `"MacIntel"` even on Apple Silicon M1–M4 hardware, naive UA parsing serves the wrong `x64` binary.
   - The Download Hero executes a **3-tier detection waterfall**:
     1. **Tier 1 — UA Client Hints (Chromium/Edge):** Calls `await navigator.userAgentData.getHighEntropyValues(["architecture", "platform", "platformVersion"])` to resolve exact `'arm'` vs `'x86'` and OS (`macOS`, `Windows`, `Linux`).
     2. **Tier 2 — WebGL GPU Renderer Fallback (Safari & Firefox):** Creates an offscreen `<canvas>` WebGL context, reads `WEBGL_debug_renderer_info` → `UNMASKED_RENDERER_WEBGL`, and matches `/Apple\s(M\d|GPU)/i` (excluding `Intel`/`AMD`/`Radeon`) to identify Apple Silicon (`darwin-arm64`).
     3. **Tier 3 — Universal Binary & Explicit Switcher:** Defaults macOS ambiguities to a Universal `.dmg` (when bundled) or exposes an immediate OS/Arch dropdown (`macOS arm64/x64`, `Linux x64/arm64/musl`, `Windows x64/arm64`) alongside copyable one-liner CLI install tabs (`brew install`, `curl -fsSL https://harness.dev/install.sh | sh`, `winget install`).

2. **Interactive `@pierre/diffs` & MCP Canvas Showcase**
   - Embeds a zero-backend **replayable agent trace viewer** directly above the fold using the exact same React components shipped in the Desktop App:
     - **`@pierre/diffs`:** Web Worker + Shiki syntax-highlighted split/unified code diffs with interactive hunk-level accept/reject/comment annotations and multiplayer cursor overlays.
     - **Sandboxed MCP App Canvas (`SEP-1865`):** Renders an isolated `<iframe>` (`sandbox="allow-scripts"`) driven by `AppBridge` JSON-RPC over `postMessage`, demonstrating live diagrams, data tables, and Space memory citations.

3. **Marketplace Browser Web Portal (`/marketplace`)**
   - Indexes curated Plugins, Skills (`SKILL.md`), Agents (`AGENT.md`), MCP Servers, and Space Blueprints from the multi-source registry.
   - Surfaces verified publisher badges, SHA-256 checksums, semver changelogs, and **declared security permission manifests** (egress domains, filesystem scopes, required tools/tokens).
   - **One-Click `harness://` Desktop Deep Links:** Each catalog card offers:
     - CLI copy snippet: `harness marketplace install <registry>/<slug>`
     - Desktop button linking to `harness://install?type=plugin&id=<slug>&registry=<url>`, which wakes the local Tauri v2 app and opens a verified permission-review modal before installation.

4. **Fumadocs MDX Hub (`/docs`) & `/llms.txt` Discovery**
   - Static MDX documentation powered by `fumadocs-mdx` with zero-latency **Orama** client-side full-text search.
   - Auto-generated CLI command, flag, and JSON-RPC/ACP schema pages generated directly from Zod schemas in `@harness/core` and `@harness/cli`.
   - First-class AI-agent accessibility: `/llms.txt`, `/llms-full.txt`, and `.md` page mirrors so coding agents (including Harness itself) can ingest documentation cleanly with minimal token overhead.
