# Service Lab — enterprise API layering on local Kubernetes

A tiny, fully-local lab that reproduces the **application/integration layering**
of an enterprise API stack — not just infrastructure boxes, but the real layers
a request passes through:

```
curl / Postman  (Channel)
      |
      v
  Ingress (Traefik)   :8080 plain HTTP  |  :8443 mTLS (client cert REQUIRED)
      |
      v
  OGW      security: routing, JWT, rate-limit, request-id        (edge)
      |
      v
  Facade   business contract: validate + orchestrate + AGGREGATE
      |
      v
  IRL      integration/mediation: TRANSFORM (JSON <-> XML), retry
      |
      v
  OKAPI    enterprise integration adapter
      |
      v
  Backend  mock ServiceNow (in-memory system of record)
```

Everything runs on a **real local Kubernetes cluster** (k3d) — the "Kudos-style"
hosting platform. No cloud, no AWS, nothing is pushed anywhere.

Two front doors, same layered chain:
- **`http://localhost:8080`** — no certificate, JWT only (simple to poke at).
- **`https://localhost:8443`** — **mutual TLS**: the caller must present a client
  certificate signed by the lab CA, *and then* still needs a JWT.

## What's in the box

| File | Purpose |
|------|---------|
| `app/server.js` | One Node app; `ROLE` = `ogw` / `facade` / `irl` / `okapi` / `backend` |
| `app/Dockerfile` | Builds one ~60 MB image used by all five layers |
| `k8s/manifests.yaml` | Namespace + 5 Deployments + 5 Services + HTTP Ingress |
| `k8s/mtls.yaml` | Traefik `TLSOption` (RequireAndVerifyClientCert) + HTTPS Ingress |
| `certs/gen-certs.sh` | Generates the lab CA, server cert, and client cert (openssl) |
| `up.sh` | Cluster → build → import → deploy → certs → secrets → mTLS |
| `test.sh` | End-to-end test over plain HTTP (:8080) |
| `test-mtls.sh` | End-to-end test over mTLS (:8443) |
| `down.sh` | Delete the cluster and free all RAM |

## The layers (what each one actually does)

| Layer | Responsibility | In this lab |
|-------|----------------|-------------|
| **OGW** | Gateway / security entry point | `/token` (OAuth), verifies JWT, rate-limits (100/60s), stamps `X-Request-Id`, routes to Facade |
| **Facade** | Clean consumer-facing business API | `POST /createAccessRequest` — validates, then **aggregates** entitlement-check + ticket-create into one response |
| **IRL** | Integration / mediation | **Transforms** the clean JSON into the backend's XML contract, with retry |
| **OKAPI** | Enterprise integration adapter | Applies the entitlement rule; parses the XML and adapts it to the backend's JSON API |
| **Backend** | System of record | Mock ServiceNow — in-memory ticket store |

## Prerequisites (already installed on this machine)

- Docker Desktop (must be **running** before you start)
- `k3d` and `kubectl` (installed via Homebrew)

## Run it

```bash
cd "service-lab"
./up.sh          # ~1–2 min the first time (pulls k3s + node images)
./test.sh        # prove the plain-HTTP chain works (:8080)
./test-mtls.sh   # prove certificate auth works (:8443)
```

`up.sh` is idempotent — re-run after editing code to rebuild and redeploy. It
also generates the certs and creates the TLS secrets automatically.

## What to expect

`./test.sh` prints four steps:

1. **`POST /createAccessRequest` with no token → `HTTP 401`** — OGW rejects it.
2. **`POST /token`** with `demo-client` / `demo-secret` → a short-lived JWT.
3. **`POST /createAccessRequest`** `{"user":"jdoe","system":"billing"}` →
   Facade aggregates entitlement + ticket and returns:

```json
{"status":"created","user":"jdoe","system":"billing","entitled":true,
 "ticket":{"id":"INC-BILLING-JDOE","state":"new","created_at":"..."}}
```

