resource "google_artifact_registry_repository" "harness" {
  location      = var.region
  repository_id = "harness"
  description   = "Slim container images for Harness Gateway and Remote Spaces"
  format        = "DOCKER"

  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "keep-latest-2-digests"
    action = "KEEP"

    most_recent_versions {
      keep_count = 2
    }
  }

  cleanup_policies {
    id     = "delete-older-digests"
    action = "DELETE"

    condition {
      tag_state = "ANY"
    }
  }
}

resource "google_cloud_run_v2_service" "gateway" {
  name                = "harness-gateway"
  location            = var.region
  ingress             = var.gateway_ingress
  deletion_protection = false

  template {
    service_account                  = google_service_account.gateway.email
    timeout                          = "3600s"
    max_instance_request_concurrency = 80

    scaling {
      min_instance_count = 0
      max_instance_count = 3
    }

    vpc_access {
      network_interfaces {
        network    = "default"
        subnetwork = "default"
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.gateway_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }

      env {
        name  = "HARNESS_CLOUD_MODE"
        value = "true"
      }

      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }

      env {
        name  = "GCP_REGION"
        value = var.region
      }

      env {
        name  = "GCP_ZONE"
        value = var.zone
      }

      env {
        name  = "HARNESS_CLOUD_RUN_JOB_NAME"
        value = "harness-headless-batch"
      }

      env {
        name  = "HARNESS_GCS_BUCKET"
        value = google_storage_bucket.state.name
      }

      env {
        name = "HARNESS_APP_CONFIG_JSON"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.app_config.secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "HARNESS_ENVD_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.envd_token.secret_id
            version = "latest"
          }
        }
      }
    }
  }
}

# Explicit Cloud Run invoker IAM (never allUsers / public unauthenticated invocation)
resource "google_cloud_run_v2_service_iam_member" "gateway_invoker_self" {
  project  = var.project_id
  location = google_cloud_run_v2_service.gateway.location
  name     = google_cloud_run_v2_service.gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_cloud_run_v2_service_iam_member" "gateway_invoker_budget_guard" {
  project  = var.project_id
  location = google_cloud_run_v2_service.gateway.location
  name     = google_cloud_run_v2_service.gateway.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.budget_guard.email}"
}

resource "google_cloud_run_v2_job" "headless_batch" {
  name                = "harness-headless-batch"
  location            = var.region
  deletion_protection = false

  template {
    template {
      service_account = google_service_account.gateway.email
      # Cloud Run Jobs task_timeout (600s max per batch task)
      timeout = "600s"

      vpc_access {
        network_interfaces {
          network    = "default"
          subnetwork = "default"
        }
        egress = "PRIVATE_RANGES_ONLY"
      }

      containers {
        image = var.gateway_image

        resources {
          limits = {
            cpu    = "1"
            memory = "1Gi"
          }
        }

        env {
          name  = "HARNESS_CLOUD_MODE"
          value = "true"
        }

        env {
          name  = "GCP_PROJECT_ID"
          value = var.project_id
        }

        env {
          name  = "HARNESS_GCS_BUCKET"
          value = google_storage_bucket.state.name
        }

        env {
          name = "HARNESS_APP_CONFIG_JSON"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.app_config.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }
}
