# Public demo on Fly.io: one image with the relay, the demo page and the token issuer on one origin.
# Build context: the repository root. See deploy/README.md.
FROM node:24-alpine AS web
RUN apk add --no-cache brotli
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/mcp/package.json packages/mcp/
COPY examples/notes/package.json examples/notes/
RUN npm ci
COPY packages/sdk packages/sdk
COPY examples/notes examples/notes
RUN cd examples/notes && npx vite build \
 && find dist -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' -o -name '*.wasm' -o -name '*.svg' \) \
      -exec gzip -9 -k {} \; -exec brotli -q 11 -k {} \;

FROM golang:1.27-alpine AS relay
WORKDIR /src
COPY relay/go.mod relay/go.sum ./
RUN go mod download
COPY relay .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /relay ./cmd/relay

FROM alpine:3.21
RUN apk add --no-cache su-exec && adduser -D -u 10001 relay
COPY --from=relay /relay /usr/local/bin/relay
COPY --from=web /app/examples/notes/dist /web
EXPOSE 8080
# Fly mounts the volume owned by root: hand it to the relay user, then drop root.
# RTSE_ROOT_PRIV comes from `fly secrets`; the issuer reads it from the environment only.
CMD ["sh", "-c", "chown relay /data && exec su-exec relay relay serve -addr :8080 -db /data/relay.db -web /web -demo-issuer"]
