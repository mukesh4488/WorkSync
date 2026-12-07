# M1 final verification: image scans, digests and hygiene (2026-12-07)

Scanner: Trivy 0.77.0 (container `aquasec/trivy:latest`), vulnerability database `UpdatedAt` 2026-12-06T07:04Z (the sandbox clock had not reached the next update, `NextUpdate` 2026-12-07T07:04Z, so the same snapshot as the earlier scans was used). Scanned: the five images built by `docker compose -f docker-compose.prod.yml build --no-cache` from the current Dockerfile (tag `m1c`).

## Results (OS packages / library packages)

| Image   | Critical | High | Medium | Low | Library findings | High + critical with a fix |
| ------- | -------- | ---- | ------ | --- | ---------------- | -------------------------- |
| api     | 0        | 0    | 30     | 14  | 0                | 0                          |
| worker  | 0        | 0    | 30     | 14  | 0                | 0                          |
| collab  | 0        | 0    | 30     | 14  | 0                | 0                          |
| migrate | 0        | 0    | 30     | 14  | 0                | 0                          |
| web     | 0        | 0    | 57     | 6   | 0                | 0                          |

`scan-gate-output.txt` is the output of `infrastructure/docker/verify/scan-images.sh` (exit 0); `hygiene-check-output.txt` is the output of `check-runtime-image.sh` (exit 0). Each image has the complete Trivy JSON (`<image>.trivy.json.gz`, gzip) and a CSV with CVE, severity, package, installed version, fixed version, Trivy status and runtime classification.

## Image identities

| Image                | Image ID                                                                | Size (bytes) | Base (pinned)                                               |
| -------------------- | ----------------------------------------------------------------------- | ------------ | ----------------------------------------------------------- |
| worksync/api:m1c     | sha256:b5685e9b07d1f1e370842a43c62a7e738ceff07d31e2fb525fb3f93df8c3f757 | 440135871    | gcr.io/distroless/nodejs22-debian13 (layer prefix verified) |
| worksync/worker:m1c  | sha256:7d0f2a78e5bc120f0b75163d869e43f99cd22cbc4a4d22eb90f44800089bb3f7 | 440136512    | gcr.io/distroless/nodejs22-debian13 (layer prefix verified) |
| worksync/collab:m1c  | sha256:3d6f3ea282b8fa3b5df1017cf078c6799c50e885a9788eb0cca06ca1ffbf453f | 437324203    | gcr.io/distroless/nodejs22-debian13 (layer prefix verified) |
| worksync/migrate:m1c | sha256:511e71f4b416d5d1ffed7803fbc176d6794afb52e6b61228312bda6c8c74eb6d | 678892533    | gcr.io/distroless/nodejs22-debian13 (layer prefix verified) |
| worksync/web:m1c     | sha256:2bb0df7a935fb58fcfc8a5483d9da33291ecad8ef8deb614a737bc66a080452a | 131493817    | ubuntu:24.04 (layer prefix verified)                        |

## Digest pins in the Dockerfile and Compose file

- BuildKit frontend (line 1): `docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e`
- NODE_SLIM: `node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb`
- NODE_FULL: `node:22-bookworm@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844`
- NODE_DISTROLESS: `gcr.io/distroless/nodejs22-debian13@sha256:1a4f58226876001beb4167cae60dd69cc8b0517d75f5459ca2072269f54fd3b2`
- UBUNTU: `ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391`
- Compose data service: `postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d`
- Compose data service: `redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`
- Compose data service: `chainguard/minio@sha256:7cba7a29c46ea160cf4680fec4071732fb46837c2ef403bd322cd8ed8a7c2589`
- Not pinned (verification only, not part of production): the throw-away TLS front `nginx:1.27-bookworm` in `infrastructure/docker/verify/docker-compose.tls-front.yml`.
