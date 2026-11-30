#!/usr/bin/env bash
#
# Builds the Staging apps (talking to the staging Firebase project) and hands
# them to testers through Firebase App Distribution, in that same project
# (teacher-in-a-moment-staging).
#
#   scripts/release-staging.sh [both|student|teacher]     (default: both)
#
#   student  Instant Teacher  com.yaronj.student
#   teacher  Pro Teacher      com.yaronj.tim
#
#   Android  an APK of the `staging` build type, signed with the upload key
#            (Android/app/keystore.properties).
#   iOS      an ad hoc .ipa of the Xcode `Staging` configuration. Ad hoc builds
#            install only on devices registered in the Apple developer account
#            (team 5WRH6356JL): register a tester's device (its UDID) at
#            developer.apple.com first; automatic signing puts every registered
#            device in the profile on the next run.
#
# Staging keeps the apps' real ids, so a staging build replaces an installed
# production one. Android refuses to install it over the Play Store's copy,
# which Play signs with another key: testers uninstall that one first.
#
# No build number moves: App Distribution takes the same number again, so the
# production counters in Skip.env and the Xcode project stay where they are.
#
# Environment:
#   PLATFORMS        android, ios or both (default both)
#   FIREBASE_GROUPS  App Distribution group aliases to send it to, comma-separated
#   FIREBASE_TESTERS tester emails to send it to, comma-separated
#   RELEASE_NOTES    the notes testers see (default: branch, commit and subject)
#   ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID   as for archive-ios.sh (optional)
# Without FIREBASE_GROUPS or FIREBASE_TESTERS the builds are uploaded but sent
# to no one; distribute them from the Firebase console.
#
# Needs the firebase CLI signed in to an account with access to the staging
# project, and App Distribution switched on there (Firebase console → App
# Distribution → Get started) once.
#
# Builds land in build/staging-distribution (logs alongside).

# The body sits in one { } block, so bash reads the whole file before it
# runs any of it: editing the script during a run cannot break that run.
{
set -euo pipefail

START=$(date +%s)
# Progress line with the clock time and the minutes since this script started.
say() { echo "[$(date +%H:%M:%S) +$(( ($(date +%s) - START) / 60 ))m] $*"; }

WHICH="${1:-both}"
PLATFORMS="${PLATFORMS:-both}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT=teacher-in-a-moment-staging
CONFIG="$ROOT/Config/Staging"
OUT="$ROOT/build/staging-distribution"
APKS="$ROOT/.build/Android/app/outputs/apk"

case "$WHICH" in
  both)    FLAVORS=(student teacher) ;;
  student) FLAVORS=(student) ;;
  teacher) FLAVORS=(teacher) ;;
  *) echo "usage: $0 [both|student|teacher]" >&2; exit 2 ;;
esac
case "$PLATFORMS" in
  both|android|ios) ;;
  *) echo "PLATFORMS must be android, ios or both" >&2; exit 2 ;;
esac
wants() { [[ "$PLATFORMS" == both || "$PLATFORMS" == "$1" ]]; }

name_of()    { [[ "$1" == student ]] && echo InstantTeacher || echo ProTeacher; }
scheme_of()  { [[ "$1" == student ]] && echo "Instant Teacher Staging" || echo "Pro Teacher Staging"; }
package_of() { [[ "$1" == student ]] && echo com.yaronj.student || echo com.yaronj.tim; }
capital()    { echo "$(tr '[:lower:]' '[:upper:]' <<< "${1:0:1}")${1:1}"; }

# The staging Firebase app ids, read from the configs the builds bundle.
android_app_id() {
  python3 - "$CONFIG/google-services.json" "$(package_of "$1")" <<'PY'
import json, sys
config, package = sys.argv[1], sys.argv[2]
for client in json.load(open(config))["client"]:
    if client["client_info"]["android_client_info"]["package_name"] == package:
        print(client["client_info"]["mobilesdk_app_id"]); break
else:
    sys.exit(f"no {package} app in {config}")
PY
}
ios_app_id() { /usr/libexec/PlistBuddy -c "Print :GOOGLE_APP_ID" "$CONFIG/$(name_of "$1")/GoogleService-Info.plist"; }

# 1. Check everything a run needs before spending 20 minutes building.
command -v firebase > /dev/null || { echo "the firebase CLI is not installed (npm install -g firebase-tools)" >&2; exit 1; }
firebase login:list 2>/dev/null | grep -q "Logged in as" || { echo "the firebase CLI is not signed in (firebase login)" >&2; exit 1; }
for flavor in "${FLAVORS[@]}"; do
  if wants android; then android_app_id "$flavor" > /dev/null; fi
  if wants ios; then ios_app_id "$flavor" > /dev/null; fi
