#!/usr/bin/env bash
# Bring the whole lab up: cluster -> build image -> import -> deploy.
set -euo pipefail
# Docker Desktop's credential helper lives here but isn't always on PATH.
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
CLUSTER=r2r
IMAGE=service-lab:1.0
DIR="$(cd "$(dirname "$0")" && pwd)"

echo "==> 1/6 Creating k3d cluster (8080->http, 8443->https)..."
if ! k3d cluster list 2>/dev/null | awk '{print $1}' | grep -qx "$CLUSTER"; then
  k3d cluster create "$CLUSTER" \
    --port "8080:80@loadbalancer" \
    --port "8443:443@loadbalancer" \
    --wait
else
  echo "    cluster '$CLUSTER' already exists, reusing."
fi

echo "==> 2/6 Building Docker image ($IMAGE)..."
docker build -t "$IMAGE" "$DIR/app"

echo "==> 3/6 Importing image into the cluster..."
k3d image import "$IMAGE" -c "$CLUSTER"

echo "==> 4/6 Applying base manifests + generating certs..."
kubectl apply -f "$DIR/k8s/manifests.yaml"
bash "$DIR/certs/gen-certs.sh"

echo "    waiting for Traefik TLSOption CRD to register..."
for _ in $(seq 1 40); do
  kubectl get crd tlsoptions.traefik.io >/dev/null 2>&1 && break || sleep 2
done

echo "==> 5/6 Creating TLS secrets + applying mTLS ingress..."
kubectl -n r2r-lab create secret tls r2r-server-tls \
  --cert="$DIR/certs/server.crt" --key="$DIR/certs/server.key" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n r2r-lab create secret generic r2r-ca \
  --from-file=tls.ca="$DIR/certs/ca.crt" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f "$DIR/k8s/mtls.yaml"

echo "==> 6/6 Waiting for pods to be ready..."
for d in backend okapi irl facade ogw; do
  kubectl -n r2r-lab rollout status "deploy/$d" --timeout=90s
done

echo
echo "Lab is UP."
echo "  Plain HTTP (no cert):     http://localhost:8080   -> ./test.sh"
echo "  mTLS (client cert req'd): https://localhost:8443  -> ./test-mtls.sh"
