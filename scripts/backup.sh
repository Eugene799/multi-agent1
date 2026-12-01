#!/usr/bin/env bash
set -euo pipefail

mkdir -p backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)

if [ -n "${DATABASE_URL:-}" ]; then
  out="backups/forgepilot-$stamp.sql.gz"
  pg_dump "$DATABASE_URL" --no-owner --no-privileges | gzip > "$out"
  echo "wrote $out"
else
  db_path="${FORGEPILOT_DB_PATH:-data/forgepilot.db}"
  out="backups/forgepilot-$stamp.db"
  sqlite3 "$db_path" ".backup '$out'"
  echo "wrote $out"
fi

find backups -type f -print0 | xargs -0 ls -lh 2>/dev/null | tail -3
