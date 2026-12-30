# Each made-up project says how big it is, so its photo only needs the right size.
adb shell "run-as $PKG sh -c 'head -c 5200000 /dev/zero > files/projects/daryavadi-boats/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 4400000 /dev/zero > files/projects/daryavadi-light/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 3900000 /dev/zero > files/projects/daryavadi-market/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 2700000 /dev/zero > files/projects/daryavadi-net/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 6100000 /dev/zero > files/projects/daryavadi-quay/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 4800000 /dev/zero > files/projects/daryavadi-steps/original.jpg'"
adb shell "run-as $PKG sh -c 'head -c 2900000 /dev/zero > files/projects/daryavadi-tide/original.jpg'"
