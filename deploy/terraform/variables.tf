variable "project_id" {
  description = "GCP project ID for Harness production infrastructure."
  type        = string
}

variable "billing_account_id" {
  description = "GCP billing account ID (format: 012345-6789AB-CDEF01)."
  type        = string
}

variable "region" {
  description = "GCP region (us-central1 recommended for Always Free tiers)."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "GCP zone for zonal Compute Engine resources."
  type        = string
  default     = "us-central1-a"
}

variable "monthly_budget_usd" {
  description = "Hard monthly GCP credit budget cap in USD (used when budget_currency_code is USD)."
  type        = number
  default     = 40

  validation {
    condition     = var.monthly_budget_usd > 0 && var.monthly_budget_usd <= 40
    error_message = "monthly_budget_usd must be between 1 and 40 to enforce the <$40/mo credit guardrail."
  }
}

variable "budget_currency_code" {
  description = "ISO-4217 currency code matching the GCP billing account (e.g. USD or INR)."
  type        = string
  default     = "USD"
}

variable "monthly_budget_amount" {
  description = "Optional explicit monthly budget amount in budget_currency_code (defaults to monthly_budget_usd when null)."
  type        = number
  default     = null
}

variable "enable_billing_killswitch" {
  description = "When true, Tier 3 ($40) budget-guard detaches the billing account as a last-resort overage stop."
  type        = bool
  default     = false
}

variable "enable_e2_micro_solo" {
  description = "When true, provisions the $0/mo Always Free e2-micro solo Gateway node with Cloudflare Tunnel."
  type        = bool
  default     = false
}

variable "gateway_image" {
  description = "Artifact Registry container image URI for @harness/gateway."
  type        = string
}

variable "sandbox_image" {
  description = "Artifact Registry container image URI for Remote Space gVisor sandboxes."
  type        = string
}

variable "budget_guard_source_bucket" {
  description = "GCS bucket holding the zipped budget-guard Cloud Function source archive."
  type        = string
}

variable "budget_guard_source_object" {
  description = "GCS object path to the zipped budget-guard Cloud Function source archive."
  type        = string
}

variable "gateway_ingress" {
  description = "Cloud Run ingress setting for harness-gateway (default: internal + load balancer)."
  type        = string
  default     = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
}

variable "enable_managed_cloud_domain" {
  description = "Phase B: Enable custom domain mapping (cloud.novalo.in), uptime check, and public Cloud Run invoker (requires enable_firebase_auth_only = true)."
  type        = bool
  default     = false
}

variable "enable_firebase_auth_only" {
  description = "Phase B safety latch: Must be true before enabling public Cloud Run invocation on managed cloud."
  type        = bool
  default     = false
}

variable "managed_cloud_domain" {
  description = "Custom domain mapped to harness-gateway in Managed Novalo Cloud mode."
  type        = string
  default     = "cloud.novalo.in"
}
