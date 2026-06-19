# HyperFrames Render Service - KAP Black

Microserviço HTTP que renderiza compositions HyperFrames (HTML+GSAP) em MP4 e faz upload pro MinIO.

## Endpoints

- `GET /health` - healthcheck
- `POST /render` - renderiza HTML, retorna MP4 binario
- `POST /render-to-minio` - renderiza + upload, retorna URL

## Stack

- Node.js 22 + Express
- HyperFrames 0.6.114
- Chromium headless 131
- FFmpeg 5.1.9 + FFprobe
- MinIO S3-compatible storage
- Easypanel deploy at hyperframes.kapblackimob.com.br
