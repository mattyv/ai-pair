#!/bin/bash
#
# Rebuild the AI Pair extension and its Local Audio companion from this working
# copy and reinstall both in VS Code.
set -eu

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
readonly ROOT
VERSION="$(node -p "require('${ROOT}/packages/vscode/package.json').version")"
readonly VERSION
readonly VSIX="${ROOT}/ai-pair-${VERSION}.vsix"
readonly COMPANION_MANIFEST="${ROOT}/packages/audio-ui/package.json"
COMPANION_VERSION="$(node -p "require('${COMPANION_MANIFEST}').version")"
readonly COMPANION_VERSION
readonly COMPANION_VSIX="${ROOT}/ai-pair-local-audio-${COMPANION_VERSION}.vsix"
# The main build stages this machine's native audio helper here. Without it,
# the companion cannot list or choose output devices.
readonly NATIVE_ASSETS="${ROOT}/packages/vscode/dist/audio-native"

cd "${ROOT}"
echo "==> npm test"
npm test

echo "==> rm old .vsix files"
rm -f "${ROOT}"/ai-pair-*.vsix

echo "==> npm run package"
npm run package

echo "==> npm run package -w packages/audio-ui"
AI_PAIR_NATIVE_ASSETS="${NATIVE_ASSETS}" npm run package -w packages/audio-ui

echo "==> code --install-extension ${VSIX} ${COMPANION_VSIX} --force"
code --install-extension "${VSIX}" --force
code --install-extension "${COMPANION_VSIX}" --force

cat <<EOF

Installed ${VSIX} and ${COMPANION_VSIX}.
Two steps are left, and they cannot be scripted:
  1. In VS Code, run "Developer: Reload Window" from the command palette.
  2. Restart the agent (Claude Code), so it picks up the new pair-mcp relay.
EOF
