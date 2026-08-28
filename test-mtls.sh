#!/usr/bin/env bash
# End-to-end test over mTLS (:8443). Requires the client cert at the edge (OGW),
# then a JWT, then the full OGW -> Facade -> IRL -> OKAPI -> ServiceNow chain.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
BASE=https://localhost:8443
CA="$DIR/certs/ca.crt"; CRT="$DIR/certs/client.crt"; KEY="$DIR/certs/client.key"

echo "==> 1) HTTPS WITHOUT a client cert -> handshake REJECTED:"
if curl -sS --cacert "$CA" -X POST "$BASE/token" \
     -H 'content-type: application/json' \
     -d '{"client_id":"demo-client","client_secret":"demo-secret"}' >/dev/null 2>&1; then
  echo "    UNEXPECTED: request succeeded without a cert"
else
  echo "    OK: rejected at TLS layer (no client certificate)."
fi

echo "==> 2) HTTPS WITH the client cert -> get a token:"
TOKEN=$(curl -s --cacert "$CA" --cert "$CRT" --key "$KEY" \
  -X POST "$BASE/token" -H 'content-type: application/json' \
  -d '{"client_id":"demo-client","client_secret":"demo-secret"}' \
  | sed -E 's/.*"access_token":"([^"]+)".*/\1/')
echo "    token: ${TOKEN:0:24}..."

echo "==> 3) HTTPS + cert + token -> full layered flow:"
curl -s --cacert "$CA" --cert "$CRT" --key "$KEY" \
  -X POST "$BASE/createAccessRequest" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"user":"asmith","system":"crm"}'
echo
echo "    Expected: {\"status\":\"created\",\"entitled\":true,\"ticket\":{...}}"
