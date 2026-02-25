#!/usr/bin/env bash
set -euo pipefail

# Install the injest server as a systemd service.
# Usage: INSTALL_DIR=/opt/inhjest ./install_inhjest_server.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/opt/inhjest}"
SERVICE_NAME="inhjest-server.service"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"

if [[ "$EUID" -ne 0 ]]; then
  SUDO="sudo"
else
  SUDO=""
fi

echo "Installing injest server to ${INSTALL_DIR}"
mkdir -p "${INSTALL_DIR}"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete --exclude ".git" --exclude "node_modules" "${SCRIPT_DIR}/" "${INSTALL_DIR}/"
else
  cp -R "${SCRIPT_DIR}/." "${INSTALL_DIR}/"
fi

cd "${INSTALL_DIR}"
if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required but not found. Install Node.js/npm and rerun." >&2
  exit 1
fi

npm install --production

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  cat > "${INSTALL_DIR}/.env" <<'EOF'
# Required
MASTER_TOKEN=changeme-master-token

# Optional
PORT=4000
DB_PATH=injest.db
GLOBAL_WINDOW_MS=900000
GLOBAL_MAX=500
EOF
  echo "Created default .env at ${INSTALL_DIR}/.env"
fi

tmp_service="$(mktemp)"
sed "s|/opt/inhjest|${INSTALL_DIR}|g" "${SCRIPT_DIR}/inhjest-server.service" > "${tmp_service}"
${SUDO} cp "${tmp_service}" "${SERVICE_PATH}"
rm -f "${tmp_service}"

${SUDO} systemctl daemon-reload
${SUDO} systemctl enable --now "${SERVICE_NAME}"

echo "Injest server installed and started. Service: ${SERVICE_NAME}"

