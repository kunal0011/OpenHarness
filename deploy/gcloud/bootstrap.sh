#!/usr/bin/env bash
# Idempotent GCP bootstrap script for Harness (<$40/mo production topology).
# Enables required APIs, provisions Terraform state & Artifact Registry, builds
# and pushes gateway.Dockerfile, packages budget-guard, and runs Terraform.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TF_DIR="${REPO_ROOT}/deploy/terraform"

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
BILLING_ACCOUNT_ID="${GCP_BILLING_ACCOUNT_ID:-}"
REGION="${GCP_REGION:-us-central1}"
ZONE="${GCP_ZONE:-us-central1-a}"
MONTHLY_BUDGET_USD="${MONTHLY_BUDGET_USD:-40}"
ENABLE_BILLING_KILLSWITCH="${ENABLE_BILLING_KILLSWITCH:-false}"
ENABLE_E2_MICRO_SOLO="${ENABLE_E2_MICRO_SOLO:-false}"
IMAGE_TAG="${IMAGE_TAG:-$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"

usage() {
  cat <<'EOF'
Usage: deploy/gcloud/bootstrap.sh [options]

Environment / Flags:
  --project <id>                 GCP project ID (default: GCP_PROJECT_ID or gcloud config)
  --billing-account <id>         GCP billing account ID (required)
  --region <region>              GCP region (default: us-central1)
  --zone <zone>                  GCP zone (default: us-central1-a)
  --budget <usd>                 Monthly budget cap USD <= 40 (default: 40)
  --enable-killswitch            Enable Tier 3 ($40) billing detachment killswitch
  --enable-e2-micro-solo         Provision optional $0/mo e2-micro solo node
  --tag <tag>                    Container image tag (default: git short SHA)
  -h, --help                     Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      PROJECT_ID="$2"
      shift 2
      ;;
    --billing-account)
      BILLING_ACCOUNT_ID="$2"
      shift 2
      ;;
    --region)
      REGION="$2"
      shift 2
      ;;
    --zone)
      ZONE="$2"
      shift 2
      ;;
    --budget)
      MONTHLY_BUDGET_USD="$2"
      shift 2
      ;;
    --enable-killswitch)
      ENABLE_BILLING_KILLSWITCH="true"
      shift
      ;;
    --enable-e2-micro-solo)
      ENABLE_E2_MICRO_SOLO="true"
      shift
      ;;
    --tag)
      IMAGE_TAG="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${PROJECT_ID}" ]]; then
  echo "Error: GCP project ID is required (--project or GCP_PROJECT_ID)." >&2
  exit 2
fi

if [[ -z "${BILLING_ACCOUNT_ID}" ]]; then
  echo "Error: GCP billing account ID is required (--billing-account or GCP_BILLING_ACCOUNT_ID)." >&2
  exit 2
fi

TF_STATE_BUCKET="${TF_STATE_BUCKET:-${PROJECT_ID}-harness-tfstate}"
ARTIFACT_REPO="harness"
AR_HOST="${REGION}-docker.pkg.dev"
GATEWAY_IMAGE="${AR_HOST}/${PROJECT_ID}/${ARTIFACT_REPO}/gateway:${IMAGE_TAG}"
SANDBOX_IMAGE="${AR_HOST}/${PROJECT_ID}/${ARTIFACT_REPO}/space-sandbox:${IMAGE_TAG}"
BUDGET_GUARD_ZIP_OBJECT="functions/budget-guard-${IMAGE_TAG}.zip"

REQUIRED_APIS=(
  "run.googleapis.com"
  "compute.googleapis.com"
  "firestore.googleapis.com"
  "storage.googleapis.com"
  "artifactregistry.googleapis.com"
  "secretmanager.googleapis.com"
  "cloudfunctions.googleapis.com"
  "pubsub.googleapis.com"
  "billingbudgets.googleapis.com"
  "identitytoolkit.googleapis.com"
)

echo "==> Enabling required GCP APIs on project ${PROJECT_ID}..."
gcloud services enable "${REQUIRED_APIS[@]}" \
  --project="${PROJECT_ID}" \
  --quiet

