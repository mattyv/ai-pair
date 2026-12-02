#!/bin/bash
# Downloads TLC from the repository's mirror, then upstream, accepting only the
# expected hash.
set -u

readonly OUTPUT="$1"
readonly SHA256="$2"
# Upstream replaces the v1.8.0 prerelease's jar on each republish, so CI pins a
# copy of the build it passed with (#157).
readonly MIRROR='https://github.com/mattyv/ai-pair/releases/download/tools-tlc/'
readonly UPSTREAM='https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/'
readonly -a CURL_ARGS=(--fail --silent --show-error --location --retry 3
  --retry-all-errors --connect-timeout 20 --max-time 300 --retry-max-time 600
  -H 'Accept: application/octet-stream' -H 'X-GitHub-Api-Version: 2022-11-28'
  -o "${OUTPUT}")

if curl "${CURL_ARGS[@]}" "${MIRROR}tla2tools.jar" \
  && echo "${SHA256}  ${OUTPUT}" | sha256sum -c -; then
  exit 0
fi
rm -f "${OUTPUT}"
if curl "${CURL_ARGS[@]}" "${UPSTREAM}tla2tools.jar" \
  && echo "${SHA256}  ${OUTPUT}" | sha256sum -c -; then
  exit 0
fi
rm -f "${OUTPUT}"
echo 'Could not download TLC with the expected checksum' >&2
exit 1
