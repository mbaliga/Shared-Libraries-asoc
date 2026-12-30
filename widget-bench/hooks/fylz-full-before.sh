# Fylz with backups, a Recycle Bin, past file work and an index. FYLZ_STATE: full (some of it needs a person) or calm (all well).
. "$(dirname "${BASH_SOURCE[0]}")/fille.sh"
python3 "$HERE/seeds/fylz-full/make.py" "$T" "${FYLZ_STATE:-full}" && (cd "$T" && find . -type f) | while read -r f; do put "$T/$f" "${f#./}"; done
adb shell appops set --uid $PKG MANAGE_EXTERNAL_STORAGE allow < /dev/null
adb shell mkdir -p /sdcard/Download /sdcard/DCIM /sdcard/Documents /sdcard/Pictures /sdcard/Movies /sdcard/Music < /dev/null
adb shell run-as $PKG ls -lR shared_prefs files/backup-state files/local-index < /dev/null