echo "==> Ensuring Terraform state bucket gs://${TF_STATE_BUCKET} exists..."
if ! gcloud storage buckets describe "gs://${TF_STATE_BUCKET}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${TF_STATE_BUCKET}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --uniform-bucket-level-access \
    --quiet
  gcloud storage buckets update "gs://${TF_STATE_BUCKET}" \
    --versioning \
    --quiet
fi

echo "==> Ensuring Artifact Registry repository ${ARTIFACT_REPO} exists..."
if ! gcloud artifacts repositories describe "${ARTIFACT_REPO}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" >/dev/null 2>&1; then
  gcloud artifacts repositories create "${ARTIFACT_REPO}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --repository-format=docker \
    --description="Slim container images for Harness Gateway and Remote Spaces" \
    --quiet
fi

echo "==> Configuring Docker authentication for ${AR_HOST}..."
gcloud auth configure-docker "${AR_HOST}" --quiet

echo "==> Building and pushing @harness/gateway (${GATEWAY_IMAGE})..."
docker build \
  -f "${REPO_ROOT}/deploy/docker/gateway.Dockerfile" \
  -t "${GATEWAY_IMAGE}" \
  "${REPO_ROOT}"
docker push "${GATEWAY_IMAGE}"

if [[ "${PUSH_SANDBOX_IMAGE:-false}" == "true" ]]; then
  echo "==> Building and pushing space-sandbox (${SANDBOX_IMAGE})..."
  docker build \
    -f "${REPO_ROOT}/deploy/docker/space-sandbox.Dockerfile" \
    -t "${SANDBOX_IMAGE}" \
    "${REPO_ROOT}"
  docker push "${SANDBOX_IMAGE}"
fi

echo "==> Building, packaging, and uploading budget-guard Cloud Function source..."
TMP_STAGE="$(mktemp -d -t budget-guard-stage-XXXXXX)"
TMP_ZIP="$(mktemp -t budget-guard-XXXXXX.zip)"
trap 'rm -rf "${TMP_STAGE}" "${TMP_ZIP}"' EXIT
bun build "${REPO_ROOT}/deploy/budget-guard/index.ts" \
  --target=node \
  --format=esm \
  --outfile="${TMP_STAGE}/index.js"
bun -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  pkg.main = "./index.js";
  pkg.type = "module";
  pkg.engines = { node: "20" };
  delete pkg.scripts;
  fs.writeFileSync(process.argv[2], JSON.stringify(pkg, null, 2) + "\n");
' "${REPO_ROOT}/deploy/budget-guard/package.json" "${TMP_STAGE}/package.json"
(
  cd "${TMP_STAGE}"
  zip -q -r "${TMP_ZIP}" package.json index.js
)
gcloud storage cp "${TMP_ZIP}" "gs://${TF_STATE_BUCKET}/${BUDGET_GUARD_ZIP_OBJECT}" --quiet

echo "==> Running Terraform init && apply..."
terraform -chdir="${TF_DIR}" init -upgrade \
  -backend-config="bucket=${TF_STATE_BUCKET}" \
  -backend-config="prefix=harness/prod"

terraform -chdir="${TF_DIR}" apply -auto-approve \
  -var="project_id=${PROJECT_ID}" \
  -var="billing_account_id=${BILLING_ACCOUNT_ID}" \
  -var="region=${REGION}" \
  -var="zone=${ZONE}" \
  -var="monthly_budget_usd=${MONTHLY_BUDGET_USD}" \
  -var="enable_billing_killswitch=${ENABLE_BILLING_KILLSWITCH}" \
  -var="enable_e2_micro_solo=${ENABLE_E2_MICRO_SOLO}" \
  -var="gateway_image=${GATEWAY_IMAGE}" \
  -var="sandbox_image=${SANDBOX_IMAGE}" \
  -var="budget_guard_source_bucket=${TF_STATE_BUCKET}" \
  -var="budget_guard_source_object=${BUDGET_GUARD_ZIP_OBJECT}"

echo "==> Harness GCP deployment complete."
