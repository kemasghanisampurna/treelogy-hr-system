#!/usr/bin/env bash
# Rahasia VPS: isi di laptop, pasang ke server. Nilai tidak pernah dicetak.
#
#   deploy/env.sh init    buat vps-api.env dan vps-web.env di root project dari templat (deploy/env/*.example)
#   deploy/env.sh keys    isi kunci yang dibuat sendiri (VAPID, FILE_LINK_SECRET) bila masih kosong
#   deploy/env.sh push    kirim yang terisi ke /etc/treelogy-hris/{api,web}.env, lalu restart
#   deploy/env.sh check   tampilkan variabel mana yang sudah / belum ada di server (nama saja)
#
# Kedua berkas itu ada di .gitignore. Baris kosong tidak dikirim, jadi nilai yang sudah
# ada di server tidak tertimpa kosong. Pengaturan dasar (DATABASE_URL, JOBS_ENABLED, ...)
# tidak disentuh: hanya nama di daftar di bawah yang diterima.
set -euo pipefail

HOST="${DEPLOY_HOST:-treelogy-vps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATES="$ROOT/deploy/env"

API_KEYS="SUPABASE_SERVICE_ROLE_KEY NEXT_PUBLIC_VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT
SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS SMTP_FROM STORE_NAME ADMIN_API_KEY
CLIENT_ID_QONTAK CLIENT_SECRET_QONTAK OMNICHANNEL_TRACKING_SECRET FILE_LINK_SECRET"
WEB_KEYS="NEXT_PUBLIC_VAPID_PUBLIC_KEY GOOGLE_MAP_API_KEY"
OPTIONAL=""

keys_for() { [[ "$1" == api ]] && echo $API_KEYS || echo $WEB_KEYS; }

# Baris NAMA=nilai yang terisi dan diizinkan, dari berkas lokal ke stdout.
filled() {
  local kind="$1" file="$2" allowed line name
  allowed=" $(keys_for "$kind") "
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    name="${line%%=*}"
    if [[ "$line" != *=* || ! "$name" =~ ^[A-Z0-9_]+$ ]]; then
      echo "  ! baris tidak valid di $(basename "$file") dilewati" >&2; continue
    fi
    if [[ "$allowed" != *" $name "* ]]; then
      echo "  ! $name tidak dikenal untuk $kind.env, dilewati" >&2; continue
    fi
    [[ -z "${line#*=}" ]] && continue
    printf '%s\n' "$line"
  done < "$file"
}

# Berkas lokal yang diisi untuk satu jenis (api / web).
local_file() { echo "$ROOT/vps-$1.env"; }

init() {
  local kind file
  for kind in api web; do
    file="$(local_file "$kind")"
    if [[ -e "$file" ]]; then
      echo "$file sudah ada, tidak ditimpa"
    else
      install -m 600 "$TEMPLATES/$kind.env.example" "$file"
      echo "dibuat: $file"
    fi
  done
  echo "Isi nilainya, lalu jalankan: deploy/env.sh push"
}

