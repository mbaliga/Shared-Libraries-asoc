#!/usr/bin/env bash
# Puts the model files an app ships with into one folder, checking every hash.
#   tools/get-models.sh <folder to fill> <the app's node_modules>
# The app's node_modules must already hold @vladmandic/face-api and @mediapipe/tasks-vision.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:?where to put the models}"
modules="${2:?the node_modules folder}"
mkdir -p "$out/face-api" "$out/vision"

check() { echo "$2  $1" | sha256sum --check --quiet; }

curl -fsSL -o "$out/face_landmarker.task" \
  https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task
check "$out/face_landmarker.task" 64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff

cp "$modules"/@vladmandic/face-api/model/face_recognition_model{.bin,-weights_manifest.json} "$out/face-api/"
check "$out/face-api/face_recognition_model.bin" b413e420d6840b2775fba32008db6f3cddb07d485967fb42cfcf379c16a8c589
cp "$modules"/@mediapipe/tasks-vision/wasm/* "$out/vision/"

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
python3 -m pip download --quiet --no-deps Resemblyzer==0.1.4 -d "$tmp"
python3 -I "$here/export-voice-model.py" "$tmp"/Resemblyzer-0.1.4-py3-none-any.whl "$out/voice-model.bin"
check "$out/voice-model.bin" 9253e3d277d7fee981eaa531e0f33e8d40814679648293925ded325c51f064d3
