#!/usr/bin/env bash
# Generate a tiny PKI for the lab: one CA, one server cert, one client cert.
# Idempotent: if certs already exist it does nothing.
set -euo pipefail
cd "$(dirname "$0")"

if [[ -f client.crt && -f server.crt && -f ca.crt ]]; then
  echo "certs already present, skipping generation."
  exit 0
fi

echo "==> Generating CA..."
openssl genrsa -out ca.key 2048 2>/dev/null
openssl req -x509 -new -nodes -key ca.key -sha256 -days 3650 \
  -subj "/CN=service-lab-ca" -out ca.crt 2>/dev/null

echo "==> Generating server cert (CN=localhost)..."
openssl genrsa -out server.key 2048 2>/dev/null
openssl req -new -key server.key -subj "/CN=localhost" -out server.csr 2>/dev/null
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 825 -sha256 -out server.crt \
  -extfile <(printf "subjectAltName=DNS:localhost,IP:127.0.0.1") 2>/dev/null

echo "==> Generating client cert (CN=demo-client)..."
openssl genrsa -out client.key 2048 2>/dev/null
openssl req -new -key client.key -subj "/CN=demo-client" -out client.csr 2>/dev/null
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 825 -sha256 -out client.crt 2>/dev/null

rm -f server.csr client.csr ca.srl
echo "Done: ca.crt, server.crt/server.key, client.crt/client.key"
