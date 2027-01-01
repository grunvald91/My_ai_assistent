#!/usr/bin/env bash
set -euo pipefail
# Safe inventory only; never echo contents, environment or exec command.
printf 'DSH_LOADED='; systemctl show dsh-superagent.service -p LoadState --value
printf 'DSH_ACTIVE='; systemctl show dsh-superagent.service -p ActiveState --value
printf 'DSH_ENABLED='; systemctl show dsh-superagent.service -p UnitFileState --value
printf 'DSH_RUN_USER='; systemctl show dsh-superagent.service -p User --value
printf 'DSH_UNIT_PATH='; systemctl show dsh-superagent.service -p FragmentPath --value
for p in /srv/dsh-agent /srv/dsh-agent/state /srv/dsh-agent/work /srv/dsh-agent/repos /srv/dsh-agent/config /etc/systemd/system/dsh-superagent.service /etc/systemd/system/dsh-superagent.service.d /var/lib/dsh-agent /opt/dsh-superagent; do
  if test -e "$p"; then
    size=$(du -sb -- "$p" | cut -f1)
    if test -d "$p"; then count=$(find "$p" -xdev -type f -printf '.' | wc -c); links=$(find "$p" -xdev -type l -printf '.' | wc -c); else count=1; links=0; fi
    printf 'DSH_SCOPE %s bytes=%s files=%s symlinks=%s\n' "$p" "$size" "$count" "$links"
  else printf 'DSH_SCOPE %s absent\n' "$p"; fi
done
printf 'DSH_SERVICE_UNITS='; systemctl list-unit-files 'dsh-*' --no-legend --no-pager | wc -l
printf 'DSH_TIMERS='; { systemctl list-unit-files 'dsh-*.timer' --no-legend --no-pager || true; } | wc -l
echo 'DSH_READONLY_INVENTORY_COMPLETE'
