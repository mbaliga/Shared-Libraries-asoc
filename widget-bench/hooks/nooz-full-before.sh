# Nooz with a week of news from the made-up port town Daryavadi. Times are counted back from now.
. "$(dirname "${BASH_SOURCE[0]}")/fille.sh"
python3 "$HERE/seeds/nooz-full/make.py" "$T" && put "$T/river.db" databases/river.db && put "$T/display_settings.preferences_pb" files/datastore/display_settings.preferences_pb && put "$T/today_in_history.preferences_pb" files/datastore/today_in_history.preferences_pb
adb shell run-as $PKG ls -l databases files/datastore < /dev/null
