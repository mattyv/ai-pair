#!/bin/bash
# Reports native and composed coverage separately before selecting sources.
set -e
ROOT="$1"
COVERAGE_DIR="$2"
COMPOSED_DIR="$3"
EXTENSION_PATH="$4"
if [[ "${EXTENSION_PATH}" == "${PWD}" ]]; then
  COMPOSED_DIR="$(mktemp -d "${PWD}/dist-test/hosted-composed.XXXXXX")"
  trap 'rm -rf "${COMPOSED_DIR}"' EXIT
  mkdir -p "${COVERAGE_DIR}/composed-v8" "${COVERAGE_DIR}/composed"
  npx esbuild test/hosted_composed_coverage.ts --bundle --platform=node \
    --format=esm --target=node22 --sourcemap \
    --outfile="${COMPOSED_DIR}/hosted-composed.mjs" --log-level=warning
  NODE_V8_COVERAGE="${COVERAGE_DIR}/composed-v8" \
    node "${COMPOSED_DIR}/hosted-composed.mjs"
fi
cd "${ROOT}"
npx c8 report --temp-directory "${COVERAGE_DIR}/v8" \
  --reports-dir "${COVERAGE_DIR}" \
  --reporter text-summary --reporter lcov --reporter json-summary \
  --include 'packages/vscode/dist/**' --include 'packages/audio-ui/dist/**' \
  --all=false
if [[ -d "${COVERAGE_DIR}/composed-v8" ]]; then
  npx c8 report --temp-directory "${COVERAGE_DIR}/composed-v8" \
    --reports-dir "${COVERAGE_DIR}/composed" --reporter json-summary \
    --include 'packages/vscode/dist-test/hosted-composed.*/**' --all=false
  node scripts/select_integration_coverage.ts \
    "${COVERAGE_DIR}/coverage-summary.json" \
    "${COVERAGE_DIR}/composed/coverage-summary.json" \
    "${ROOT}/packages/vscode/dist/extension.js.map" \
    "${COMPOSED_DIR}/hosted-composed.mjs.map" \
    "${COVERAGE_DIR}/coverage-summary.json"
fi
node scripts/coverage_report.ts --integration --check
