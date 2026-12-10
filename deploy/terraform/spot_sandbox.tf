resource "google_compute_instance_template" "spot_sandbox" {
  name_prefix  = "harness-spot-sandbox-"
  description  = "On-demand GCE Spot VM template running Docker + gVisor (runsc) + harness-envd"
  machine_type = "e2-medium"
  region       = var.region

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
    sandbox-image  = var.sandbox_image
    state-bucket   = google_storage_bucket.state.name
    startup-script = <<-EOT
      #!/usr/bin/env bash
      set -euo pipefail

      STATE_BUCKET="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/state-bucket)"
      SANDBOX_IMAGE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/sandbox-image)"
      INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
      INSTANCE_ZONE="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/zone | awk -F/ '{print $NF}')"

      if ! command -v docker >/dev/null 2>&1; then
        apt-get update && apt-get install -y --no-install-recommends docker.io curl gnupg ca-certificates
      fi

      if ! command -v runsc >/dev/null 2>&1; then
        ARCH="$(uname -m)"
        URL="https://storage.googleapis.com/gvisor/releases/release/latest/$${ARCH}"
        curl -fsSL "$${URL}/runsc" -o /usr/local/bin/runsc
        chmod 0755 /usr/local/bin/runsc
        /usr/local/bin/runsc install
        systemctl restart docker
      fi

      mkdir -p /var/lib/harness-workspace /run/harness
      gcloud storage cp "gs://$${STATE_BUCKET}/spaces/$${INSTANCE_NAME}/workspace.tar.gz" /tmp/workspace.tar.gz 2>/dev/null \
        && tar -xzf /tmp/workspace.tar.gz -C /var/lib/harness-workspace || true

      flush_workspace_to_gcs() {
        tar -czf /tmp/workspace-sync.tar.gz -C /var/lib/harness-workspace . || true
        gcloud storage cp /tmp/workspace-sync.tar.gz "gs://$${STATE_BUCKET}/spaces/$${INSTANCE_NAME}/workspace.tar.gz" || true
      }

      # 30-second ACPI SIGTERM Spot preemption handler
      cat <<'SHUTDOWN_EOF' > /usr/local/bin/harness-spot-sync.sh
      #!/usr/bin/env bash
      set -euo pipefail
      STATE_BUCKET="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/state-bucket)"
      INSTANCE_NAME="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)"
      docker stop -t 10 harness-space || true
      tar -czf /tmp/workspace-sync.tar.gz -C /var/lib/harness-workspace . || true
      gcloud storage cp /tmp/workspace-sync.tar.gz "gs://$${STATE_BUCKET}/spaces/$${INSTANCE_NAME}/workspace.tar.gz" || true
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
      STATE_FILE="/run/harness/last-activity"
      date +%s > "$STATE_FILE"
      while true; do
        sleep 60
        LAST_ACTIVE="$(cat "$STATE_FILE" 2>/dev/null || date +%s)"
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

      gcloud auth configure-docker "$${REGION:-us-central1}-docker.pkg.dev" --quiet || true
      docker rm -f harness-space || true
      docker run -d --name harness-space \
        --runtime=runsc \
        --cap-drop=ALL \
        --read-only \
        --tmpfs /tmp:rw,noexec,nosuid,size=512m \
        -v /var/lib/harness-workspace:/workspace:rw \
        "$SANDBOX_IMAGE"
    EOT
  }

  lifecycle {
    create_before_destroy = true
  }
}
