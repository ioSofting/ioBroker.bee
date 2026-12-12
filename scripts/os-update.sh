#!/bin/bash
# Installs the updates of the operating system from the copy of an update folder (offline update from a USB stick) for
# a job of the fleet management (ioBroker.bee). The agent starts it as root in a unit of its own (sudo systemd-run).
# ioBroker keeps running. apt-get sees only the flat source of the stick for this asset (<copy>/os/<asset>/Packages,
# the files in <copy>/os/pool/), with lists and archives of its own in the data directory: the sources of the system
# and their lists stay as they are.
#
# Usage: os-update.sh <data directory of the agent> <copy of the update folder> <source in it, e.g. os/ast_1>
#
# 1. apt-get update from the source of the stick alone
# 2. apt-get -s full-upgrade: nothing changes if apt fails or would remove a package
# 3. apt-get --download-only full-upgrade: nothing changes if a package is missing on the stick
# 4. apt-get full-upgrade; if that fails, dpkg --configure -a once (apt has no way back)
#
# The agent follows os-status.json (state running, ok or failed; with ok "reboot": a kernel came or the system asks
# for a restart, and "count": the packages). The output goes to os-update.log in the data directory.

set -u

DIR=$1
OFFLINE=$2
SOURCE=$3

STATUS="$DIR/os-status.json"
LOG="$DIR/os-update.log"
WORK="$DIR/os-apt"
# another file only for the tests
REBOOT_REQUIRED=${BEE_REBOOT_REQUIRED:-/run/reboot-required}
# packages after which the system restarts to use them (OS_KERNEL_PACKAGE in protocol.ts)
KERNEL='^(linux-image-|raspberrypi-kernel|raspberrypi-bootloader|raspi-firmware|linux-firmware-raspi)'

exec >>"$LOG" 2>&1 </dev/null
# no dialog, no pager with the changes of a package, needrestart only lists, ucf keeps changed files as dpkg does
export DEBIAN_FRONTEND=noninteractive APT_LISTCHANGES_FRONTEND=none NEEDRESTART_MODE=l UCF_FORCE_CONFFOLD=1

say() {
    echo "[$(date '+%F %T')] $*"
}

