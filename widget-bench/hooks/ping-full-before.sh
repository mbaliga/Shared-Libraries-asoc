# Ping with a day's support work in the made-up port town Daryavadi. Times are counted back from now.
. "$(dirname "${BASH_SOURCE[0]}")/fille.sh"
python3 "$HERE/seeds/ping-full/make.py" "$T" "${PING_STATE:-ok}" && put "$T/csapp.db" databases/csapp.db && put "$T/poll_health.json" no_backup/poll_health.json
adb shell run-as $PKG ls -l databases no_backup < /dev/null
