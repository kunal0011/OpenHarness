locals {
  cloudflared_version      = "2025.7.0"
  cloudflared_sha256_amd64 = "a65ceb838f1deb941f7ea9101ff54eaba04179135fd562456a59ea293479e113"
  cloudflared_sha256_arm64 = "f2e5b913d26bf65909c13ccd84345d5639c63a57a18583e9370a0b7507ebc1f9"
}

# Optional $0/mo Always Free e2-micro solo Gateway + Litestream node
# Zero external IPv4 (no access_config) — exposed exclusively via Cloudflare Tunnel (cloudflared).
resource "google_compute_instance" "e2_micro_solo" {
  count        = var.enable_e2_micro_solo ? 1 : 0
  name         = "harness-e2-micro-solo"
  machine_type = "e2-micro"
  zone         = var.zone

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      type  = "pd-standard"
      size  = 30
    }
  }

  # Deliberately omit access_config so no external IPv4 ($3.65/mo) is allocated.
  # Traffic flows securely through Cloudflare Tunnel (cloudflared).
  network_interface {
    network = "default"
  }

  service_account {
    email  = google_service_account.gateway.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    gateway-image          = var.gateway_image
    state-bucket           = google_storage_bucket.state.name
    block-project-ssh-keys = "true"
    startup-script         = <<-EOT
      #!/usr/bin/env bash
      set -euo pipefail

      # Install pinned cloudflared for zero-IPv4 ingress tunnel with SHA-256 verification
      if ! command -v cloudflared >/dev/null 2>&1; then
        DEB_ARCH="$(dpkg --print-architecture)"
        case "$DEB_ARCH" in
          amd64)
            CLOUDFLARED_SHA256="${local.cloudflared_sha256_amd64}"
            ;;
          arm64)
            CLOUDFLARED_SHA256="${local.cloudflared_sha256_arm64}"
            ;;
          *)
            echo "Unsupported architecture for cloudflared: $DEB_ARCH" >&2
            exit 1
            ;;
        esac
        curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/${local.cloudflared_version}/cloudflared-linux-$${DEB_ARCH}.deb" -o /tmp/cloudflared.deb
        if ! echo "$${CLOUDFLARED_SHA256}  /tmp/cloudflared.deb" | sha256sum -c -; then
          rm -f /tmp/cloudflared.deb
          echo "cloudflared SHA-256 verification failed" >&2
          exit 1
        fi
        dpkg -i /tmp/cloudflared.deb
        rm -f /tmp/cloudflared.deb
      fi

      # Install Docker to run @harness/gateway + Litestream
      if ! command -v docker >/dev/null 2>&1; then
        apt-get update && apt-get install -y --no-install-recommends docker.io ca-certificates
      fi
    EOT
  }

  tags = ["harness-solo-tunnel"]
}
