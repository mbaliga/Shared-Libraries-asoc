# Orrery's own emulator tests of what its widgets say, when its build made them.
T=$(ls src/mobile/android/app/build/outputs/apk/androidTest/debug/*.apk 2>/dev/null | head -1)
[ -n "$T" ] || exit 0
adb install -r -t "$T" > /dev/null
adb shell am instrument -w -r -e class com.asoc.orrery.WidgetsTest com.asoc.orrery.test/androidx.test.runner.AndroidJUnitRunner | tee "$OUT/widgets-test.txt" | tail -5
