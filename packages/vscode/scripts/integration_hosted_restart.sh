#!/bin/bash
# Checks hosted persistence in two normal, isolated extension hosts.
set -euo pipefail
root="$1" run="$2" short_tmp="$3" code="$4" extension="$5"
shift 5
profile="${run}/hosted-restart"
trap 'rm -rf "${profile}"' EXIT
mkdir -p "${profile}/workspace" "${profile}/extensions" "${profile}/bin"
cat >"${profile}/bin/codex" <<'FAKE'
#!/bin/sh
thread='{"thread":{"id":"restart-thread"},"approvalPolicy":"never",'\
'"approvalsReviewer":"user","sandbox":{"type":"readOnly"}}'
delta='{"method":"item/agentMessage/delta","params":{'\
'"threadId":"restart-thread","turnId":"restart-turn",'\
'"itemId":"restart-item","delta":"Restart fixture reply"}}'
completed='{"method":"turn/completed","params":{'\
'"threadId":"restart-thread","turn":{"id":"restart-turn",'\
'"status":"completed"}}}'
reply() { printf '{"id":%s,"result":%s}\n' "$id" "$1"; }
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) reply '{"userAgent":"ai-pair/0.174.0"}' ;;
    *'"method":"account/read"'*)
      reply '{"account":{},"requiresOpenaiAuth":true}' ;;
    *'"method":"config/read"'*) reply '{"config":{}}' ;;
    *'"method":"thread/start"'*)
      printf '%s\n' thread/start >> "$AI_PAIR_HOSTED_FIXTURE_LOG"
      reply "$thread" ;;
    *'"method":"thread/resume"'*'"threadId":"restart-thread"'*)
      printf '%s\n' thread/resume >> "$AI_PAIR_HOSTED_FIXTURE_LOG"
      reply "$thread" ;;
    *'"method":"mcpServerStatus/list"'*) reply '{"data":[]}' ;;
    *'"method":"turn/start"'*)
      reply '{"turn":{"id":"restart-turn"}}'
      printf '%s\n' "$delta" "$completed" ;;
  esac
done
FAKE
chmod 755 "${profile}/bin/codex"
mkdir -p "${profile}/probe"
cp "${root}/packages/vscode/test/companion_restart_probe/"* "${profile}/probe/"
sed 's/AI_PAIR_COMPANION_RESTART/AI_PAIR_HOSTED_RESTART_STAGE/g' \
  "${profile}/probe/extension.js" >"${profile}/probe/extension.new"
mv "${profile}/probe/extension.new" "${profile}/probe/extension.js"
(cd "${root}/packages/vscode" \
  && npx esbuild test/integration_hosted_restart.ts \
    --bundle --platform=node --format=cjs --target=node22 --external:vscode \
    --outfile="${profile}/probe/case.cjs" --log-level=warning)
ln -s "${extension}" "${profile}/extensions/mattyv.ai-pair"
ln -s "${profile}/probe" "${profile}/extensions/proof.companion-restart-probe"
platform="$(uname -s)"
password_args=()
if [[ "${platform}" == Linux ]]; then password_args=(--password-store=basic); fi
for stage in prepare verify; do
  result="${profile}/${stage}.json"
  TMPDIR="${short_tmp}" AI_PAIR_HOME="${profile}/home" \
    AI_PAIR_HOSTED_RESTART_STAGE="${stage}" \
    AI_PAIR_HOSTED_FIXTURE_LOG="${profile}/requests" \
    AI_PAIR_HOSTED_FIXTURE_BIN="${profile}/bin" \
    AI_PAIR_RESTART_RESULT="${result}" \
    CODEX_HOME="${profile}/codex" XDG_CONFIG_HOME="${profile}/xdg" \
    PULSE_SERVER='unix:/nonexistent' \
    PIPEWIRE_REMOTE='ai-pair-integration-no-audio' \
    PATH="${profile}/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    "${code}" "$@" ${password_args[@]+"${password_args[@]}"} \
    --wait --user-data-dir="${profile}/user" \
    --shared-data-dir="${profile}/shared" \
    --extensions-dir="${profile}/extensions" --disable-workspace-trust \
    --skip-welcome --skip-release-notes "${profile}/workspace" &
  pid=$!
  (
    sleep "${AI_PAIR_RESTART_TIMEOUT:-120}" &
    timer=$!
    trap 'kill "${timer}" 2>/dev/null || true; exit 0' TERM
    wait "${timer}"
    kill "${pid}" 2>/dev/null || true
  ) &
  watchdog=$! status=0
  wait "${pid}" || status=$?
  kill "${watchdog}" 2>/dev/null || true
  wait "${watchdog}" 2>/dev/null || true
  if ((status != 0)) || [[ ! -f "${result}" ]] \
    || ! grep -Eq "\"stage\":\"${stage}\",\"ok\":true" "${result}"; then
    printf 'Hosted restart %s failed (%s)\n' "${stage}" "${status}" >&2
    if [[ -f "${result}" ]]; then
      cat "${result}" >&2
      printf '\n' >&2
    fi
    exit 1
  fi
  storage="${profile}/user/User/workspaceStorage" database=''
  if [[ -d "${storage}" ]]; then
    database="$(find "${storage}" -name state.vscdb -print -quit)"
  fi
  if [[ "${stage}" == prepare ]] && [[ -z "${database}" ]]; then
    printf 'Hosted workspace database missing\n' >&2
    exit 1
  fi
done
