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
    gateway-image  = var.gateway_image
    state-bucket   = google_storage_bucket.state.name
    startup-script = <<-EOT
      #!/usr/bin/env bash
      set -euo pipefail

      # Install cloudflared for zero-IPv4 ingress tunnel
      if ! command -v cloudflared >/dev/null 2>&1; then
        curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o /tmp/cloudflared.deb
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
