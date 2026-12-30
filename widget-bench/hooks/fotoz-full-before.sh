# Fotoz with drawn pictures of the made-up town in the phone's own photo library. The app's catalogue is then written to match
# the ids the phone gave them. The four pink pictures (screenshot, ID card, sensitive, archived) must never appear on a widget.
. "$(dirname "${BASH_SOURCE[0]}")/fille.sh"
adb shell mkdir -p /sdcard/DCIM/Camera /sdcard/Pictures/Screenshots < /dev/null
adb shell screenrecord --time-limit 2 /sdcard/DCIM/Camera/daryavadi-ferry.mp4 < /dev/null
for f in "$HERE"/pictures/fotoz/*.jpg; do case "$f" in */Screenshot*) to=/sdcard/Pictures/Screenshots/;; *) to=/sdcard/DCIM/Camera/;; esac; adb push "$f" "$to" < /dev/null; done
adb shell content call --uri content://media --method scan_volume --arg external_primary < /dev/null; sleep 8
for k in images video; do adb shell content query --uri content://media/external/$k/media --projection _id:_size:_display_name < /dev/null | tee -a "$T/ids.txt"; done
python3 "$HERE/seeds/fotoz-full/make.py" "$T" "$HERE/pictures/fotoz" && for f in databases/foto_xplorr_catalogue.db databases/foto_xplorr_recognition.db databases/foto_xplorr_moments.db no_backup/widget_library_read_at shared_prefs/foto_xplorr_favorites.xml shared_prefs/foto_xplorr_sensitive.xml shared_prefs/foto_xplorr_library.xml; do put "$T/$f" "$f"; done
