#!/usr/bin/env bash
set -euo pipefail

# Install the injest client as a systemd service.
# Usage: INSTALL_DIR=/opt/inhjest-client ./install_inhjest_client.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/opt/inhjest-client}"
SERVICE_NAME="inhjest-client.service"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"

if [[ "$EUID" -ne 0 ]]; then
  SUDO="sudo"
else
  SUDO=""
fi

echo "Installing injest client to ${INSTALL_DIR}"
mkdir -p "${INSTALL_DIR}"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete --exclude ".git" --exclude "node_modules" "${ROOT_DIR}/" "${INSTALL_DIR}/"
else
  cp -R "${ROOT_DIR}/." "${INSTALL_DIR}/"
fi

cd "${INSTALL_DIR}"
if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required but not found. Install Node.js/npm and rerun." >&2
  exit 1
fi

npm install --production

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  cat > "${INSTALL_DIR}/.env" <<'EOF'
INJEST_SERVER_URL=http://localhost:4000
INJEST_MASTER_TOKEN=changeme-master-token
INJEST_CLIENT_NAME=
INJEST_PING_INTERVAL_MS=60000
# INJEST_API_KEY_PATH can be set to persist api key elsewhere (optional)
EOF
  echo "Created default .env at ${INSTALL_DIR}/.env"
fi

tmp_service="$(mktemp)"
sed "s|/opt/inhjest-client|${INSTALL_DIR}|g" "${SCRIPT_DIR}/inhjest-client.service" > "${tmp_service}"
${SUDO} cp "${tmp_service}" "${SERVICE_PATH}"
rm -f "${tmp_service}"

${SUDO} systemctl daemon-reload
${SUDO} systemctl enable --now "${SERVICE_NAME}"

echo "Injest client installed and started. Service: ${SERVICE_NAME}"