# status <state> <detail> [<reboot> <count>]: for the agent
status() {
    local detail more=""
    detail=$(printf '%s' "$2" | tr -d '"\\' | tr '\n\r\t' '   ' | cut -c1-500)
    if [ $# -ge 4 ]; then
        more=",\"reboot\":$3,\"count\":$4"
    fi
    printf '{"state":"%s","detail":"%s","ts":%s000,"pid":%s%s}\n' \
        "$1" "$detail" "$(date +%s)" "$$" "$more" >"$STATUS.tmp"
    chown --reference="$DIR" "$STATUS.tmp" "$LOG" 2>/dev/null
    mv -f "$STATUS.tmp" "$STATUS"
    say "$1: $2"
}

# packages <n> [<participle>]: "1 Paket", "37 Pakete"; "1 Paket wird geprüft", "37 Pakete werden geprüft"
packages() {
    if [ "$1" -eq 1 ]; then
        echo "1 Paket${2:+ wird $2}"
    else
        echo "$1 Pakete${2:+ werden $2}"
    fi
}

if ! [[ $SOURCE =~ ^os/[A-Za-z0-9_-]+$ ]] || [ ! -f "$OFFLINE/$SOURCE/Packages" ]; then
    status failed "Die Quelle $SOURCE fehlt in der Kopie vom Stick, nichts geändert"
    exit 1
fi

trap 'rm -rf "$WORK"' EXIT
rm -rf "$WORK"
if ! mkdir -p "$WORK/lists/partial" "$WORK/archives/partial" "$WORK/parts"; then
    status failed "Arbeitsverzeichnis $WORK nicht angelegt, nichts geändert"
    exit 1
fi
# a flat source: Filename in Packages is relative to <copy>/os, e.g. pool/<sha256>.deb
printf 'deb [trusted=yes] file:%s %s/\n' "$OFFLINE/os" "${SOURCE#os/}" >"$WORK/sources.list"

APT_OPTS=(
    -o "Dir::Etc::SourceList=$WORK/sources.list"
    -o "Dir::Etc::SourceParts=$WORK/parts"
    -o "Dir::State::Lists=$WORK/lists"
    -o "Dir::Cache::Archives=$WORK/archives"
    -o Dir::Cache::pkgcache=
    -o Dir::Cache::srcpkgcache=
    -o Acquire::Languages=none
    -o Acquire::Check-Valid-Until=false
    -o Acquire::Check-Date=false
    -o APT::Install-Recommends=false
    -o APT::Install-Suggests=false
    -o DPkg::Lock::Timeout=300
    -o Dpkg::Options::=--force-confdef
    -o Dpkg::Options::=--force-confold
)

# run_apt <arguments>: apt-get with the source of the stick alone; the output goes to the log and to $WORK/out
run_apt() {
    say "apt-get $*"
    apt-get "${APT_OPTS[@]}" "$@" 2>&1 | tee "$WORK/out"
    return "${PIPESTATUS[0]}"
}

# errors: what apt and dpkg said went wrong in the last call
errors() {
    local lines
    lines=$(grep -E '^(E:|dpkg:|W: (Failed to fetch|Some index files failed))' "$WORK/out" | head -n 5 | tr '\n' ' ')
    echo "${lines:-ohne Meldung von apt}" | sed -E 's/ +$//'
}

say "Betriebssystem aus $OFFLINE/$SOURCE"
status running "Paketliste des Sticks wird gelesen"
# apt-get update ends with 0 also when an index was not read: then nothing would seem to be new
if ! run_apt -q update || grep -Eq '^(W|E): (Failed to fetch|Some index files failed)' "$WORK/out"; then
    status failed "Paketliste des Sticks nicht lesbar: $(errors); nichts geändert"
    exit 1
fi

status running "Simulation von apt-get full-upgrade"
if ! run_apt -q -s full-upgrade; then
    status failed "apt-get full-upgrade ist nicht möglich: $(errors); nichts geändert"
    exit 1
fi
REMOVE=$(awk '/^Remv /{print $2}' "$WORK/out" | tr '\n' ' ' | sed -E 's/ +$//')
if [ -n "$REMOVE" ]; then
    status failed "apt würde Pakete entfernen: $REMOVE; nichts geändert"
    exit 1
fi
NAMES=$(awk '/^Inst /{print $2}' "$WORK/out")
COUNT=$(printf '%s\n' "$NAMES" | grep -c .)
if [ "$COUNT" -eq 0 ]; then
    status ok "Betriebssystem hat den Stand des Sticks schon" false 0
    exit 0
fi
say "Neu: $(printf '%s\n' "$NAMES" | tr '\n' ' ')"

status running "$(packages "$COUNT" geprüft)"
if ! run_apt -q -y --download-only full-upgrade; then
    status failed "Pakete fehlen auf dem Stick oder sind beschädigt: $(errors); nichts geändert"
    exit 1
fi

status running "$(packages "$COUNT" eingespielt)"
if ! run_apt -q -y full-upgrade; then
    FAILED=$(errors)
    say "dpkg --configure -a"
    dpkg --force-confdef --force-confold --configure -a
    status failed "apt-get full-upgrade fehlgeschlagen: $FAILED; teilweise eingespielt, siehe os-update.log"
    exit 1
fi

REBOOT=false
if [ -e "$REBOOT_REQUIRED" ] || printf '%s\n' "$NAMES" | grep -Eq "$KERNEL"; then
    REBOOT=true
fi
status ok "$(packages "$COUNT") aktualisiert" "$REBOOT" "$COUNT"
exit 0
