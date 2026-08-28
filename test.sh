#!/usr/bin/env bash
# End-to-end test over plain HTTP (:8080). No jq needed.
# Flow exercised: OGW -> Facade -> IRL -> OKAPI -> mock ServiceNow.
set -euo pipefail
BASE=http://localhost:8080

echo "==> 1) Business call with no token -> rejected by OGW (401):"
curl -s -o /dev/null -w "    HTTP %{http_code}\n" -X POST "$BASE/createAccessRequest" \
  -H 'content-type: application/json' -d '{"user":"jdoe","system":"billing"}'

echo "==> 2) Get an OAuth token from the OGW:"
TOKEN=$(curl -s -X POST "$BASE/token" \
  -H 'content-type: application/json' \
  -d '{"client_id":"demo-client","client_secret":"demo-secret"}' \
  | sed -E 's/.*"access_token":"([^"]+)".*/\1/')
echo "    token: ${TOKEN:0:24}..."

echo "==> 3) createAccessRequest (Facade aggregates entitlement + ticket):"
curl -s -X POST "$BASE/createAccessRequest" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"user":"jdoe","system":"billing"}'
echo
echo "    Expected: {\"status\":\"created\",\"entitled\":true,\"ticket\":{...}}"

echo "==> 4) Same call for a restricted system -> Facade returns denied (403):"
curl -s -o /dev/null -w "    HTTP %{http_code}\n" -X POST "$BASE/createAccessRequest" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"user":"jdoe","system":"restricted"}'
