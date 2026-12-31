#!/usr/bin/env bash
# npm run mobile:apk: the phone APK, here and in CI. A release build signed with the PKCS12 keystore at NB_KEYSTORE_FILE
# (password ANDROID_KEYSTORE_PASSWORD) when it is set, a debug build otherwise. The build number is HEAD's commit count:
# a local and a CI build of one commit match, and a newer one installs over an older one wherever it was built.
# A release is for arm64 only, a third of the size of one for every processor: the app downloads it to update itself.
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/mobile-assets.mjs
cd mobile/app
n=$(git rev-list --count HEAD)
build=(--build-name="$(sed -n 's/^version: *\([^+]*\).*/\1/p' pubspec.yaml)" --build-number="$n" --dart-define=NB_BUILD="$n")
if [ -n "${NB_KEYSTORE_FILE:-}" ]; then
  flutter build apk --release --target-platform android-arm64 "${build[@]}"
else
  flutter build apk --debug "${build[@]}"
fi
