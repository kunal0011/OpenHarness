resource "google_firestore_database" "default" {
  project     = var.project_id
  name        = "(default)"
  location_id = var.region
  type        = "FIRESTORE_NATIVE"
}

resource "google_storage_bucket" "state" {
  name                        = "${var.project_id}-harness-state"
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true

  lifecycle_rule {
    condition {
      age            = 7
      matches_prefix = ["tmp/", "packs/tmp/"]
    }
    action {
      type = "Delete"
    }
  }
}

# Single packed JSON secret keeps active secret versions <= 6 (Always Free tier)
resource "google_secret_manager_secret" "app_config" {
  secret_id = "harness-app-config"

  replication {
    auto {}
  }
}

# Exclude noisy /health probe and DEBUG logs to stay within 50 GiB/mo Cloud Logging free tier
resource "google_logging_project_exclusion" "health_and_debug" {
  name        = "harness-exclude-health-and-debug"
  description = "Drop /health probes and DEBUG logs to keep Cloud Logging within 50 GiB/mo Always Free ingestion"
  filter      = "httpRequest.requestUrl:\"/health\" OR severity=DEBUG"
}
