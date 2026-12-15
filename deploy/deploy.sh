#!/usr/bin/env bash
# Builds the Astro + Rust HRIS on this machine and installs it on the VPS.
#
#   deploy/deploy.sh            build, upload, restart, health-check
#   deploy/deploy.sh --setup    first time only: user, directories, units, nginx site, TLS
#
# Requires: ssh host alias "treelogy-vps" with sudo, cargo-zigbuild + zig (cross-compiles
# the API for Linux), Node. The server needs no compiler and no source code.
#
# The Next.js app on Vercel is not touched: both apps share the Supabase database.
set -euo pipefail

HOST="${DEPLOY_HOST:-treelogy-vps}"
DOMAIN="${DEPLOY_DOMAIN:-hris.treelogy-services.my.id}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="x86_64-unknown-linux-gnu"
REMOTE=/opt/treelogy-hris
SETUP=0
[[ "${1:-}" == "--setup" ]] && SETUP=1

say() { printf '\n== %s\n' "$*"; }
# Uploads are idempotent, so a dropped connection is simply tried again.
retry() { local n; for n in 1 2 3; do "$@" && return 0; echo "attempt $n failed, retrying"; sleep 3; done; return 1; }

say "Checks before building"
(cd "$ROOT/backend" && cargo fmt --check && cargo clippy --release -q -- -D warnings && cargo test --quiet)
(cd "$ROOT/web" && npx astro check)

say "Building the API for $TARGET"
(cd "$ROOT/backend" && cargo zigbuild --release --target "$TARGET")
BIN="$ROOT/backend/target/$TARGET/release/treelogy-hris-api"

say "Building the web app"
(cd "$ROOT/web" && rm -rf dist && node scripts/copy-vendor-assets.mjs && npx astro build)
# The pdf.js worker and the zxing wasm must be in the build (Receipt Sales reads PDFs on the device).
test -s "$ROOT/web/dist/client/pdf.worker.min.mjs" && test -s "$ROOT/web/dist/client/zxing_reader.wasm" || { echo "vendor assets missing from the build" >&2; exit 1; }
# Pre-compressed copies for nginx's gzip_static.
find "$ROOT/web/dist/client/_astro" -type f \( -name '*.js' -o -name '*.css' -o -name '*.svg' \) -exec gzip -9 -k -f {} +

if (( SETUP )); then
  say "First-time setup on $HOST"
  [[ -f "$ROOT/backend/.env" ]] || { echo "backend/.env is missing (run: node scripts/make-db-credentials.mjs)"; exit 1; }
  # Production settings: the database URL and keys from backend/.env, server-side values fixed here.
  ENVFILE="$(mktemp)"; trap 'rm -f "$ENVFILE"' EXIT
  grep -E '^(DATABASE_URL|SUPABASE_URL|SUPABASE_PUBLISHABLE_KEY)=' "$ROOT/backend/.env" > "$ENVFILE"
  cat >> "$ENVFILE" <<'ENV'
BIND_ADDR=127.0.0.1:3450
DB_MAX_CONNECTIONS=6
DB_MIN_CONNECTIONS=2
DB_SINGLE_ROUND_TRIP=true
PUBLIC_URL=https://hris.treelogy-services.my.id
# Scheduled jobs stay with the Vercel deployment until the switch-over, so nothing is sent twice.
JOBS_ENABLED=false
ENV
  scp -q "$ENVFILE" "$HOST:/tmp/hris-api.env"
  scp -q "$ROOT"/deploy/treelogy-hris-{api,web}.service "$ROOT/deploy/nginx-hris.conf" "$ROOT/deploy/nginx-hris-proxy.conf" "$HOST:/tmp/"
  ssh "$HOST" "DOMAIN='$DOMAIN' bash -s" <<'REMOTE_SETUP'
set -euo pipefail
id thris >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin thris
sudo install -d -o root -g root -m 755 /opt/treelogy-hris /opt/treelogy-hris/api /opt/treelogy-hris/web
sudo install -d -o root -g thris -m 750 /etc/treelogy-hris
sudo install -o root -g thris -m 640 /tmp/hris-api.env /etc/treelogy-hris/api.env && rm -f /tmp/hris-api.env
sudo install -m 644 /tmp/treelogy-hris-api.service /tmp/treelogy-hris-web.service /etc/systemd/system/
sudo install -m 644 /tmp/nginx-hris-proxy.conf /etc/nginx/snippets/hris-proxy.conf
if [[ ! -e /etc/nginx/sites-available/$DOMAIN ]]; then
  sudo install -m 644 /tmp/nginx-hris.conf /etc/nginx/sites-available/$DOMAIN
  sudo ln -sf /etc/nginx/sites-available/$DOMAIN /etc/nginx/sites-enabled/$DOMAIN
