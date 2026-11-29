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

read -r -a test_apis <<< "${ANDROID_SMOKE_APIS:-35 29}"
for api in "${test_apis[@]}"; do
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
    # The EXIT trap calls this handler inside the emulator subshell.
    # shellcheck disable=SC2329
    stop_emulator() {
      local status=$?
      trap - EXIT
      if timeout -k 3s 5s adb -e get-state > /dev/null 2>&1; then
        timeout -k 3s 15s adb -e logcat -d > "$evidence/logcat-$api.txt" || true
        timeout -k 3s 10s adb -e emu kill || true
      fi
      kill "$emulator_pid" 2>/dev/null || true
      # The inner shell reads the emulator PID from its own positional argument.
      # shellcheck disable=SC2016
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
    {
      timeout -k 3s 10s adb -e shell getprop ro.build.fingerprint
      timeout -k 3s 10s adb -e shell getprop ro.product.cpu.abi
      timeout -k 3s 10s adb -e shell cat /proc/meminfo
    } > "$evidence/api-$api-device.txt"
    for launch in first restart; do
      prefix="$evidence/api-$api-$launch"
      timeout -k 5s 45s adb -e shell am start -W -n "$package/com.k1w1.a0style.MainActivity" \
        | tee "$prefix-start.txt"
      grep -q '^Status: ok' "$prefix-start.txt"
      sleep 12
      timeout -k 3s 10s adb -e shell pidof "$package"
      activity="$(timeout -k 3s 15s adb -e shell dumpsys activity activities)"
      grep -i 'resumedactivity' <<< "$activity" > "$prefix-foreground.txt"
      grep -qF "$package/com.k1w1.a0style.MainActivity" "$prefix-foreground.txt"
      timeout -k 3s 15s adb -e exec-out screencap -p > "$prefix.png"
      python3 -c 'import pathlib, sys; data = pathlib.Path(sys.argv[1]).read_bytes(); sys.exit(0 if data.startswith(b"\x89PNG\r\n\x1a\n") and data.endswith(b"IEND\xaeB\x60\x82") else 1)' "$prefix.png"
      timeout -k 3s 12s adb -e shell dumpsys meminfo "$package" > "$prefix-memory.txt"
      timeout -k 3s 10s adb -e logcat -b crash -d > "$prefix-crash.txt"
      if grep -Fq "Process: $package," "$prefix-crash.txt"; then
        printf 'Android API %s reported an app crash\n' "$api" >&2
        exit 1
      fi
      printf 'Android API %s %s launch verified\n' "$api" "$launch"
      timeout -k 3s 15s adb -e shell am force-stop "$package"
    done
    if [[ -n "${ANDROID_UI_PYTHON:-}" ]]; then
      timeout -k 10s 460s "$ANDROID_UI_PYTHON" scripts/android-foundation-project-smoke.py "$evidence/api-$api-project"
      timeout -k 3s 10s adb -e logcat -b crash -d > "$evidence/api-$api-project-crash.txt"
      if grep -Fq "Process: $package," "$evidence/api-$api-project-crash.txt"; then
        printf 'Android API %s reported an app crash during the project tests\n' "$api" >&2
        exit 1
      fi
    fi
  )
done
