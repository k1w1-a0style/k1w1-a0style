#!/usr/bin/env bash
set -euo pipefail

apk="${1:?Supply a signed test APK}"
evidence="${2:?Supply an evidence directory}"
package=com.k1w1.a0style.phase1test
export JAVA_HOME="${JAVA_HOME_17_X64:-${JAVA_HOME:?Set JAVA_HOME for the Android tools}}"
export ANDROID_USER_HOME="${RUNNER_TEMP:?Set RUNNER_TEMP}/foundation-android"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"

mkdir -p "$ANDROID_AVD_HOME" "$evidence"
test -r "$apk"
sudo chmod a+rw /dev/kvm

for api in 35 29; do
  (
    name="foundation$api"
    image="system-images;android-$api;google_apis;x86_64"
    log="$evidence/emulator-$api.log"
    printf 'Installing Android API %s image\n' "$api"
    timeout -k 10s 360s sdkmanager "$image"
    printf 'Creating AVD %s in %s\n' "$name" "$ANDROID_AVD_HOME"
    printf 'no\n' | timeout -k 5s 60s avdmanager create avd \
      --name "$name" --package "$image" --path "$ANDROID_AVD_HOME/$name.avd"
    available="$(timeout -k 5s 30s emulator -list-avds)"
    grep -Fxq "$name" <<< "$available"

    emulator -avd "$name" -no-window -no-audio -no-boot-anim \
      -no-snapshot -gpu swiftshader_indirect > "$log" 2>&1 &
    emulator_pid=$!
    stop_emulator() {
      local status=$?
      trap - EXIT
      if timeout -k 3s 5s adb -e get-state > /dev/null 2>&1; then
        timeout -k 3s 15s adb -e logcat -d > "$evidence/logcat-$api.txt" || true
        timeout -k 3s 10s adb -e emu kill || true
      fi
      kill "$emulator_pid" 2>/dev/null || true
      if ! timeout -k 3s 10s bash -c 'while kill -0 "$1" 2>/dev/null; do sleep 1; done' _ "$emulator_pid"; then
        kill -KILL "$emulator_pid" 2>/dev/null || true
      fi
      if ! kill -0 "$emulator_pid" 2>/dev/null; then wait "$emulator_pid" || true; fi
      if (( status != 0 )); then tail -n 45 "$log" >&2; fi
      exit "$status"
    }
    trap stop_emulator EXIT

    deadline=$((SECONDS + 200))
    while (( SECONDS < deadline )); do
      kill -0 "$emulator_pid" 2>/dev/null || exit 1
      boot="$(timeout -k 2s 6s adb -e shell getprop sys.boot_completed 2>/dev/null || true)"
      if [[ "${boot//[[:space:]]/}" == 1 ]]; then break; fi
      sleep 2
    done
    if [[ "${boot//[[:space:]]/}" != 1 ]]; then
      printf 'Android API %s did not finish booting\n' "$api" >&2
      exit 1
    fi
    timeout -k 3s 15s adb -e shell input keyevent 82
    timeout -k 5s 90s adb -e install -g "$apk"
    for launch in first restart; do
      timeout -k 5s 45s adb -e shell am start -W -n "$package/com.k1w1.a0style.MainActivity"
      ui="$evidence/api-$api-$launch.xml"
      for ((attempt=1; attempt<=3; attempt++)); do
        sleep 6
        timeout -k 3s 10s adb -e shell pidof "$package"
        if timeout -k 3s 18s adb -e shell uiautomator dump /sdcard/k1w1-smoke.xml &&
          timeout -k 3s 15s adb -e pull /sdcard/k1w1-smoke.xml "$ui" &&
          grep -qF "package=\"$package\"" "$ui" &&
          grep -Eq 'text="Chat"|content-desc="Chat[,"]' "$ui"; then
          break
        fi
        if (( attempt == 3 )); then exit 1; fi
      done
      printf 'Android API %s %s launch verified\n' "$api" "$launch"
      timeout -k 3s 15s adb -e shell am force-stop "$package"
    done
  )
done
