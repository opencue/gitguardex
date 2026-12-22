#!/usr/bin/env bash
# Adds compressed swap (zram) to this host, now and at every boot: idle programs then take about a quarter of
# their RAM instead of being pushed to disk. Existing swap is left as it is. Needs root, systemd and util-linux.
#
#   sudo bash zram-setup.sh            add half of the RAM's size, all zram together at most the size of the RAM
#   sudo bash zram-setup.sh --remove   take it away again
#   bash zram-setup.sh --print         show the systemd unit it would install; changes nothing
set -euo pipefail

unit=gx-zram.service
file=/etc/systemd/system/$unit
state=/run/gx-zram # the device that the unit made
meminfo=${GX_ZRAM_MEMINFO:-/proc/meminfo}
swaps=${GX_ZRAM_SWAPS:-/proc/swaps}

mib() { awk -v key="$1:" '$1 == key { print int($2 / 1024) }' "$meminfo"; }

size_mib() {
  local ram have add
  ram=$(mib MemTotal)
  have=$(awk '$1 ~ /^\/dev\/zram/ { sum += $3 } END { print int(sum / 1024) }' "$swaps")
  add=$((ram / 2))
  ((add <= ram - have)) || add=$((ram - have))
  ((add >= 1024)) || { echo "zram-setup: there is already as much compressed swap as RAM." >&2; return 1; }
  echo "$add"
}

# The commands are in the unit itself: root must not run a file from someone's home directory at boot.
# swapon comes last: a device already in use as swap cannot be reset.
print_unit() {
  cat <<EOF
[Unit]
Description=Compressed swap for a busy workstation (gitguardex)
After=swap.target
ConditionVirtualization=!container

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'modprobe zram; d=\$\$(zramctl --find --size $1M --algorithm zstd) && { mkswap "\$\$d" && echo "\$\$d" > $state && swapon -p 100 "\$\$d" || { : > $state; zramctl --reset "\$\$d"; exit 1; }; }'

[Install]
WantedBy=multi-user.target
EOF
}

need_root() { [ "$(id -u)" = 0 ] || { echo "zram-setup: run it with sudo." >&2; exit 1; }; }

case "${1:-}" in
  --print)
    size=$(size_mib)
    print_unit "$size"
    ;;
  --remove)
    need_root
    if [ -s "$state" ]; then
      device=$(cat "$state")
      used=$(awk -v d="$device" '$1 == d { print int($4 / 1024) }' "$swaps")
      other=$(awk -v d="$device" 'NR > 1 && $1 != d { sum += $3 - $4 } END { print int(sum / 1024) }' "$swaps")
      # What it holds has to fit somewhere else, or the kernel starts killing programs.
      if ((${used:-0} * 5 / 4 > $(mib MemAvailable) + other)); then
        echo "zram-setup: $used MiB in $device does not fit in free RAM and other swap now; close something first." >&2
        exit 1
      fi
      if [ -n "$used" ]; then swapoff "$device"; fi
      zramctl --reset "$device"
      rm -f "$state"
    fi
    systemctl disable "$unit" 2> /dev/null || true
    rm -f "$file"
    systemctl daemon-reload
    echo "zram-setup: removed."
    ;;
  '')
    need_root
    [ ! -e "$file" ] || { echo "zram-setup: already installed ($file); --remove takes it away." >&2; exit 1; }
    size=$(size_mib)
    print_unit "$size" > "$file"
    systemctl daemon-reload
    if ! systemctl enable --now "$unit"; then
      systemctl disable "$unit" 2> /dev/null || true
      rm -f "$file"
      systemctl daemon-reload
      echo "zram-setup: could not start it; nothing was left behind." >&2
      exit 1
    fi
    echo "zram-setup: added $size MiB of compressed swap."
    swapon --show
    ;;
  *)
    sed -n '5,7p' "$0" >&2
    exit 2
    ;;
esac