done
AUTH=()
if wants ios && [[ -n "${ASC_KEY_PATH:-}${ASC_KEY_ID:-}${ASC_ISSUER_ID:-}" ]]; then
  [[ -n "${ASC_KEY_PATH:-}" && -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" && -f "${ASC_KEY_PATH:-}" ]] \
    || { echo "set all three of ASC_KEY_PATH, ASC_KEY_ID and ASC_ISSUER_ID (an existing file), or none" >&2; exit 1; }
  AUTH=(-authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID"
        -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi

DISTRIBUTE=()
[[ -z "${FIREBASE_GROUPS:-}" ]] || DISTRIBUTE+=(--groups "$FIREBASE_GROUPS")
[[ -z "${FIREBASE_TESTERS:-}" ]] || DISTRIBUTE+=(--testers "$FIREBASE_TESTERS")
NOTES="${RELEASE_NOTES:-Staging build (staging Firebase project) of $(git -C "$ROOT" rev-parse --abbrev-ref HEAD) $(git -C "$ROOT" rev-parse --short HEAD): $(git -C "$ROOT" log -1 --format=%s)}"
VERSION=$(sed -n 's/^MARKETING_VERSION *= *\([^ ]*\).*/\1/p' "$ROOT/Skip.env")

mkdir -p "$OUT"
say "Staging $VERSION for App Distribution ($PROJECT): ${FLAVORS[*]}, $PLATFORMS"
if [[ ${#DISTRIBUTE[@]} -eq 0 ]]; then
  say "No FIREBASE_GROUPS or FIREBASE_TESTERS: the builds will be uploaded but sent to no one."
fi

# Uploads one build and sends it to the testers given.
distribute() {
  local file="$1" app="$2" label="$3" log="$OUT/$4-distribute.log"
  say "$label: uploading to App Distribution…"
  firebase appdistribution:distribute "$file" --app "$app" --project "$PROJECT" \
    --release-notes "$NOTES" ${DISTRIBUTE[@]+"${DISTRIBUTE[@]}"} > "$log" 2>&1 \
    || { say "$label: upload FAILED; see $log" >&2; exit 1; }
  say "$label: uploaded ($(grep -o 'https://appdistribution[^ ]*' "$log" | head -1))"
}

# 2. Android: the staging APKs.
if wants android; then
  export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
  export SWIFT_TOOLCHAIN_DIR="${SWIFT_TOOLCHAIN_DIR:-$HOME/Library/Developer/Toolchains-SkipShim}"
  "$ROOT/scripts/android-toolchain-shim.sh" --quiet
  TASKS=()
  for flavor in "${FLAVORS[@]}"; do TASKS+=(":app:assemble$(capital "$flavor")Staging"); done
  say "Android: building ${FLAVORS[*]} (about 10 minutes; log: $OUT/gradle.log)…"
  (cd "$ROOT/Android" && ./gradlew "${TASKS[@]}") > "$OUT/gradle.log" 2>&1 \
    || { say "Android: build FAILED; see $OUT/gradle.log" >&2; exit 1; }
  for flavor in "${FLAVORS[@]}"; do
    apk="$OUT/$(name_of "$flavor")-staging-$VERSION.apk"
    cp "$APKS/$flavor/staging/app-$flavor-staging.apk" "$apk"
    distribute "$apk" "$(android_app_id "$flavor")" "Android $(name_of "$flavor")" "$(name_of "$flavor")-android"
  done
fi

# 3. iOS: ad hoc archives.
if wants ios; then
  OPTIONS="$OUT/ExportOptions-adhoc.plist"
  cp "$ROOT/Darwin/ExportOptions.plist" "$OPTIONS"
  plutil -replace method -string release-testing "$OPTIONS"
  plutil -replace destination -string export "$OPTIONS"
  plutil -remove uploadSymbols "$OPTIONS" 2>/dev/null || true
  cd "$ROOT"
  for flavor in "${FLAVORS[@]}"; do
    scheme="$(scheme_of "$flavor")"; name="$(name_of "$flavor")"
    archive="$OUT/$name-staging-$VERSION.xcarchive"
    rm -rf "$archive" "$OUT/$name-ipa"
    say "iOS $name: archiving (log: $OUT/$name-archive.log)…"
    xcodebuild archive -workspace Project.xcworkspace -scheme "$scheme" \
      -destination "generic/platform=iOS" -archivePath "$archive" \
      -skipMacroValidation -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} SKIP_ACTION=none \
      > "$OUT/$name-archive.log" 2>&1 \
      || { say "iOS $name: archive FAILED; see $OUT/$name-archive.log" >&2; exit 1; }
    say "iOS $name: exporting the ad hoc .ipa…"
    xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$OPTIONS" \
      -exportPath "$OUT/$name-ipa" -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} \
      > "$OUT/$name-export.log" 2>&1 \
      || { say "iOS $name: export FAILED; see $OUT/$name-export.log" >&2; exit 1; }
    ipa="$(find "$OUT/$name-ipa" -name '*.ipa' | head -1)"
    [[ -n "$ipa" ]] || { say "iOS $name: no .ipa in $OUT/$name-ipa" >&2; exit 1; }
    distribute "$ipa" "$(ios_app_id "$flavor")" "iOS $name" "$name-ios"
  done
fi

say "All done in $(( ($(date +%s) - START) / 60 )) min."
exit
}
