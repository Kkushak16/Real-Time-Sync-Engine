# The relay: one static binary (pure-Go SQLite, no cgo) on a small base with a shell for scripts.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /relay ./cmd/relay

FROM alpine:3.21
RUN adduser -D -u 10001 relay && mkdir /data /keys && chown relay /data /keys
COPY --from=build /relay /usr/local/bin/relay
USER relay
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["relay"]
CMD ["serve", "-addr", ":8787", "-db", "/data/relay.db"]
