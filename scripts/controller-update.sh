#!/bin/bash
# Updates js-controller from the copy of an update folder (offline update from a USB stick) for a job of the fleet
# management (ioBroker.bee). The agent starts it as root in a unit of its own (sudo systemd-run), so stopping ioBroker
# does not end it. It does what the upgrade of js-controller from admin does (upgradeManager of js-controller): stop
# ioBroker, "npm install iobroker.js-controller@<version>" in the ioBroker directory as its owner, start ioBroker. npm
# gets the packages from the registry of the agent on 127.0.0.1 (offlineRegistry.js), which runs as that owner as well.
#
# Usage: controller-update.sh <data directory of the agent> <version> <systemd service of ioBroker> <seconds>
#        <ioBroker directory> <copy of the update folder> <offlineRegistry.js>
#
# 1. stops ioBroker and installs the version
# 2. starts ioBroker and waits up to <seconds> for the verdict of the agent (controller-verdict.json), which it
#    writes once the instances that ran before run again and js-controller has the version
# 3. without a positive verdict: stops ioBroker, installs the old version again (also from the copy) and starts ioBroker
#
# The agent follows controller-status.json (state running, waiting, ok, restored or failed).
# The output goes to controller-update.log in the data directory.

set -u

DIR=$1
TARGET=$2
SERVICE=$3
WAIT=$4
IOB=$5
OFFLINE=$6
REGISTRY_JS=$7

STATUS="$DIR/controller-status.json"
VERDICT="$DIR/controller-verdict.json"
LOG="$DIR/controller-update.log"
CACHE="$DIR/offline/npm-cache-controller"
ADDRESS="$DIR/offline/registry-address"

exec >>"$LOG" 2>&1

say() {
    echo "[$(date '+%F %T')] $*"
}

# installed: the version of js-controller in the ioBroker directory
installed() {
    node -p "require(process.argv[1]).version" "$IOB/node_modules/iobroker.js-controller/package.json" 2>/dev/null
}

# status <state> <detail>: for the agent
status() {
    local detail
    detail=$(printf '%s' "$2" | tr -d '"\\' | tr '\n\r\t' '   ' | cut -c1-500)
    printf '{"state":"%s","detail":"%s","ts":%s000,"pid":%s,"version":"%s"}\n' \
        "$1" "$detail" "$(date +%s)" "$$" "$(installed)" >"$STATUS.tmp"
    chown --reference="$DIR" "$STATUS.tmp" "$LOG" 2>/dev/null
    mv -f "$STATUS.tmp" "$STATUS"
    say "$1: $2"
}

OWNER=$(stat -c %U "$IOB" 2>/dev/null)
OWNER_HOME=$(getent passwd "$OWNER" 2>/dev/null | cut -d: -f6)
OWNER_HOME=${OWNER_HOME:-$IOB}

# as_owner <command...>: as the owner of the ioBroker directory (npm never runs as root here)
as_owner() {
    if [ "$OWNER" = root ]; then
        env HOME="$OWNER_HOME" "$@"
    else
        runuser -u "$OWNER" -- env HOME="$OWNER_HOME" "$@"
    fi
}

OLD=$(installed)
if [ -z "$OWNER" ] || [ -z "$OLD" ] || [ ! -d "$OFFLINE/npm" ]; then
    status failed "js-controller oder die Kopie vom Stick nicht gefunden, nichts geändert"
    exit 1
fi

# the registry of the stick, as the owner; it ends when its address file goes (and with the unit in any case)
rm -f "$ADDRESS"
as_owner node "$REGISTRY_JS" "$OFFLINE" "$ADDRESS" &
REGISTRY=$!
trap 'rm -f "$ADDRESS"; kill "$REGISTRY" 2>/dev/null; rm -rf "$CACHE"' EXIT
for _ in $(seq 1 100); do
    if [ -s "$ADDRESS" ]; then
        break
    fi
    sleep 0.1
done
URL=$(head -n 1 "$ADDRESS" 2>/dev/null)
if [ -z "$URL" ]; then
    status failed "Registry für die Pakete vom Stick startet nicht, nichts geändert"
    exit 1
fi
NPM_ENV=("npm_config_registry=$URL/" npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
    "npm_config_cache=$CACHE")
if [ -f /usr/include/node/node.h ]; then
    # node-gyp builds native modules with the headers of the system instead of loading them
    NPM_ENV+=(npm_config_nodedir=/usr)
fi

# npm_install <version>: js-controller of this version, as its own upgrade does it
npm_install() {
    say "npm install iobroker.js-controller@$1 über $URL"
    (cd "$IOB" && as_owner "${NPM_ENV[@]}" npm install --save-exact --loglevel error "iobroker.js-controller@$1") ||
        return 1
    if [ "$(installed)" != "$1" ]; then
        say "Nach der Installation ist js-controller $(installed) da"
        return 1
    fi
}

# restore <reason>: back to the old version, ioBroker runs again; ends the script
restore() {
    status running "Zurück zu js-controller $OLD: $1"
    systemctl stop "$SERVICE"
    if [ "$(installed)" != "$OLD" ] && ! npm_install "$OLD"; then
        systemctl start "$SERVICE"
        status failed "$1; Rückkehr zu js-controller $OLD gescheitert, siehe controller-update.log"
        exit 1
    fi
    systemctl start "$SERVICE"
    status restored "$1"
    exit 1
}

rm -f "$VERDICT"
say "js-controller $OLD auf $TARGET, Dienst $SERVICE, Verzeichnis $IOB von $OWNER, Pakete aus $OFFLINE"

status running "ioBroker wird gestoppt"
systemctl stop "$SERVICE"
status running "js-controller $TARGET wird installiert"
npm_install "$TARGET" || restore "Installation von js-controller $TARGET fehlgeschlagen"

status running "ioBroker startet mit js-controller $TARGET"
systemctl start "$SERVICE" || restore "ioBroker startet nicht mit js-controller $TARGET"
status waiting "Warte auf die Rückmeldung des Agenten mit js-controller $TARGET"

END=$(($(date +%s) + WAIT))
while [ "$(date +%s)" -lt "$END" ]; do
    if [ -f "$VERDICT" ]; then
        if grep -Eq '"ok" *: *true' "$VERDICT"; then
            status ok "js-controller $(installed)"
            exit 0
        fi
        restore "$(sed -n -E 's/.*"reason" *: *"([^"]*)".*/\1/p' "$VERDICT")"
    fi
    sleep 5
done
restore "Keine Rückmeldung des Agenten mit js-controller $TARGET nach $WAIT s"
