resource "google_firestore_database" "default" {
  project     = var.project_id
  name        = "(default)"
  location_id = var.region
  type        = "FIRESTORE_NATIVE"
}

# Composite indexes required by CloudStorageAdapter queries
resource "google_firestore_index" "event_replay_log_session_event_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "event_replay_log"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "eventId"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "event_replay_log_session_seq_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "event_replay_log"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "seq"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "event_replay_log_session_seq_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "event_replay_log"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "seq"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "event_replay_log_session_timestamp_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "event_replay_log"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "timestamp"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "shared_artifacts_space_acl_updated_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "shared_artifacts"
  query_scope = "COLLECTION"

  fields {
    field_path = "spaceId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "aclTag"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "shared_artifacts_space_path_acl_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "shared_artifacts"
  query_scope = "COLLECTION"

  fields {
    field_path = "spaceId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "path"
    order      = "ASCENDING"
  }
  fields {
    field_path = "aclTag"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "audit_log_space_timestamp_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "audit_log"
  query_scope = "COLLECTION"

  fields {
    field_path = "spaceId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "timestamp"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "checkpoints_session_created_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "checkpoints"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "space_members_space_user_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "space_members"
  query_scope = "COLLECTION"

  fields {
    field_path = "spaceId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "userId"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "space_members_space_added_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "space_members"
  query_scope = "COLLECTION"

  fields {
    field_path = "spaceId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "addedAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "tasks_session_status_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_session_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_kind_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_status_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_kind_status_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_session_kind_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "tasks_session_kind_status_started_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "startedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "permission_grants_session_scope_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "permission_grants"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "scope"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "permission_grants_session_created_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "permission_grants"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "permission_grants_session_agent_created_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "permission_grants"
  query_scope = "COLLECTION"

  fields {
    field_path = "sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "agentId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "permission_grants_agent_created_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "permission_grants"
  query_scope = "COLLECTION"

  fields {
    field_path = "agentId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "auth_pairing_status_created_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "auth_pairing"
  query_scope = "COLLECTION"

  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "session_worktrees_status_updated_desc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "session_worktrees"
  query_scope = "COLLECTION"

  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "cron_jobs_enabled_created_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "cron_jobs"
  query_scope = "COLLECTION"

  fields {
    field_path = "enabled"
    order      = "ASCENDING"
  }
  fields {
    field_path = "createdAt"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "auth_pairing_code_status_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "auth_pairing"
  query_scope = "COLLECTION"

  fields {
    field_path = "code"
    order      = "ASCENDING"
  }
  fields {
    field_path = "status"
    order      = "ASCENDING"
  }
}

resource "google_firestore_index" "custom_registries_scope_name_asc" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "custom_registries"
  query_scope = "COLLECTION"

  fields {
    field_path = "scope"
    order      = "ASCENDING"
  }
  fields {
    field_path = "name"
    order      = "ASCENDING"
  }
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
