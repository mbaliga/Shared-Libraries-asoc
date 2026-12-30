# Fonebrew with tasks, loop runs, one phone model and one Git host. The database is built from the app's own exported schema.
. "$(dirname "${BASH_SOURCE[0]}")/fille.sh"
python3 "$HERE/seeds/fonebrew-full/make.py" "$T" "$(ls src/core-engine/schemas/*/11.json)" "${SHOW:-true}" && put "$T/fonebrew.db" databases/fonebrew.db && (cd "$T" && ls shared_prefs) | while read -r f; do put "$T/shared_prefs/$f" "shared_prefs/$f" < /dev/null; done
adb shell "run-as $PKG sh -c 'mkdir -p files/models && head -c 2400000 /dev/zero > files/models/daryavadi-small-instruct-q4.gguf'" < /dev/null
adb shell run-as $PKG ls -l databases shared_prefs files/models < /dev/null
