# Phase B: Managed Novalo Cloud (cloud.novalo.in) domain mapping, public invoker safety latch,
# and Cloud Monitoring uptime probe. Disabled by default (enable_managed_cloud_domain = false).

resource "google_cloud_run_domain_mapping" "managed_cloud" {
  count    = var.enable_managed_cloud_domain ? 1 : 0
  location = var.region
  name     = var.managed_cloud_domain

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = google_cloud_run_v2_service.gateway.name
  }
}

# Safety-latched public invoker: ONLY enabled when BOTH managed domain AND Firebase RS256 auth latch are true.
resource "google_cloud_run_v2_service_iam_member" "managed_cloud_public_invoker" {
  count    = var.enable_managed_cloud_domain && var.enable_firebase_auth_only ? 1 : 0
  project  = var.project_id
  location = google_cloud_run_v2_service.gateway.location
  name     = google_cloud_run_v2_service.gateway.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_monitoring_uptime_check_config" "managed_cloud_health" {
  count        = var.enable_managed_cloud_domain ? 1 : 0
  display_name = "AIHarness Managed Cloud (${var.managed_cloud_domain}) /health"
  timeout      = "10s"
  period       = "300s"

  http_check {
    path         = "/health"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = var.managed_cloud_domain
    }
  }
}
