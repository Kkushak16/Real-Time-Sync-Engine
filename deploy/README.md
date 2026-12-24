# Public demo on Fly.io

One Fly app runs the relay, the demo page and the token issuer on one origin (`deploy/fly.Dockerfile`, `fly.toml`).

## How the public demo stays safe

- **The root key never leaves the server.** It is a Fly secret (`RTSE_ROOT_PRIV`), read from the environment only.
- **One workspace per visitor.** A first visit creates a random workspace id and document key in the browser. Both live in the URL fragment (`#ws=...&key=...`), which browsers never send to a server. `POST /demo/token` returns a 12-hour token for that one workspace (`docs: ["<ws>/*"]`), at most 20 tokens per IP per minute.
- **The relay stays blind.** Notes are end-to-end encrypted, as in the rest of the project. Anyone with the link can read and edit that workspace; nobody without it can.
- **Limits.** The relay's per-connection limits (frame size, 50 updates/s, 500 subscriptions) apply. Fly caps open connections at 250 per machine (`hard_limit`).
- **Headers.** Static files get a strict Content-Security-Policy (no `unsafe-eval`), `nosniff` and `no-referrer`. They are served precompressed: brotli, with gzip as a fallback.

## Deploy

Needs `flyctl` and a Fly account. Run from the repository root.

```bash
fly apps create <name>                       # then set app = "<name>" in fly.toml
fly volumes create rtse_data --region sin --size 1 -a <name>
# Generate the root key and store it as a secret without printing it:
docker build -f deploy/fly.Dockerfile -t rtse-fly .
docker run --rm --entrypoint relay rtse-fly keygen | awk '/root-priv/ {print "RTSE_ROOT_PRIV=" $2}' | fly secrets import -a <name>
fly deploy
```

Check it: `curl https://<name>.fly.dev/healthz` prints `ok`. Then open the site and use **Copy invite link** to open the same workspace in a second browser.

## Operate

- **Logs:** `fly logs -a <name>`.
- **Audit the log:** `fly ssh console -a <name> -C "relay audit -db /data/relay.db"`.
- **Rotate the root key:** run the `secrets import` line again, then `fly deploy`. Open pages lose their tokens and must reload.
- **Wipe demo data:** destroy the volume and create a new one. The app tells visitors that demo data may be deleted at any time.

## Costs and limits

- About one shared-cpu-1x machine with 256 MB, plus a 1 GB volume. `auto_stop_machines = "stop"` stops the machine when nobody is connected, so an idle demo costs little more than the volume. Check Fly's current pricing.
- **Single machine.** The rate-limit counters live in memory, and SQLite is on one volume. Scaling out needs a shared store, and a relay that can share a log, which is out of scope.
- **No automatic deletion.** Old workspaces stay until you wipe the volume. Watch its usage in the Fly dashboard.
