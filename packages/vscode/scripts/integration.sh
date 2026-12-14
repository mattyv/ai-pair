#!/bin/bash
# Runs an isolated VS Code integration suite. EXTENSION_PATH selects a VSIX.
# --coverage maps V8 data to sources and checks coverage thresholds (#161).
set -e
readonly MAC_CODE='/Applications/Visual Studio Code.app/Contents/MacOS/Code'
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
readonly ROOT
# COVERAGE_ROOT: where the reports go; the repository's coverage/ by default.
readonly COVERAGE_DIR="${COVERAGE_ROOT:-${ROOT}/coverage}/integration"
cd "$(dirname "$0")/.."
coverage=0
if [[ "${1:-}" == '--coverage' ]]; then
  coverage=1
  rm -rf "${COVERAGE_DIR}"
  mkdir -p "${COVERAGE_DIR}/v8"
  # Node, and the extension host, write their V8 coverage here on exit.
  export NODE_V8_COVERAGE="${COVERAGE_DIR}/v8"
fi
readonly coverage
readonly CODE="${VSCODE_BIN:-${MAC_CODE}}"
TMP="$(mktemp -d)"
readonly TMP
# Keep the temporary path short enough for Code's sockets.
TMP_FILES="$(mktemp -d /tmp/ai-pair.XXXXXX)"
readonly TMP_FILES
# The packaged run temporarily puts its test bundle under the extension root,
# so VS Code attributes the fixture to the same extension API facade.
TEST_DIR="${TMP}/unused"
COMPOSED_DIR="${TMP}/unused-composed"
# Temporary data is removed after success or failure (#176).
trap 'rm -rf "${TMP}" "${TMP_FILES}" "${TEST_DIR}" "${COMPOSED_DIR}"' EXIT
mkdir -p "${TMP}/workspace" "${TMP}/agents/codex"
# Keep discovery files and the launcher out of the real ~/.ai-pair.
export AI_PAIR_HOME="${TMP}/home"
# Keep a Facepalm test double's socket off the real per-user path (#83); short,
# for its length limit.
export AI_PAIR_FACEPALM_HOME="${TMP_FILES}/facepalm"
if [[ -z "${EXTENSION_PATH}" ]]; then
  npm run build --silent
  EXTENSION_PATH="${PWD}"
fi
TEST_BUNDLE="${PWD}/dist-test/integration.js"
if [[ "${EXTENSION_PATH}" != "${PWD}" ]]; then
  # specs/IntegrationFixture.tla, Build: use this extension's API facade.
  TEST_DIR="$(mktemp -d "${EXTENSION_PATH}/.ai-pair-test.XXXXXX")"
  TEST_BUNDLE="${TEST_DIR}/integration.js"
fi
npx esbuild test/integration.ts --bundle --platform=node --format=cjs \
  --target=node22 --external:vscode --outfile="${TEST_BUNDLE}" \
  --log-level=warning
# VSCODE_ARGS supplies additional flags, split on spaces.
read -r -a CODE_ARGS <<<"${VSCODE_ARGS:-}"
PLATFORM="$(uname -s)"
readonly PLATFORM
if [[ "${PLATFORM}" == Linux ]]; then
  CODE_ARGS+=(--password-store=basic)
fi
readonly CODE_ARGS
unset ELECTRON_RUN_AS_NODE # Code must run as Electron (#152).
# Set Up Agent writes agents' configurations: Claude Code's, Codex's, and
# OpenCode's go to the run's folder, by the variables they honor, and only the
# system's programs are on the PATH, so no agent's CLI is found. HOME stays:
# on macOS, Code finds its keychain by it (#176).
TMPDIR="${TMP_FILES}" CLAUDE_CONFIG_DIR="${TMP}/agents/claude" \
  CODEX_HOME="${TMP}/agents/codex" XDG_CONFIG_HOME="${TMP}/agents/xdg" \
  PULSE_SERVER='unix:/nonexistent' \
  PIPEWIRE_REMOTE='ai-pair-integration-no-audio' \
  PATH='/usr/bin:/bin:/usr/sbin:/sbin' \
  "${CODE}" "${CODE_ARGS[@]}" \
  --user-data-dir="${TMP}/user" \
  --shared-data-dir="${TMP}/shared" \
  --extensions-dir="${TMP}/extensions" \
  --disable-workspace-trust --skip-welcome --skip-release-notes \
  --extensionDevelopmentPath="${EXTENSION_PATH}" \
  --extensionTestsPath="${TEST_BUNDLE}" \
  "${TMP}/workspace"
# The companion's normal-window restart uses the same coverage output.
bash scripts/integration_companion.sh "${ROOT}" "${TMP}" "${TMP_FILES}" \
  "${CODE}" "${EXTENSION_PATH}" "${CODE_ARGS[@]}"
bash scripts/integration_speech_faults.sh "${ROOT}" "${TMP}" "${TMP_FILES}" \
  "${CODE}" "${EXTENSION_PATH}" "${CODE_ARGS[@]}"
bash scripts/integration_hosted_restart.sh "${ROOT}" "${TMP}" "${TMP_FILES}" \
  "${CODE}" "${EXTENSION_PATH}" "${CODE_ARGS[@]}"
if ((coverage)); then
  bash scripts/integration_coverage.sh "${ROOT}" "${COVERAGE_DIR}" \
    "${COMPOSED_DIR}" "${EXTENSION_PATH}"
fi
