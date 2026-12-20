#!/usr/bin/env bash
set -euo pipefail

REPO="KhanhNguyen9872/zeroquota"
API_URL="https://api.github.com/repos/${REPO}/releases/latest"
TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

echo "[ZeroQuota] Fetching latest release from ${REPO}..."
RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: ZeroQuota-Installer" "$API_URL")"
TAG="$(printf '%s' "$RELEASE_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"
OS="$(uname -s)"
ARCH="$(uname -m)"

echo "[ZeroQuota] Latest version: ${TAG} (platform: ${OS}/${ARCH})"

pick_url() {
  local pattern="$1"
  printf '%s' "$RELEASE_JSON" | python3 -c '
import json, re, sys
pat = re.compile(sys.argv[1], re.I)
data = json.load(sys.stdin)
for a in data.get("assets", []):
    if pat.search(a.get("name", "")):
        print(a["name"] + "\t" + a["browser_download_url"])
        break
' "$pattern"
}

if [[ "$OS" == "Darwin" ]]; then
  if [[ "$ARCH" == "arm64" || "$ARCH" == "aarch64" ]]; then
    MATCH="$(pick_url '(aarch64|arm64).*\.dmg$')"
  else
    MATCH="$(pick_url '(x86_64|x64).*\.dmg$')"
  fi
  if [[ -z "$MATCH" ]]; then
    MATCH="$(pick_url '\.dmg$')"
  fi
  [[ -n "$MATCH" ]] || { echo "[ZeroQuota] No macOS (${ARCH}) .dmg found in ${TAG}." >&2; exit 1; }
  NAME="${MATCH%%$'\t'*}"
  URL="${MATCH#*$'\t'}"
  DMG_PATH="${TMP_DIR}/${NAME}"

  echo "[ZeroQuota] Downloading ${NAME}..."
  curl -fL --progress-bar "$URL" -o "$DMG_PATH"

  echo "[ZeroQuota] Mounting DMG and installing to /Applications..."
  MOUNT_POINT="$(hdiutil attach -nobrowse -readonly "$DMG_PATH" | awk '/\/Volumes\// {print substr($0, index($0, "/Volumes/"))}' | tail -n 1)"
  [[ -n "$MOUNT_POINT" ]] || { echo "[ZeroQuota] Failed to mount DMG." >&2; exit 1; }
  if [[ -d "/Applications/ZeroQuota.app" ]]; then
    rm -rf "/Applications/ZeroQuota.app"
  fi
  cp -R "${MOUNT_POINT}/ZeroQuota.app" "/Applications/ZeroQuota.app"
  hdiutil detach "$MOUNT_POINT" -quiet || true
  echo "[ZeroQuota] Installed /Applications/ZeroQuota.app (${TAG})."
  exit 0
fi

if [[ "$OS" == "Linux" ]]; then
  if [[ "$ARCH" == "aarch64" || "$ARCH" == "arm64" ]]; then
    ARCH_RE='(aarch64|arm64)'
  else
    ARCH_RE='(amd64|x86_64|x64)'
  fi

  PKG_CHOICE="${ZEROQUOTA_PKG:-auto}"
  if [[ "$PKG_CHOICE" == "deb" ]] || { [[ "$PKG_CHOICE" == "auto" ]] && command -v apt-get >/dev/null 2>&1; }; then
    MATCH="$(pick_url "${ARCH_RE}.*\.deb$")"
    if [[ -n "$MATCH" ]]; then
      NAME="${MATCH%%$'\t'*}"
      URL="${MATCH#*$'\t'}"
      echo "[ZeroQuota] Downloading ${NAME}..."
      curl -fL --progress-bar "$URL" -o "${TMP_DIR}/${NAME}"
      echo "[ZeroQuota] Installing .deb package (sudo may prompt)..."
      sudo apt-get install -y "${TMP_DIR}/${NAME}" || sudo dpkg -i "${TMP_DIR}/${NAME}"
      echo "[ZeroQuota] Installed ZeroQuota (${TAG})."
      exit 0
    fi
  fi

  if [[ "$PKG_CHOICE" == "rpm" ]] || { [[ "$PKG_CHOICE" == "auto" ]] && command -v dnf >/dev/null 2>&1; }; then
    MATCH="$(pick_url "${ARCH_RE}.*\.rpm$")"
    if [[ -n "$MATCH" ]]; then
      NAME="${MATCH%%$'\t'*}"
      URL="${MATCH#*$'\t'}"
      echo "[ZeroQuota] Downloading ${NAME}..."
      curl -fL --progress-bar "$URL" -o "${TMP_DIR}/${NAME}"
      echo "[ZeroQuota] Installing .rpm package (sudo may prompt)..."
      sudo dnf install -y "${TMP_DIR}/${NAME}" || sudo rpm -Uvh "${TMP_DIR}/${NAME}"
      echo "[ZeroQuota] Installed ZeroQuota (${TAG})."
      exit 0
    fi
  fi

  MATCH="$(pick_url "${ARCH_RE}.*\.AppImage$")"
  [[ -n "$MATCH" ]] || { echo "[ZeroQuota] No compatible Linux (${ARCH}) asset found in ${TAG}." >&2; exit 1; }
  NAME="${MATCH%%$'\t'*}"
  URL="${MATCH#*$'\t'}"
  INSTALL_DIR="${HOME}/.local/bin"
  APP_PATH="${INSTALL_DIR}/zeroquota"
  mkdir -p "$INSTALL_DIR" "${HOME}/.local/share/applications"

  echo "[ZeroQuota] Downloading ${NAME}..."
  curl -fL --progress-bar "$URL" -o "$APP_PATH"
  chmod +x "$APP_PATH"

  cat > "${HOME}/.local/share/applications/zeroquota.desktop" <<EOF
[Desktop Entry]
Name=ZeroQuota
Comment=Modern desktop client for Google Photos
Exec=${APP_PATH}
Terminal=false
Type=Application
Categories=Graphics;Photography;
EOF

  echo "[ZeroQuota] Installed AppImage to ${APP_PATH} (${TAG})."
  exit 0
fi

echo "[ZeroQuota] Unsupported OS: ${OS}" >&2
exit 1
