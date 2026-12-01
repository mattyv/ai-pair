#!/usr/bin/env bats
# .claude/skills/reload-extension/scripts/reload.sh against fake npm and code commands.

bats_require_minimum_version 1.5.0

setup() {
  ROOT="$(cd "${BATS_TEST_DIRNAME}/../.." && pwd)"
  export ROOT
  FAKE="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${FAKE}"
  export CALLS="${BATS_TEST_TMPDIR}/calls"
  # shellcheck disable=SC2016 # The fakes expand these when they run.
  printf '#!/bin/bash\necho "npm $*${AI_PAIR_NATIVE_ASSETS:+ assets=${AI_PAIR_NATIVE_ASSETS}}" >>"${CALLS}"\n' >"${FAKE}/npm"
  # shellcheck disable=SC2016
  printf '#!/bin/bash\necho "code $*" >>"${CALLS}"\n' >"${FAKE}/code"
  chmod +x "${FAKE}/npm" "${FAKE}/code"
  export PATH="${FAKE}:${PATH}"
}

@test "tests, packages, and installs the extension and companion, in order" {
  version="$(node -p "require('${ROOT}/packages/vscode/package.json').version")"
  companion="$(node -p "require('${ROOT}/packages/audio-ui/package.json').version")"
  assets="${ROOT}/packages/vscode/dist/audio-native"
  run --separate-stderr bash "${ROOT}/.claude/skills/reload-extension/scripts/reload.sh"
  [[ "${status}" -eq 0 ]] || false
  [[ "$(sed -n 1p "${CALLS}")" == 'npm test' ]] || false
  [[ "$(sed -n 2p "${CALLS}")" == 'npm run package' ]] || false
  [[ "$(sed -n 3p "${CALLS}")" == "npm run package -w packages/audio-ui assets=${assets}" ]] || false
  [[ "$(sed -n 4p "${CALLS}")" == "code --install-extension ${ROOT}/ai-pair-${version}.vsix --force" ]] || false
  [[ "$(sed -n 5p "${CALLS}")" == "code --install-extension ${ROOT}/ai-pair-local-audio-${companion}.vsix --force" ]] || false
  [[ "${output}" == *'Developer: Reload Window'* ]] || false
}

@test "stops when the tests fail" {
  printf '#!/bin/bash\nexit 1\n' >"${FAKE}/npm"
  run --separate-stderr bash "${ROOT}/.claude/skills/reload-extension/scripts/reload.sh"
  [[ "${status}" -eq 1 ]] || false
  [[ "${output}" != *'npm run package'* ]] || false
}
