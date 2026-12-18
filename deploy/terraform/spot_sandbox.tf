locals {
  runsc_version              = "20250721.0"
  runsc_sha256_x86_64        = "c99e8ae59283edbdbaef6d805bd8e3fb3e8b2c6cd91552a6df144b270e1c002e"
  runsc_sha256_aarch64       = "f1a86fa297970e9632d745eb1b41fa2544ce4832133eb843c66fb552cfb7c279"
  envd_port                  = 49983
  gateway_envd_source_ranges = ["10.8.0.0/28", "10.128.0.0/9"]
}

resource "google_secret_manager_secret" "envd_token" {
  secret_id = "harness-envd-token"

  replication {
    auto {}
  }
}

resource "google_compute_firewall" "spot_sandbox_envd_ingress" {
  name        = "harness-spot-sandbox-envd-ingress"
  network     = "default"
  description = "Allow harness-envd ingress strictly from Gateway Cloud Run Direct VPC / VPC connector subnets."
  direction   = "INGRESS"
  priority    = 900

  allow {
    protocol = "tcp"
    ports    = [tostring(local.envd_port)]
  }

  source_ranges = local.gateway_envd_source_ranges
  target_tags   = ["harness-spot-sandbox"]
}

resource "google_compute_firewall" "spot_sandbox_envd_deny_external" {
  name        = "harness-spot-sandbox-envd-deny-external"
  network     = "default"
  description = "Fail-closed deny on public internet ingress to harness-envd."
  direction   = "INGRESS"
  priority    = 1000

  deny {
    protocol = "tcp"
    ports    = [tostring(local.envd_port)]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["harness-spot-sandbox"]
}

resource "google_compute_instance_template" "spot_sandbox" {
  name_prefix  = "harness-spot-sandbox-"
  description  = "On-demand GCE Spot VM template running Docker + gVisor (runsc) + harness-envd"
  machine_type = "e2-medium"
  region       = var.region
  tags         = ["harness-spot-sandbox"]

  disk {
    source_image = "debian-cloud/debian-12"
    disk_type    = "pd-standard"
    disk_size_gb = 30
    auto_delete  = true
    boot         = true
  }

  scheduling {
    preemptible                 = true
    automatic_restart           = false
    provisioning_model          = "SPOT"
    instance_termination_action = "STOP"
  }

  network_interface {
    network = "default"
    access_config {
      # Ephemeral public IPv4 only while VM is running ($0.005/hr)
    }
  }

  service_account {
    email  = google_service_account.spot_sandbox.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    sandbox-image          = var.sandbox_image
    state-bucket           = google_storage_bucket.state.name
    envd-token-secret      = google_secret_manager_secret.envd_token.secret_id
    block-project-ssh-keys = "true"
    startup-script         = <<-EOT
      #!/usr/bin/env bash
      set -euo pipefail

      STATE_BUCKET="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/state-bucket)"
      SANDBOX_IMAGE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/sandbox-image)"
      ENVD_TOKEN_SECRET="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/envd-token-secret)"
      INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
      INSTANCE_ZONE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/zone | awk -F/ '{print $NF}')"
      INTERNAL_IP="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/ip || echo '127.0.0.1')"

      if ! command -v docker >/dev/null 2>&1; then
        apt-get update && apt-get install -y --no-install-recommends docker.io curl gnupg ca-certificates iptables nftables iproute2 util-linux
      fi

      if ! command -v runsc >/dev/null 2>&1; then
        ARCH="$(uname -m)"
        case "$ARCH" in
          x86_64)
            RUNSC_SHA256="${local.runsc_sha256_x86_64}"
            ;;
          aarch64)
            RUNSC_SHA256="${local.runsc_sha256_aarch64}"
            ;;
          *)
            echo "Unsupported architecture for runsc: $ARCH" >&2
            exit 1
            ;;
        esac
        URL="https://storage.googleapis.com/gvisor/releases/release/${local.runsc_version}/$${ARCH}"
        curl -fsSL "$${URL}/runsc" -o /tmp/runsc.bin
        if ! echo "$${RUNSC_SHA256}  /tmp/runsc.bin" | sha256sum -c -; then
          rm -f /tmp/runsc.bin
          echo "runsc SHA-256 verification failed" >&2
          exit 1
        fi
        install -m 0755 /tmp/runsc.bin /usr/local/bin/runsc
        rm -f /tmp/runsc.bin
        /usr/local/bin/runsc install
        systemctl restart docker
      fi

      mkdir -p /var/lib/harness-workspace /run/harness /run/harness/activity /run/harness/secrets /run/harness/token
      mountpoint -q /run/harness/secrets || mount -t tmpfs -o mode=0700,nosuid,nodev,noexec tmpfs /run/harness/secrets
      mountpoint -q /run/harness/token || mount -t tmpfs -o mode=0700,nosuid,nodev,noexec tmpfs /run/harness/token
      chmod 0700 /run/harness/secrets /run/harness/token

      SPACE_PREFIX="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/space-prefix 2>/dev/null || echo "spaces/$${INSTANCE_NAME}")"
      gcloud storage cp "gs://$${STATE_BUCKET}/$${SPACE_PREFIX}/workspace.tar.gz" /tmp/workspace.tar.gz 2>/dev/null \
        && tar -xzf /tmp/workspace.tar.gz -C /var/lib/harness-workspace || true

      # 30-second ACPI SIGTERM Spot preemption handler
      cat <<'SHUTDOWN_EOF' > /usr/local/bin/harness-spot-sync.sh
      #!/usr/bin/env bash
      set -euo pipefail
      STATE_BUCKET="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/state-bucket)"
      INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
      SPACE_PREFIX="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/space-prefix 2>/dev/null || echo "spaces/$${INSTANCE_NAME}")"
      docker stop -t 10 harness-space || true
      tar -czf /tmp/workspace-sync.tar.gz -C /var/lib/harness-workspace . || true
      gcloud storage cp /tmp/workspace-sync.tar.gz "gs://$${STATE_BUCKET}/$${SPACE_PREFIX}/workspace.tar.gz" || true
      SHUTDOWN_EOF
      chmod 0755 /usr/local/bin/harness-spot-sync.sh

      cat <<'UNIT_EOF' > /etc/systemd/system/harness-preempt-sync.service
      [Unit]
      Description=Flush Harness Space workspace to GCS on ACPI SIGTERM / preemption
      DefaultDependencies=no
      Before=shutdown.target reboot.target halt.target

      [Service]
      Type=oneshot
      ExecStart=/usr/local/bin/harness-spot-sync.sh

      [Install]
      WantedBy=halt.target reboot.target shutdown.target
      UNIT_EOF
      systemctl enable harness-preempt-sync.service

      # 15-minute idle watchdog (900s) -> sync to GCS + gcloud compute instances stop
      cat <<'WATCHDOG_EOF' > /usr/local/bin/harness-idle-watchdog.sh
      #!/usr/bin/env bash
      set -euo pipefail
      IDLE_LIMIT_SEC="$${HARNESS_IDLE_TIMEOUT_SEC:-900}"
      STATE_FILE="/run/harness/activity/last-activity"
      date +%s > "$STATE_FILE"
      while true; do
        sleep 60
        if docker inspect -f '{{.State.Running}}' harness-space >/dev/null 2>&1; then
          CONTAINER_RUNNING="$(docker inspect -f '{{.State.Running}}' harness-space 2>/dev/null || echo false)"
          if [[ "$CONTAINER_RUNNING" != "true" ]]; then
            /usr/local/bin/harness-spot-sync.sh
            INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
            INSTANCE_ZONE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/zone | awk -F/ '{print $NF}')"
            gcloud compute instances stop "$INSTANCE_NAME" --zone="$INSTANCE_ZONE" --quiet
            exit 0
          fi
        fi
        if ss -Htn state established "( sport = :${local.envd_port} )" 2>/dev/null | grep -q . \
          || [[ -n "$(find /var/lib/harness-workspace -maxdepth 3 -newer "$STATE_FILE" -print -quit 2>/dev/null)" ]]; then
          date +%s > "$STATE_FILE"
        fi
        FILE_MTIME="$(stat -c %Y "$STATE_FILE" 2>/dev/null || date +%s)"
        FILE_VAL="$(cat "$STATE_FILE" 2>/dev/null || echo "$FILE_MTIME")"
        LAST_ACTIVE="$(( FILE_VAL > FILE_MTIME ? FILE_VAL : FILE_MTIME ))"
        NOW="$(date +%s)"
        if (( NOW - LAST_ACTIVE >= IDLE_LIMIT_SEC )); then
          /usr/local/bin/harness-spot-sync.sh
          INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
          INSTANCE_ZONE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/zone | awk -F/ '{print $NF}')"
          gcloud compute instances stop "$INSTANCE_NAME" --zone="$INSTANCE_ZONE" --quiet
          exit 0
        fi
      done
      WATCHDOG_EOF
      chmod 0755 /usr/local/bin/harness-idle-watchdog.sh
      nohup /usr/local/bin/harness-idle-watchdog.sh >/var/log/harness-watchdog.log 2>&1 &

      REGION="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/zone | awk -F/ '{print $NF}' | sed 's/-[a-z]$//')"
      gcloud auth configure-docker "$${REGION:-us-central1}-docker.pkg.dev" --quiet || true

      # Retrieve HARNESS_ENVD_TOKEN from Secret Manager onto tmpfs (0600); fail closed if empty
      umask 0077
      ENVD_TOKEN="$(gcloud secrets versions access latest --secret="$${ENVD_TOKEN_SECRET}" 2>/dev/null || true)"
      if [[ -z "$ENVD_TOKEN" ]]; then
        echo "Error: Secret Manager secret '$${ENVD_TOKEN_SECRET}' is empty or unreachable (fail-closed)" >&2
        exit 1
      fi

      CONTAINER_UID="$(docker run --rm --entrypoint id "$SANDBOX_IMAGE" -u 2>/dev/null || echo 100)"
      chown -R "$${CONTAINER_UID}:0" /var/lib/harness-workspace
      chmod 0755 /var/lib/harness-workspace
      chown "$${CONTAINER_UID}:0" /run/harness/activity
      chmod 0700 /run/harness/activity
      touch /run/harness/activity/last-activity
      chown "$${CONTAINER_UID}:0" /run/harness/activity/last-activity
      chmod 0600 /run/harness/activity/last-activity
      printf '%s\n' "$ENVD_TOKEN" > /run/harness/token/envd-token
      unset ENVD_TOKEN
      chown "$${CONTAINER_UID}:0" /run/harness/token /run/harness/token/envd-token
      chmod 0700 /run/harness/token
      chmod 0600 /run/harness/token/envd-token

      cat <<ENV_EOF > /run/harness/secrets/envd.env
      HARNESS_ENVD_HOST=0.0.0.0
      HARNESS_ENVD_PORT=${local.envd_port}
      HARNESS_ENVD_TOKEN_FILE=/run/harness/token/envd-token
      HARNESS_ACTIVITY_FILE=/run/harness/activity/last-activity
      HARNESS_WORKSPACE_DIR=/workspace
      ENV_EOF
      chmod 0600 /run/harness/secrets/envd.env

      docker rm -f harness-space || true
      docker run -d --name harness-space \
        --runtime=runsc \
        --cap-drop=ALL \
        --security-opt=no-new-privileges \
        --read-only \
        --pids-limit=256 \
        --memory=3072m \
        --tmpfs /tmp:rw,noexec,nosuid,size=512m \
        -p "$${INTERNAL_IP}:${local.envd_port}:${local.envd_port}" \
        --env-file /run/harness/secrets/envd.env \
        -v /run/harness/activity:/run/harness/activity:rw \
        -v /run/harness/token:/run/harness/token:rw \
        -v /var/lib/harness-workspace:/workspace:rw \
        "$SANDBOX_IMAGE"
      rm -f /run/harness/secrets/envd.env

      # Enforce netns-ebpf.sh + iptables drop on 169.254.169.254 and RFC1918; fail closed on error
      if ! docker cp harness-space:/opt/harness/netns-ebpf.sh /usr/local/bin/harness-netns-ebpf.sh \
        || ! chmod 0755 /usr/local/bin/harness-netns-ebpf.sh \
        || ! /usr/local/bin/harness-netns-ebpf.sh container-guard --container harness-space; then
        docker rm -f harness-space || true
        echo "Error: failed to enforce netns-ebpf.sh metadata/RFC1918 isolation" >&2
        exit 1
      fi
    EOT
  }

  lifecycle {
    create_before_destroy = true
  }
}
