# The bench places one widget at a time, and Clavis deletes this file when its last widget goes. A folder it can't write to
# keeps the made-up content for the next widget.
adb shell "run-as $PKG chmod 555 no_backup/widgets"
adb shell "run-as $PKG ls -la no_backup/widgets"
