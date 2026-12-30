#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

install_one_with_retry() {
  local pkg="$1"
  local attempt=1
  local max_attempts=3
  while [ "$attempt" -le "$max_attempts" ]; do
    echo "  -> pi install -l --approve ${pkg} (attempt ${attempt}/${max_attempts})"
    if pi install -l --approve "$pkg"; then
      return 0
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      echo "  !! Transient failure installing ${pkg}, retrying in 3s..."
      sleep 3
    fi
    attempt=$((attempt + 1))
  done
  echo "  !! Failed to install ${pkg} after ${max_attempts} attempts."
  return 1
}

install_for_dir() {
  local dir="$1"
  shift
  echo "==> Installing minimal Pi plugins in ${dir}"
  cd "$dir"
  for pkg in "$@"; do
    install_one_with_retry "$pkg"
  done
}

# Leader: long-running orchestration resilience + provider-native web search
install_for_dir "$ROOT_DIR" \
  "npm:pi-resilient-retry" \
  "npm:pi-web-search"

# PM: long-running PRD/AC resilience + provider-native web search
install_for_dir "$ROOT_DIR/PM" \
  "npm:pi-resilient-retry" \
  "npm:pi-web-search"

# Dev: LSP symbol navigation & diagnostics + delivery resilience
install_for_dir "$ROOT_DIR/Dev" \
  "npm:pi-lsp" \
  "npm:pi-resilient-retry"

# QA: isolated read-only code review + acceptance resilience
install_for_dir "$ROOT_DIR/QA" \
  "npm:@bacnh85/pi-review" \
  "npm:pi-resilient-retry"

echo "[AutoDev] Minimal essential Pi plugins installed successfully."
