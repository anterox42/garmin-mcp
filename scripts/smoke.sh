#!/usr/bin/env bash
# Checks a deployed garmin-mcp from the outside, the way Claude will see it.
#   scripts/smoke.sh https://garmin-mcp.<you>.workers.dev
# Sends no credentials and reads no data.
set -euo pipefail

base="${1:?usage: scripts/smoke.sh https://<your-worker-host>}"
base="${base%/}"
base="${base%/mcp}"
fail=0
ok()   { printf '  ok    %s\n' "$1"; }
bad()  { printf '  FAIL  %s\n' "$1"; fail=1; }
get()  { curl -sS -m 10 "$@"; }

echo "Checking $base"

headers="$(get -o /dev/null -D - -X POST "$base/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
grep -qi '^HTTP/[0-9.]* 401' <<<"$headers" && ok "unauthenticated /mcp answers 401" || bad "unauthenticated /mcp must answer 401"
grep -qi "^www-authenticate: Bearer.*resource_metadata=\"$base/.well-known/oauth-protected-resource/mcp\"" <<<"$headers" \
  && ok "401 points at the protected resource metadata" || bad "401 has no resource_metadata pointer"

prm="$(get "$base/.well-known/oauth-protected-resource/mcp")"
grep -q "\"resource\":\"$base/mcp\"" <<<"$prm" && ok "resource is exactly $base/mcp" || bad "protected resource metadata: resource mismatch"
grep -q "\"authorization_servers\":\[\"$base\"\]" <<<"$prm" && ok "authorization server is $base" || bad "protected resource metadata: authorization_servers mismatch"

as="$(get "$base/.well-known/oauth-authorization-server")"
grep -q '"code_challenge_methods_supported":\["S256"\]' <<<"$as" && ok "PKCE S256 advertised" || bad "S256 not advertised"
grep -q '"client_id_metadata_document_supported":true' <<<"$as" && ok "CIMD advertised" || bad "CIMD not advertised (check the global_fetch_strictly_public flag)"
grep -q '"token_endpoint_auth_methods_supported":\[[^]]*"none"' <<<"$as" && ok "public clients (none) supported" || bad "'none' auth method missing"
if grep -q '"registration_endpoint"' <<<"$as"; then echo "  note  dynamic registration is ON (ALLOW_DCR=true)"; else ok "dynamic registration is off"; fi

code="$(get -o /dev/null -w '%{http_code}' -X POST "$base/oauth/token" -H 'Content-Type: application/x-www-form-urlencoded' -d 'grant_type=refresh_token&refresh_token=x&client_id=x')"
[[ "$code" == 400 || "$code" == 401 ]] && ok "/oauth/token accepts form posts (answered $code)" || bad "/oauth/token answered $code"

page="$(get -w '\n%{http_code}' "$base/authorize?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fclaude-code-client-metadata&redirect_uri=http%3A%2F%2Flocalhost%3A3118%2Fcallback&state=smoke&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&resource=$base/mcp")"
case "$(tail -n1 <<<"$page")" in
  200) grep -q 'name="passphrase"' <<<"$page" && ok "authorize page renders for Claude Code's client" || bad "authorize page has no passphrase form" ;;
  503) bad "authorize page says the server is not configured: set OWNER_PASSPHRASE (16+ characters)" ;;
  *)   bad "authorize page answered $(tail -n1 <<<"$page")" ;;
esac

code="$(get -o /dev/null -w '%{http_code}' "$base/authorize?response_type=code&client_id=https%3A%2F%2Fevil.example%2Fc.json&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&code_challenge=x&code_challenge_method=S256")"
[[ "$code" == 403 ]] && ok "unknown clients are refused" || bad "unknown client answered $code, expected 403"

[[ $fail == 0 ]] && echo "All checks passed. Add $base/mcp as a custom connector in Claude." || { echo "Some checks failed."; exit 1; }
