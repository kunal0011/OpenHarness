#!/usr/bin/env bash
set -euo pipefail

REPO="${HARNESS_REPO:-kunal0011/harness}"
INSTALL_DIR="${HARNESS_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${HARNESS_VERSION:-}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found in PATH" >&2
    exit 1
  fi
}

need_cmd uname
need_cmd curl
need_cmd mktemp
need_cmd chmod
need_cmd mv

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$ARCH" in
  x86_64|amd64)
    NORMALIZED_ARCH="x64"
    ;;
  arm64|aarch64)
    NORMALIZED_ARCH="arm64"
    ;;
  *)
    echo "Error: unsupported CPU architecture '$ARCH'" >&2
    exit 1
    ;;
esac

LIBC_SUFFIX=""
case "$OS" in
  Darwin)
    TARGET_OS="darwin"
    ;;
  Linux)
    TARGET_OS="linux"
    LDD_OUT="$(ldd --version 2>&1 || true)"
    if printf '%s' "$LDD_OUT" | grep -qi 'musl'; then
      LIBC_SUFFIX="-musl"
    elif ls /lib/ld-musl-*.so* >/dev/null 2>&1; then
      LIBC_SUFFIX="-musl"
    fi
    ;;
  *)
    echo "Error: unsupported operating system '$OS' (use install.ps1 on Windows)" >&2
    exit 1
    ;;
esac

ASSET_NAME="harness-${TARGET_OS}-${NORMALIZED_ARCH}${LIBC_SUFFIX}"

if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *) TAG="v${VERSION}" ;;
  esac
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
else
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

BINARY_TMP="${TMP_DIR}/${ASSET_NAME}"
SUMS_TMP="${TMP_DIR}/SHA256SUMS.txt"

echo "Downloading ${ASSET_NAME} from ${BASE_URL}..."
curl -fsSL --retry 3 --retry-delay 2 "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_TMP"
curl -fsSL --retry 3 --retry-delay 2 "${BASE_URL}/${ASSET_NAME}" -o "$BINARY_TMP"

EXPECTED_HASH="$(awk -v target="$ASSET_NAME" '
  /^[a-fA-F0-9]{64}[[:space:]]+/ {
    name = $2
    sub(/^\*/, "", name)
    sub(/^\.\//, "", name)
    n = split(name, parts, "/")
    if (parts[n] == target) {
      print tolower($1)
      exit
    }
  }
' "$SUMS_TMP")"

if [ -z "$EXPECTED_HASH" ]; then
  echo "Error: checksum entry for '${ASSET_NAME}' not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "$BINARY_TMP" | awk '{print tolower($1)}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "$BINARY_TMP" | awk '{print tolower($1)}')"
else
  echo "Error: neither 'sha256sum' nor 'shasum' is available to verify download integrity" >&2
  exit 1
fi

if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  echo "Error: SHA-256 checksum verification failed for ${ASSET_NAME}" >&2
  echo "  expected: ${EXPECTED_HASH}" >&2
  echo "  actual:   ${ACTUAL_HASH}" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
STAGED_TARGET="${INSTALL_DIR}/.harness.install.$$"
cp "$BINARY_TMP" "$STAGED_TARGET"
chmod 0755 "$STAGED_TARGET"
mv -f "$STAGED_TARGET" "${INSTALL_DIR}/harness"

echo "Installed verified harness (${ASSET_NAME}) to ${INSTALL_DIR}/harness"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