4. **Same call with `"system":"restricted"` → `HTTP 403`** — the entitlement
   check (OKAPI) says no, so the Facade returns `denied`.

`./test-mtls.sh` does the same over `https://localhost:8443`, but first proves a
missing client cert is rejected during the TLS handshake.

### Try it by hand (or in Postman / Insomnia)

```bash
# 1. get a token from the OGW
curl -s -X POST http://localhost:8080/token \
  -H 'content-type: application/json' \
  -d '{"client_id":"demo-client","client_secret":"demo-secret"}'

# 2. call the Facade's business API
curl -s -X POST http://localhost:8080/createAccessRequest \
  -H "authorization: Bearer <PASTE_TOKEN>" \
  -H 'content-type: application/json' \
  -d '{"user":"jdoe","system":"billing"}'
```

Same call over **mTLS** — add `--cacert` / `--cert` / `--key`:

```bash
curl -s --cacert certs/ca.crt --cert certs/client.crt --key certs/client.key \
  -X POST https://localhost:8443/createAccessRequest \
  -H "authorization: Bearer <PASTE_TOKEN>" \
  -H 'content-type: application/json' \
  -d '{"user":"asmith","system":"crm"}'
```

> In **Insomnia/Postman**: turn off "Validate certificates" (or add `certs/ca.crt`
> as a CA), then add a **client certificate** for host `localhost:8443` using
> `certs/client.crt` + `certs/client.key`.

## Watch the layers work

```bash
kubectl -n r2r-lab get pods              # the 5 layer pods
kubectl -n r2r-lab logs deploy/ogw       # routing, status, latency, request-id
kubectl -n r2r-lab logs deploy/facade    # orchestration / aggregation / denials
kubectl -n r2r-lab logs deploy/irl       # the JSON -> XML transform payload
kubectl -n r2r-lab logs deploy/okapi     # entitlement rule + XML parse
kubectl -n r2r-lab logs deploy/backend   # tickets stored
```

## How the concepts map (ServiceNow background)

| This lab | Enterprise concept | ServiceNow analogy |
|----------|--------------------|--------------------|
| `ogw` | API gateway / security entry point | API gateway in front of the instance |
| `facade` | Consumer-friendly business API | Scripted REST API exposing a clean contract |
| `irl` | Integration / mediation layer | IntegrationHub spokes / middleware transforms |
| `okapi` | Enterprise integration adapter | Enterprise integration services |
| k3d cluster | Runtime hosting platform (Kudos-style) | Where the APIs are hosted |
| Pods / Services / Ingress / Secrets | Kubernetes objects | — |
| mTLS at ingress | Certificate authentication | Mutual-TLS between systems |

## Footprint

~900 MB RAM inside the Docker VM (most of that is the k3s control plane; the
five app pods are ~30 MB each). It fits on an 8 GB machine, but **run
`./down.sh` when you're done** so nothing keeps holding memory.

## Stop / clean up

```bash
./down.sh        # deletes the whole cluster; frees all RAM
```

Nothing persists after that — the ticket store is in-memory only.

## License

Proprietary — **All Rights Reserved**. See [LICENSE](LICENSE). No copying,
distribution, or use without prior written permission of the copyright holder.

## A note on the certs

The CA, server, and client certs in `certs/` are generated locally by `openssl`.
They're self-signed and for **local use only** — never reuse them anywhere real.
`RequireAndVerifyClientCert` means Traefik checks the client cert is signed by our
CA; an unsigned or absent cert fails the handshake.

## What's real vs. mock

- **Real:** the HTTP layers and their logic, Kubernetes, TLS/mTLS handshake, JWT,
  the JSON→XML mediation, the network hops between layers.
- **Mock:** the backend "ServiceNow" is an in-memory store (data is lost on
  restart), the OAuth is self-issued (no external IdP), and the entitlement rule
  is a simple stand-in. It's real API plumbing over a mock system of record.
