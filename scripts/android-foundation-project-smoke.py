from pathlib import Path
import os
import sys
import re
import subprocess
import time
import traceback
import zipfile
from xml.etree import ElementTree
import uiautomator2 as u2
from uiautomator2.exceptions import UiObjectNotFoundError

PKG = "com.k1w1.a0style.phase1test"
ACTIVITY = PKG + "/com.k1w1.a0style.MainActivity"
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
FIXTURE = "phase1-fixture.zip"
ORIGINAL = "a0phase1-original.txt"
RENAMED = "a0phase1-renamed.txt"
MARKER = "foundation-fixture-data"

def adb(*args, timeout=25):
    return subprocess.check_output(["adb", "-e", *args], timeout=timeout, stderr=subprocess.STDOUT)

def capture(name):
    (OUT / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p"))
    (OUT / f"{name}.xml").write_text(d.dump_hierarchy(), encoding="utf-8")

def wanted(label):
    return d(textMatches="(?i)^" + re.escape(label) + "$")

def require(label, wait=18):
    node = wanted(label)
    if not node.wait(timeout=wait):
        raise RuntimeError(f"Missing on-screen text: {label}")
    return node

def tap(label, wait=18):
    require(label, wait).click()

def tab(label):
    by_text = wanted(label)
    if by_text.wait(timeout=4):
        by_text.click()
    else:
        by_desc = d(descriptionStartsWith=label)
        if not by_desc.wait(timeout=8):
            raise RuntimeError(f"Could not find tab: {label}")
        by_desc.click()

def relaunch():
    adb("shell", "am", "force-stop", PKG)
    launch = adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    if b"Status: ok" not in launch:
        raise RuntimeError(launch.decode(errors="replace"))
    require("Chat", 20)

def picker_file(name):
    def click_if_present(selector, timeout):
        try:
            return selector.click_exists(timeout=timeout)
        except UiObjectNotFoundError:
            return False

    if click_if_present(wanted(name), 6):
        return
    roots = d(descriptionMatches=r"(?i).*roots|.*navigation drawer")
    if not click_if_present(roots, 3):
        d.click(22, 52)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if click_if_present(wanted(name), 0.5):
            return
        click_if_present(wanted("Downloads"), 0.5)
    raise RuntimeError(f"Document picker did not select {name}")

def import_zip():
    fixture = OUT / FIXTURE
    with zipfile.ZipFile(fixture, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(ORIGINAL, MARKER + "\n")
        archive.writestr("a0phase1-keep.md", "second file\n")
    adb("shell", "mkdir", "-p", "/sdcard/Download")
    adb("push", str(fixture), "/sdcard/Download/" + FIXTURE)
    d(description="Projekt-Menü").click()
    tap("Projekt aus ZIP laden")
    tap("Auswählen")
    picker_file(FIXTURE)
    require("Import erfolgreich", 25)
    capture("01-native-zip-import")
    tap("OK")
    print("PASS: selected, extracted and committed the native ZIP import", flush=True)

def tap_dialog_action(label):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        nodes = ElementTree.fromstring(d.dump_hierarchy())
        hits = []
        for node in nodes.iter("node"):
            value = node.get("text", "") or node.get("content-desc", "")
            if "".join(value.split()).casefold() != "".join(label.split()).casefold():
                continue
            x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds", "")))
            if x2 > x1 and y2 > y1:
                hits.append(((y1+y2)//2, (x1+x2)//2))
        if hits:
            y, x = max(hits)
            d.click(x, y)
            return
        time.sleep(0.5)
    raise RuntimeError(f"Dialog action absent: {label}")

def file_lifecycle():
    tab("Code")
    require(ORIGINAL).long_click(duration=0.9)
    tap("Umbenennen")
    edit = d(className="android.widget.EditText")
    if not edit.wait(timeout=12):
        raise RuntimeError("Rename text field absent")
    edit.set_text(RENAMED)
    # Close the input method before locating the action button in the modal.
    if d(description="Done").wait(timeout=4):
        d.press("back")
        time.sleep(0.6)
    tap_dialog_action("Umbenennen")
    require(RENAMED)
    if wanted(ORIGINAL).exists:
        raise RuntimeError("Original name survived rename")
    capture("02-native-file-renamed")
    relaunch()
    tab("Code")
    require(RENAMED)
    if wanted(ORIGINAL).exists:
        raise RuntimeError("Original name returned after process restart")
    capture("03-rename-after-restart")
    require(RENAMED).long_click(duration=0.9)
    tap("Löschen")
    require("Löschen bestätigen")
    tap_dialog_action("Löschen")
    deadline = time.monotonic() + 18
    stable_since = None
    while time.monotonic() < deadline:
        if wanted("a0phase1-keep.md").exists and not wanted(RENAMED).exists:
            stable_since = stable_since or time.monotonic()
            if time.monotonic() - stable_since >= 0.8:
                break
        else:
            stable_since = None
        time.sleep(0.2)
    else:
        raise RuntimeError("File list did not settle after delete")
    capture("04-delete-before-restart")
    relaunch()
    tab("Code")
    require("a0phase1-keep.md")
    for name in (ORIGINAL, RENAMED):
        if wanted(name).exists:
            raise RuntimeError(f"Deleted path returned after restart: {name}")
    capture("04-delete-after-restart")
    print("PASS: native rename and delete persisted across two process restarts", flush=True)

def export_zip():
    relaunch()
    tab("Chat")
    d(description="Projekt-Menü").click()
    tap("Projekt als ZIP speichern")
    title = d(textMatches=r"(?i).*\.zip")
    if title.wait(timeout=20):
        capture("05-native-zip-share")
        d.press("back")
    require("Export erfolgreich", 15)
    capture("06-native-zip-export")
    tap("OK")
    print("PASS: native ZIP produced and offered to the system share sheet", flush=True)

def match_text(pattern, seconds=15):
    node = d(textMatches=pattern)
    if not node.wait(timeout=seconds):
        raise RuntimeError(f"Expected visible pattern: {pattern}")
    return node

def hide_keyboard():
    if d(description="Done").wait(timeout=3):
        d.press("back")
        time.sleep(0.5)

def edit_and_reopen():
    relaunch()
    tab("Code")
    name = "a0phase1-keep.md"
    tap(name)
    require(name)
    # The installed app opens supported source files in preview mode.
    toggle = d(text=chr(62098))  # Ionicons create glyph in the verified APK.
    if not toggle.wait(timeout=6):
        raise RuntimeError("Supported Markdown file has no edit action")
    toggle.click()
    field = d(className="android.widget.EditText")
    if field.wait(timeout=5):
        field.click()
    else:
        width, height = d.window_size()
        d.click(int(width * .20), int(height * .24))
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
    marker = "a0editor-persisted"
    adb("shell", "input", "text", marker)
    edit = match_text(r"^a0phase1-keep\.md\s*•$")
    hide_keyboard()
    edit.click()
    require("Ungespeicherte Änderungen")
    tap("Speichern")
    require(name)
    relaunch()
    tab("Code")
    tap(name)
    match_text(r"(?s).*a0editor-persisted.*", 15)
    capture("07-edited-text-after-restart")
    print("PASS: edited text saved and reopened after a process restart", flush=True)

def corrupt_zip_preserves_project():
    relaunch()
    name = "phase1-invalid.zip"
    bad = OUT / name
    bad.write_bytes(b"This synthetic test archive is incomplete.")
    adb("push", str(bad), "/sdcard/Download/" + name)
    d(description="Projekt-Menü").click()
    tap("Projekt aus ZIP laden")
    tap("Auswählen")
    picker_file(name)
    require("Import fehlgeschlagen", 20)
    capture("08-native-zip-error")
    tap("OK")
    tab("Code")
    require("a0phase1-keep.md")
    print("PASS: invalid ZIP rejected and current project retained", flush=True)

def visible_by_scroll(pattern):
    node = d(textMatches=pattern)
    width, height = d.window_size()
    for _ in range(6):
        if node.wait(timeout=2):
            return node
        d.swipe(int(width * .48), int(height * .79), int(width * .48), int(height * .31), .4)
    raise RuntimeError(f"Did not find on screen: {pattern}")

def backup_export():
    relaunch()
    d(description="Menü").click()
    visible_by_scroll(r"(?i).*App Info").click()
    visible_by_scroll(r"(?i)Config \+ Secrets sichern").click()
    require("Backup verschlüsseln")
    tap("Weiter")
    match_text(r"Bitte mindestens \d+ Zeichen eingeben\.")
    capture("09-backup-passphrase-rejected")
    fields = d(className="android.widget.EditText")
    fields[0].set_text("Foundation-Fixture-Automation-Only")
    fields[1].set_text("Foundation-Fixture-Automation-Only")
    hide_keyboard()
    tap("Weiter")
    success = d(textMatches=r"(?i).*Export erfolgreich$")
    share_file = d(textMatches=r"(?i).*k1w1-config-secrets-backup.*\.json.*")
    deadline = time.monotonic() + 110
    while time.monotonic() < deadline:
        if success.exists:
            break
        if share_file.exists or d.app_current().get("package") in ("android", "com.android.intentresolver"):
            capture("10-native-backup-share")
            d.press("back")
            if success.wait(timeout=15):
                break
        failure = d(textMatches=r"(?i).*(Backup|Export).*(fehlgeschlagen|Fehler).*")
        if failure.exists:
            raise RuntimeError(f"Native backup returned an error: {failure.get_text()}")
        time.sleep(1.0)
    else:
        raise RuntimeError("Native backup did not finish in 110 seconds")
    capture("11-native-backup-export")
    print("PASS: invalid passphrase rejected and native encrypted backup exported", flush=True)


def backup_import():
    relaunch()
    d(description="Menü").click()
    visible_by_scroll(r"(?i).*App Info").click()
    fixture = OUT / "foundation-backup.json"
    subprocess.run(["node", "scripts/android-foundation-backup-fixture.cjs", str(fixture)], check=True, timeout=15)
    invalid = OUT / "foundation-backup-invalid.json"
    invalid.write_text('{"type":"k1w1-secure-backup","version":1}', encoding="utf-8")
    for path in (fixture, invalid):
        adb("push", str(path), "/sdcard/Download/" + path.name)

    def start_import(passphrase):
        visible_by_scroll(r"(?i)^Gesichertes Backup importieren$").click()
        tap("Weiter")
        require("Backup entschlüsseln")
        d(className="android.widget.EditText").set_text(passphrase)
        hide_keyboard()
        tap("Weiter")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if "documentsui" in d.app_current().get("package", ""):
                return
            time.sleep(0.25)
        raise RuntimeError("Android document picker did not open")

    def reject_backup(path, passphrase, message_pattern):
        start_import(passphrase)
        picker_file(path.name)
        require("Fehler beim gesicherten Backup", 110)
        match_text(message_pattern)
        capture("backup-rejected-" + path.stem)
        tap("OK")
        prompt = wanted("Backup entschlüsseln")
        if prompt.exists:
            tap("Abbrechen")
        relaunch()
        tab("Code")
        require("a0phase1-keep.md")
        d(description="Menü").click()
        visible_by_scroll(r"(?i).*App Info").click()

    passphrase = "Foundation-Fixture-Automation-Only"
    reject_backup(invalid, passphrase, r"(?i).*Ungültiges Backup-Format.*")
    reject_backup(fixture, "Incorrect-Fixture-Passphrase", r"(?i).*Passphrase prüfen.*")
    start_import(passphrase)
    d.press("back")
    require("Backup entschlüsseln")
    tap("Abbrechen")
    start_import(passphrase)
    picker_file(fixture.name)
    match_text(r"(?i).*Import erfolgreich$", 110)
    match_text(r"(?s).*Gesichertes Backup wurde importiert.*")
    capture("backup-restored")
    tap("OK")
    relaunch()
    tab("Code")
    require("a0phase1-keep.md")
    print("PASS: backup picker cancellation, invalid format, wrong passphrase and valid restoration", flush=True)


d = u2.connect()
d.settings["wait_timeout"] = 8
d.jsonrpc.setConfigurator({"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0})
relaunch()
import_zip()
failures = []
scenarios = (corrupt_zip_preserves_project, backup_import)
if not os.environ.get("ANDROID_SMOKE_PICKERS_ONLY"):
    scenarios = (file_lifecycle, export_zip, edit_and_reopen,
                 corrupt_zip_preserves_project, backup_export, backup_import)
for scenario in scenarios:
    try:
        scenario()
    except Exception:
        traceback.print_exc()
        failures.append(scenario.__name__)
        capture("failure-" + scenario.__name__)
if failures:
    raise RuntimeError("Native scenarios requiring follow-up: " + ", ".join(failures))
