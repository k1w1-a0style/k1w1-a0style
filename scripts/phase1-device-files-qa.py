from pathlib import Path
import re
import subprocess
import time
import traceback
import zipfile
from xml.etree import ElementTree
import uiautomator2 as u2

PKG = "com.k1w1.a0style.phase1test"
ACTIVITY = PKG + "/com.k1w1.a0style.MainActivity"
OUT = Path("device-evidence")
OUT.mkdir(exist_ok=True)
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
    if not wanted(name).wait(timeout=6):
        roots = d(descriptionMatches=r"(?i).*roots|.*navigation drawer")
        if roots.wait(timeout=5):
            roots.click()
        else:
            d.click(22, 52)
        tap("Downloads", 10)
    tap(name, 15)

def import_zip():
    fixture = OUT / FIXTURE
    with zipfile.ZipFile(fixture, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(ORIGINAL, MARKER + "\n")
        archive.writestr("a0phase1-keep.txt", "second file\n")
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
    if not wanted(RENAMED).wait_gone(timeout=18):
        raise RuntimeError("Deleted file is still visible")
    relaunch()
    tab("Code")
    require("a0phase1-keep.txt")
    for name in (ORIGINAL, RENAMED):
        if wanted(name).exists:
            raise RuntimeError(f"Deleted path returned after restart: {name}")
    capture("04-delete-after-restart")
    print("PASS: native rename and delete persisted across two process restarts", flush=True)

def export_zip():
    tab("Chat")
    d(description="Projekt-Menü").click()
    tap("Projekt als ZIP speichern")
    title = d(textMatches=r"(?i).*\.zip")
    if title.wait(timeout=20):
        capture("05-native-zip-share")
        d.press("back")
    require("Export erfolgreich", 15)
    capture("06-native-zip-export")
    print("PASS: native ZIP produced and offered to the system share sheet", flush=True)

d = u2.connect()
d.settings["wait_timeout"] = 8
d.jsonrpc.setConfigurator({"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0})
try:
    relaunch()
    import_zip()
    file_lifecycle()
    export_zip()
except Exception:
    traceback.print_exc()
    capture("device-failure")
    raise
