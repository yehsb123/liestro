#!/bin/sh
# Copies the database to /backups once a day and keeps the last seven copies. The `backup` service of
# docker-compose.yml runs it; how to restore is in docs/DOCKER.md.
#
# The tables of the Liestro server (server_*) are left out on purpose. These copies are not encrypted
# and know nothing of deletions. That server has a backup command of its own, which does both.
set -u
umask 077
KEEP=7

while :; do
  # by the age of the last copy and not by the start, so that restarts do not push out older copies
  if [ -z "$(find /backups -name 'db-*.dump' -mmin -1440)" ]; then
    file="/backups/db-$(date -u +%Y%m%dT%H%M%SZ).dump"
    if pg_dump --format=custom --exclude-table='server_*' --file="$file.part" && mv "$file.part" "$file"; then
      echo "saved $file"
      # the names sort by time
      ls -1r /backups/db-*.dump | tail -n +$((KEEP + 1)) | while read -r old; do rm -f "$old"; done
    else
      rm -f "$file.part"
      echo "the backup failed, trying again in an hour" >&2
    fi
  fi
  sleep 3600
done
