data "google_project" "current" {
  project_id = var.project_id
}

resource "google_pubsub_topic" "budget_alerts" {
  name = "budget-alerts"
}

resource "google_billing_budget" "monthly_cap" {
  billing_account = var.billing_account_id
  display_name    = "harness-monthly-${var.monthly_budget_usd}-guard"

  budget_filter {
    projects = ["projects/${data.google_project.current.number}"]
  }

  amount {
    specified_amount {
      currency_code = var.budget_currency_code
      units         = tostring(coalesce(var.monthly_budget_amount, var.monthly_budget_usd))
    }
  }

  # Tier 1 ($25 on $40 budget): Warning & tighten idle timeout to 5m
  threshold_rules {
    threshold_percent = 0.625
  }

  # Tier 2 ($35 on $40 budget): Throttle Cloud Run max=1 & stop all Spot VMs
  threshold_rules {
    threshold_percent = 0.875
  }

  # Tier 3 ($40 on $40 budget): Hard cap & optional billing killswitch
  threshold_rules {
    threshold_percent = 1.0
  }

  all_updates_rule {
    pubsub_topic   = google_pubsub_topic.budget_alerts.id
    schema_version = "1.0"
  }
}

resource "google_cloudfunctions2_function" "budget_guard" {
  name        = "budget-guard"
  location    = var.region
  description = "3-tier automated budget circuit breaker ($25 warn / $35 throttle / $40 hard cap)"

  build_config {
    runtime     = "nodejs22"
    entry_point = "budgetGuardHandler"

    source {
      storage_source {
        bucket = var.budget_guard_source_bucket
        object = var.budget_guard_source_object
      }
    }
  }

  service_config {
    min_instance_count    = 0
    max_instance_count    = 1
    available_memory      = "256Mi"
    service_account_email = google_service_account.budget_guard.email

    environment_variables = {
      GCP_PROJECT_ID            = var.project_id
      GCP_REGION                = var.region
      GCP_ZONE                  = var.zone
      ENABLE_BILLING_KILLSWITCH = tostring(var.enable_billing_killswitch)
      CLOUD_RUN_SERVICE         = google_cloud_run_v2_service.gateway.name
    }
  }

  event_trigger {
    trigger_region = var.region
    event_type     = "google.cloud.pubsub.topic.v1.messagePublished"
    pubsub_topic   = google_pubsub_topic.budget_alerts.id
    retry_policy   = "RETRY_POLICY_DO_NOT_RETRY"
  }
}