fi
rm -f /tmp/treelogy-hris-*.service /tmp/nginx-hris.conf /tmp/nginx-hris-proxy.conf
sudo systemctl daemon-reload
sudo systemctl enable treelogy-hris-api treelogy-hris-web >/dev/null
REMOTE_SETUP
fi

say "Uploading"
retry rsync -az --partial --delete "$ROOT/web/dist/" "$HOST:/tmp/hris-web-dist/"
retry rsync -az --partial "$ROOT/web/package.json" "$ROOT/web/package-lock.json" "$HOST:/tmp/hris-web-pkg/"
retry rsync -az --partial "$BIN" "$HOST:/tmp/treelogy-hris-api.new"

say "Installing and restarting"
ssh "$HOST" 'bash -s' <<'REMOTE_INSTALL'
set -euo pipefail
R=/opt/treelogy-hris
# Runtime dependencies of the server bundle, exactly as locked.
sudo install -m 644 /tmp/hris-web-pkg/package.json /tmp/hris-web-pkg/package-lock.json $R/web/
if ! sudo cmp -s $R/web/package-lock.json $R/web/.installed-lock 2>/dev/null; then
  (cd $R/web && sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
  sudo cp $R/web/package-lock.json $R/web/.installed-lock
fi
sudo rsync -a --delete /tmp/hris-web-dist/ $R/web/dist/
sudo install -m 755 /tmp/treelogy-hris-api.new $R/api/treelogy-hris-api.new
[[ -e $R/api/treelogy-hris-api ]] && sudo cp -p $R/api/treelogy-hris-api $R/api/treelogy-hris-api.prev
sudo mv $R/api/treelogy-hris-api.new $R/api/treelogy-hris-api
rm -rf /tmp/hris-web-dist /tmp/hris-web-pkg /tmp/treelogy-hris-api.new
sudo systemctl restart treelogy-hris-api
sudo systemctl restart treelogy-hris-web
REMOTE_INSTALL

say "nginx"
ssh "$HOST" "DOMAIN='$DOMAIN' bash -s" <<'REMOTE_NGINX'
set -euo pipefail
if sudo nginx -t 2>/tmp/hris-nginx-test.log; then
  sudo systemctl reload nginx
  echo "configuration valid, reloaded"
else
  # Never leave a broken site enabled: the next reload would take every other site down with it.
  cat /tmp/hris-nginx-test.log
  sudo rm -f "/etc/nginx/sites-enabled/$DOMAIN"
  if sudo nginx -t 2>/dev/null; then
    echo "the hris site was the cause and has been disabled; nginx was NOT reloaded"
  else
    sudo ln -sf "/etc/nginx/sites-available/$DOMAIN" "/etc/nginx/sites-enabled/$DOMAIN"
    echo "nginx was already failing its test before this site; left as it was, NOT reloaded"
  fi
  exit 1
fi
REMOTE_NGINX

if (( SETUP )); then
  say "TLS certificate"
  # Uses the Let's Encrypt account already registered on this server.
  ssh "$HOST" "sudo certbot --nginx -d '$DOMAIN' --non-interactive --redirect 2>&1 | tail -6 || true"
fi

say "Health"
ssh "$HOST" 'for i in $(seq 1 20); do curl -fsS -m 3 http://127.0.0.1:3450/readyz >/dev/null 2>&1 && break; sleep 1; done
printf "api  : %s\n" "$(curl -s -m 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:3450/readyz)"
printf "web  : %s\n" "$(curl -s -m 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:3460/login)"
systemctl is-active treelogy-hris-api treelogy-hris-web | paste -sd" " -'
printf 'site : %s\n' "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "https://$DOMAIN/login")"
echo "Rollback of the API binary: sudo mv $REMOTE/api/treelogy-hris-api.prev $REMOTE/api/treelogy-hris-api && sudo systemctl restart treelogy-hris-api"
