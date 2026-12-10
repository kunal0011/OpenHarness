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

# Gateway permissions: Firestore Native, GCS state bucket, Secret Manager, Spot VM lifecycle, Logging
resource "google_project_iam_member" "gateway_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_storage_bucket_iam_member" "gateway_state_bucket" {
  bucket = google_storage_bucket.state.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_secret_manager_secret_iam_member" "gateway_app_config_secret" {
  secret_id = google_secret_manager_secret.app_config.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_project_iam_member" "gateway_compute_spot" {
  project = var.project_id
  role    = "roles/compute.instanceAdmin.v1"
  member  = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_project_iam_member" "gateway_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.gateway.email}"
}

# Spot Sandbox permissions: GCS workspace/ShadowGit sync, Artifact Registry pull, Logging
resource "google_storage_bucket_iam_member" "spot_sandbox_state_bucket" {
  bucket = google_storage_bucket.state.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.spot_sandbox.email}"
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

# Budget Guard permissions: stop Spot VMs, clamp Cloud Run max instances, update Firestore flag, optional billing killswitch
resource "google_project_iam_member" "budget_guard_compute" {
  project = var.project_id
  role    = "roles/compute.instanceAdmin.v1"
  member  = "serviceAccount:${google_service_account.budget_guard.email}"
}

resource "google_project_iam_member" "budget_guard_run_admin" {
  project = var.project_id
  role    = "roles/run.admin"
  member  = "serviceAccount:${google_service_account.budget_guard.email}"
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