# Kunci yang dibuat sendiri, bukan dari layanan luar: pasangan VAPID (push) dan
# FILE_LINK_SECRET. Hanya baris yang masih kosong yang diisi; nilai tidak dicetak.
keys() {
  local api web; api="$(local_file api)"; web="$(local_file web)"
  [[ -f "$api" && -f "$web" ]] || { echo "jalankan dulu: deploy/env.sh init"; exit 1; }
  API="$api" WEB="$web" node - <<'JS'
const fs = require("fs"), crypto = require("crypto");
const { API, WEB } = process.env;
const read = (f) => fs.readFileSync(f, "utf8");
const value = (s, k) => (s.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1];
function fill(file, vals) {
  let s = read(file); const out = [];
  for (const [k, v] of Object.entries(vals)) {
    const cur = value(s, k);
    if (cur === undefined) { out.push(`${k}: baris tidak ada`); continue; }
    if (cur !== "") { out.push(`${k}: sudah terisi`); continue; }
    s = s.replace(new RegExp(`^${k}=$`, "m"), `${k}=${v}`); out.push(`${k}: diisi`);
  }
  fs.writeFileSync(file, s, { mode: 0o600 });
  console.log(`${file.split("/").pop()}: ${out.join(" | ")}`);
}
const a = read(API), w = read(WEB);
if (value(a, "NEXT_PUBLIC_VAPID_PUBLIC_KEY") === "" && value(a, "VAPID_PRIVATE_KEY") === "" && value(w, "NEXT_PUBLIC_VAPID_PUBLIC_KEY") === "") {
  const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
  const pub = ecdh.getPublicKey().toString("base64url");
  fill(API, { NEXT_PUBLIC_VAPID_PUBLIC_KEY: pub, VAPID_PRIVATE_KEY: ecdh.getPrivateKey().toString("base64url") });
  fill(WEB, { NEXT_PUBLIC_VAPID_PUBLIC_KEY: pub });
} else {
  console.log("VAPID: sudah (sebagian) terisi, dibiarkan; kunci publik di kedua berkas harus sama");
}
fill(API, { VAPID_SUBJECT: "mailto:hr@treelogy.com", FILE_LINK_SECRET: crypto.randomBytes(32).toString("hex") });
JS
}

push() {
  local sent=0 kind tmp
  for kind in api web; do
    local file; file="$(local_file "$kind")"
    [[ -f "$file" ]] || { echo "$file belum ada (jalankan: deploy/env.sh init)"; continue; }
    chmod 600 "$file"
    tmp="$(mktemp)"; chmod 600 "$tmp"
    filled "$kind" "$file" > "$tmp"
    if [[ ! -s "$tmp" ]]; then
      echo "$kind.env: belum ada nilai yang diisi"; rm -f "$tmp"; continue
    fi
    echo "$kind.env: mengirim $(cut -d= -f1 "$tmp" | paste -sd' ' -)"
    scp -q "$tmp" "$HOST:/tmp/hris-$kind.env.part"
    rm -f "$tmp"
    ssh "$HOST" "sudo bash -s $kind" <<'REMOTE'
set -euo pipefail
kind="$1"; part="/tmp/hris-$kind.env.part"; target="/etc/treelogy-hris/$kind.env"
trap 'rm -f "$part"' EXIT
touch "$target"
python3 - "$target" "$part" <<'PY'
import os, sys
target, part = sys.argv[1], sys.argv[2]
new = {}
for line in open(part, encoding="utf-8"):
    line = line.rstrip("\n")
    if "=" in line:
        k, v = line.split("=", 1)
        new[k] = v
out, seen = [], set()
for line in open(target, encoding="utf-8").read().splitlines():
    k = line.split("=", 1)[0] if "=" in line and not line.lstrip().startswith("#") else None
    if k in new:
        out.append(f"{k}={new[k]}"); seen.add(k)
    else:
        out.append(line)
out += [f"{k}={v}" for k, v in new.items() if k not in seen]
tmp = target + ".new"
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640), "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
os.replace(tmp, target)
PY
chown root:thris "$target"; chmod 640 "$target"
REMOTE
    sent=1
  done
  if (( sent )); then
    ssh "$HOST" 'sudo systemctl restart treelogy-hris-api treelogy-hris-web && sleep 2 && systemctl is-active treelogy-hris-api treelogy-hris-web | paste -sd" " -'
    check
  fi
}

check() {
  local kind name have
  for kind in api web; do
    have=" $(ssh "$HOST" "sudo grep -oE '^[A-Z0-9_]+=.+' /etc/treelogy-hris/$kind.env 2>/dev/null | cut -d= -f1" | tr '\n' ' ') "
    echo "== /etc/treelogy-hris/$kind.env"
    for name in $(keys_for "$kind"); do
      if [[ "$have" == *" $name "* ]]; then echo "  ✓ $name"
      elif [[ " $OPTIONAL " == *" $name "* ]]; then echo "  - $name (opsional, kosong)"
      else echo "  ✗ $name"
      fi
    done
  done
}

case "${1:-}" in
  init) init ;;
  keys) keys ;;
  push) push ;;
  check) check ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac
