resource "google_service_account" "gateway" {
  account_id   = "harness-gateway"
  display_name = "Harness Gateway Control Plane"
  description  = "Least-privilege service account for Cloud Run @harness/gateway and headless batch jobs."
}

resource "google_service_account" "spot_sandbox" {
  account_id   = "harness-spot-sandbox"
  display_name = "Harness GCE Spot Sandbox"
  description  = "Least-privilege service account for on-demand GCE Spot VMs running gVisor + harness-envd."
}

resource "google_service_account" "budget_guard" {
  account_id   = "harness-budget-guard"
  display_name = "Harness Budget Guard Circuit Breaker"
  description  = "Least-privilege service account for the 3-tier ($25/$35/$40) budget-guard Cloud Function."
}

# Custom least-privilege roles (no project-wide admin roles)
resource "google_project_iam_custom_role" "spot_sandbox_self_stop" {
  project     = var.project_id
  role_id     = "harnessSpotSandboxSelfStop"
  title       = "Harness Spot Sandbox Self-Stop"
  description = "Allows Spot sandbox VMs to stop only self-prefixed Spot sandbox instances on idle."
  permissions = ["compute.instances.stop"]
}

resource "google_project_iam_custom_role" "budget_guard_compute_stopper" {
  project     = var.project_id
  role_id     = "harnessBudgetGuardComputeStopper"
  title       = "Harness Budget Guard Compute Stopper"
  description = "Allows Budget Guard to list/get/stop only Harness Spot sandbox VMs."
  permissions = [
    "compute.instances.list",
    "compute.instances.get",
    "compute.instances.stop",
  ]
}

resource "google_project_iam_custom_role" "budget_guard_run_scaler" {
  project     = var.project_id
  role_id     = "harnessBudgetGuardRunScaler"
  title       = "Harness Budget Guard Cloud Run Scaler"
  description = "Allows Budget Guard to read and throttle only the Harness Gateway Cloud Run service."
  permissions = [
    "run.services.get",
    "run.services.update",
  ]
}

# Gateway permissions: Firestore Native, prefix-scoped GCS state bucket, Secret Manager, Spot VM lifecycle, Logging
resource "google_project_iam_member" "gateway_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_storage_bucket_iam_member" "gateway_state_bucket" {
  bucket = google_storage_bucket.state.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.gateway.email}"

  condition {
    title       = "gateway-scoped-state-prefixes"
    description = "Restrict Gateway GCS object access to Harness workspace/artifact prefixes."
    expression  = "resource.type == 'storage.googleapis.com/Bucket' || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/spaces/') || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/packs/') || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/artifacts/') || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/shared_artifacts/') || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/tmp/')"
  }
}

resource "google_secret_manager_secret_iam_member" "gateway_app_config_secret" {
  secret_id = google_secret_manager_secret.app_config.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_secret_manager_secret_iam_member" "gateway_envd_token_secret" {
  secret_id = google_secret_manager_secret.envd_token.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_project_iam_member" "gateway_compute_spot" {
  project = var.project_id
  role    = "roles/compute.instanceAdmin.v1"
  member  = "serviceAccount:${google_service_account.gateway.email}"

  condition {
    title       = "gateway-harness-spot-instances-only"
    description = "Restrict Gateway Compute instance management to Harness Spot sandbox instances in the configured zone."
    expression  = "resource.type != 'compute.googleapis.com/Instance' || resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-spot-') || resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-sandbox-')"
  }
}

resource "google_project_iam_member" "gateway_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.gateway.email}"
}

# Spot Sandbox permissions: prefix-scoped GCS workspace sync, envd token secret, self-stop, Artifact Registry pull, Logging
resource "google_storage_bucket_iam_member" "spot_sandbox_state_bucket" {
  bucket = google_storage_bucket.state.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.spot_sandbox.email}"

  condition {
    title       = "spot-sandbox-spaces-prefix-only"
    description = "Restrict Spot sandbox GCS object access strictly to the spaces/ workspace-pack prefix."
    expression  = "resource.type == 'storage.googleapis.com/Bucket' || resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/spaces/')"
  }
}

resource "google_secret_manager_secret_iam_member" "spot_sandbox_envd_token_secret" {
  secret_id = google_secret_manager_secret.envd_token.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.spot_sandbox.email}"
}

resource "google_project_iam_member" "spot_sandbox_self_stop" {
  project = var.project_id
  role    = google_project_iam_custom_role.spot_sandbox_self_stop.name
  member  = "serviceAccount:${google_service_account.spot_sandbox.email}"

  condition {
    title       = "spot-sandbox-self-stop-prefix"
    description = "Restrict compute.instances.stop to Harness Spot sandbox instances in the configured zone."
    expression  = "resource.type == 'compute.googleapis.com/Instance' && (resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-spot-') || resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-sandbox-'))"
  }
}

resource "google_artifact_registry_repository_iam_member" "spot_sandbox_ar_reader" {
  location   = google_artifact_registry_repository.harness.location
  repository = google_artifact_registry_repository.harness.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.spot_sandbox.email}"
}

resource "google_project_iam_member" "spot_sandbox_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.spot_sandbox.email}"
}

# Budget Guard permissions: scoped Spot VM stop, scoped Cloud Run max-instance clamp, Firestore flag, optional billing killswitch
resource "google_project_iam_member" "budget_guard_compute" {
  project = var.project_id
  role    = google_project_iam_custom_role.budget_guard_compute_stopper.name
  member  = "serviceAccount:${google_service_account.budget_guard.email}"

  condition {
    title       = "budget-guard-harness-spot-instances-only"
    description = "Restrict Budget Guard instance stop operations to Harness Spot sandbox VMs."
    expression  = "resource.type != 'compute.googleapis.com/Instance' || resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-spot-') || resource.name.startsWith('projects/${var.project_id}/zones/${var.zone}/instances/harness-sandbox-')"
  }
}

resource "google_project_iam_member" "budget_guard_run_admin" {
  project = var.project_id
  role    = google_project_iam_custom_role.budget_guard_run_scaler.name
  member  = "serviceAccount:${google_service_account.budget_guard.email}"

  condition {
    title       = "budget-guard-harness-gateway-service-only"
    description = "Restrict Budget Guard Cloud Run updates strictly to Harness Cloud Run services."
    expression  = "resource.name.startsWith('projects/${var.project_id}/locations/${var.region}/services/harness-')"
  }
}

resource "google_project_iam_member" "budget_guard_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.budget_guard.email}"
}

resource "google_project_iam_member" "budget_guard_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.budget_guard.email}"
}

resource "google_project_iam_member" "budget_guard_billing_killswitch" {
  count   = var.enable_billing_killswitch ? 1 : 0
  project = var.project_id
  role    = "roles/billing.projectManager"
  member  = "serviceAccount:${google_service_account.budget_guard.email}"
}
