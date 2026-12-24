#!/usr/bin/env python3
"""Worker headless: satu job WA -> satu prompt muse.ai (profile Firefox 'muse 2').

Dipanggil bridge Node (src/muse.js) saat BRAIN=browser:
  python muse2_worker.py --profile <dir> --file <abs> --prompt-file <abs>
                         --output <abs> --screenshot <abs> --timeout <detik>

Worker TIDAK menampilkan window (Firefox headless / layar virtual).
Output yang ditulis ke --output adalah teks jawaban terakhir Muse.
Tidak mencetak isi riwayat chat; hanya status ringkas ke stdout.
"""

import argparse
import os
import sys
import time
from pathlib import Path

FIREFOX_BIN = os.environ.get("FIREFOX_BIN", "/usr/bin/firefox")
CHROME_BIN = os.environ.get("CHROME_BIN", "/usr/bin/chromium")
BROWSER_ENGINE = os.environ.get("BROWSER_ENGINE", "firefox").lower()


def make_options(profile_dir, headless=True):
    """Options Selenium sesuai engine: firefox (--profile) atau chrome (--user-data-dir)."""
    if BROWSER_ENGINE == "chrome":
        from selenium.webdriver.chrome.options import Options as ChromeOptions

        opts = ChromeOptions()
        opts.binary_location = CHROME_BIN
        opts.add_argument(f"--user-data-dir={profile_dir}")
        opts.add_argument("--no-sandbox")
        opts.add_argument("--disable-dev-shm-usage")
        # Kunci cookie harus sama di sesi desktop maupun headless (tanpa keyring).
        opts.add_argument("--password-store=basic")
        opts.add_argument("--window-size=1280,900")
        # Tab latar (multi-tab) tidak boleh ditundukan timer/render-nya,
        # dan komponen yang tidak dipakai bot dimatikan.
        opts.add_argument("--disable-background-timer-throttling")
        opts.add_argument("--disable-backgrounding-occluded-windows")
        opts.add_argument("--disable-renderer-backgrounding")
        opts.add_argument("--no-first-run")
        opts.add_argument("--disable-default-apps")
        opts.add_argument("--disable-sync")
        opts.add_argument("--disable-translate")
        if headless:
            opts.add_argument("--headless=new")
        # Unduhan lampiran Muse (kartu -> Download) masuk ke folder tetap ini.
        opts.add_experimental_option(
            "prefs",
            {
                "download.default_directory": os.environ.get(
                    "MUSE_DOWNLOAD_DIR", "/tmp/muse-downloads"
                ),
                "download.prompt_for_download": False,
                "download.directory_upgrade": True,
            },
        )
        return opts

    opts = Options()
    opts.binary_location = FIREFOX_BIN
    opts.profile = str(profile_dir)
    if headless:
        opts.add_argument("--headless")
    opts.add_argument("--width=1280")
    opts.add_argument("--height=900")
    return opts

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

try:
    from selenium.webdriver.chrome.service import Service as ChromeService
except Exception:  # selenium tanpa modul chrome
    ChromeService = None

LAST_TEXT_JS = """
const sels = [
  '[data-testid*="message" i]',
  '[data-message-author-role]',
  'article',
  '.prose',
  '[class*="markdown"]'
];
for (const s of sels) {
  const els = [...document.querySelectorAll(s)]
    .map(e => (e.innerText || '').trim())
    .filter(Boolean);
  if (els.length) return els[els.length - 1];
}
return '';
"""

SET_TEXT_JS = """
const el = arguments[0];
const text = arguments[1];
el.focus();
const setter = Object.getOwnPropertyDescriptor(
  window.HTMLTextAreaElement.prototype, 'value').set;
setter.call(el, text);
el.dispatchEvent(new Event('input', {bubbles: true}));
el.dispatchEvent(new Event('change', {bubbles: true}));
return el.value.length;
"""


def find_box(driver):
    els = [
        e
        for e in driver.find_elements(
            By.CSS_SELECTOR, "textarea[aria-label='Message']"
        )
        if e.is_displayed()
    ]
    return els[0] if els else None


def wait_box(driver, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            box = find_box(driver)
            if box is not None and box.is_enabled():
                return box
        except Exception:
            pass
        time.sleep(0.5)
    raise TimeoutError("kotak Message tidak muncul/aktif")


SNAPSHOT_JS = """
const sels = [
  '[data-testid*="message" i]',
  '[data-message-author-role]',
  'article',
  '.prose',
  '[class*="markdown"]'
];
const wanted = arguments[0];
const list = wanted ? [wanted] : sels;
for (const s of list) {
  const els = [...document.querySelectorAll(s)]
    .map(e => (e.innerText || '').trim())
    .filter(Boolean);
  if (els.length) {
    return {sel: s, count: els.length, last: els[els.length - 1]};
  }
}
return {sel: '', count: 0, last: ''};
"""


def message_snapshot(driver, sel=""):
    """Return (selector, count, last_text) memakai satu selector yang konsisten."""
    try:
        r = driver.execute_script(SNAPSHOT_JS, sel) or {}
    except Exception:
        return sel, 0, ""
    return r.get("sel", sel), int(r.get("count") or 0), (r.get("last") or "").strip()


VPN_EXT_ID = os.environ.get("VPN_EXT_ID", "hipncndjamdcmphkgngojegjblibadbe")


def vpn_ensure(driver, attempts=3):
    """Cek popup ekstensi VPN; bila 'Not Protected', klik Connect dan tunggu.

    Mengembalikan 'connected' | 'not-connected' | 'no-extension'.
    Dipakai saat browser dibuka (termasuk setelah reboot instabox).
    """
    url = f"chrome-extension://{VPN_EXT_ID}/popup.html"
    for _ in range(attempts):
        try:
            driver.get(url)
        except Exception:
            return "no-extension"
        time.sleep(2)
        try:
            body = (driver.find_element(By.TAG_NAME, "body").text or "").strip()
        except Exception:
            body = ""
        if not body:
            return "no-extension"
        if "Not Protected" not in body:
            return "connected"
        clicked = False
        for button in driver.find_elements(By.TAG_NAME, "button"):
            try:
                if "connect" in (button.text or "").lower() and button.is_displayed():
                    button.click()
                    clicked = True
                    break
            except Exception:
                continue
        if not clicked:
            return "not-connected"
        time.sleep(7)
    return "not-connected"


REPLY_AFTER_PROMPT_JS = """
const head = arguments[0];
let promptEl = null;
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
let node;
while ((node = walker.nextNode())) {
  // Terus timpa: ambil prompt TERAKHIR di halaman (job ini), bukan yang pertama.
  if ((node.textContent || '').includes(head)) {
    promptEl = node.parentElement;
  }
}
if (!promptEl) return '';
// Selektor harus tepat ".prose": elemen bubble punya class Tailwind
// seperti "[&_.prose]:..." yang ikut cocok pada [class*="prose"] dan
// membuat seluruh jawaban terbaca ganda (bubble + isi .prose).
const proses = [...document.querySelectorAll('.prose')]
  .filter(e => e.getBoundingClientRect().height > 0);
const after = proses.filter(
  e => (promptEl.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)
);
return after.map(e => (e.innerText || '').trim()).filter(Boolean).join('\\n\\n');
"""


def reply_after_prompt(driver, prompt_text):
    """Teks elemen prose SETELAH bubble prompt pengguna (jawaban job ini).

    Berbeda dari last_text: tetap benar walau jawaban identik dengan
    jawaban sebelumnya dan daftar chat tervirtualisasi.
    """
    head = prompt_text.strip()[:60]
    if not head:
        return ""
    try:
        raw = (driver.execute_script(REPLY_AFTER_PROMPT_JS, head) or "").strip()
    except Exception:
        return ""
    # Buang blok berurutan yang identik (prose terpecah bisa mengulang).
    parts = [p.strip() for p in raw.split("\n\n") if p.strip()]
    deduped = []
    for p in parts:
        if not deduped or deduped[-1] != p:
            deduped.append(p)
    return "\n\n".join(deduped)


def last_text(driver):
    try:
        return (driver.execute_script(LAST_TEXT_JS) or "").strip()
    except Exception:
        return ""


def stop_visible(driver):
    for b in driver.find_elements(By.TAG_NAME, "button"):
        try:
            if b.is_displayed() and (
                (b.get_attribute("data-testid") or "")
                == "hatch-composer-stop-button"
                or "stop" in (b.get_attribute("aria-label") or "").lower()
            ):
                return True
        except Exception:
            continue
    return False


def click_attach_button(driver):
    """Klik tombol +/attach di dekat kotak pesan bila ada (fallback)."""
    for b in driver.find_elements(By.TAG_NAME, "button"):
        try:
            label = (
                (b.get_attribute("aria-label") or "")
                + " "
                + (b.get_attribute("title") or "")
            ).lower()
            if b.is_displayed() and any(
                k in label for k in ("attach", "upload", "lampir", "add file")
            ):
                b.click()
                return True
        except Exception:
            continue
    return False


def attach_file(driver, file_path):
    """Unggah file lewat input[type=file] bila ada; tampilkan status ringkas."""
    inputs = driver.find_elements(By.CSS_SELECTOR, "input[type='file']")
    if not inputs:
        click_attach_button(driver)
        time.sleep(1)
        inputs = driver.find_elements(By.CSS_SELECTOR, "input[type='file']")
    if not inputs:
        return "no-file-input"
    inputs[0].send_keys(str(file_path.resolve()))
    # Tunggu registrasi file terpilih.
    deadline = time.time() + 20
    while time.time() < deadline:
        try:
            n = driver.execute_script(
                "const i=document.querySelector(\"input[type='file']\");"
                "return i && i.files ? i.files.length : 0;"
            )
            if n:
                break
        except Exception:
            pass
        time.sleep(0.5)
    # Preview chip tidak selalu memuat nama file lengkap; tunggu singkat
    # saja (file sudah teregistrasi di input). Ini memangkas jeda puluhan
    # detik yang sebelumnya terbuang di sini.
    deadline = time.time() + 4
    name = file_path.name
    while time.time() < deadline:
        try:
            present = driver.execute_script(
                "return document.body.innerText.includes(arguments[0]);", name
            )
            if present:
                return "attached"
        except Exception:
            pass
        time.sleep(0.5)
    return "attached-unverified"


def send_prompt(driver, prompt_text, attempts=3):
    """Kirim prompt dengan retry: elemen UI muse.ai bisa re-render (stale)."""
    last_err = None
    for i in range(attempts):
        try:
            box = wait_box(driver)
            box.click()
            box = wait_box(driver)
            try:
                driver.execute_script(SET_TEXT_JS, box, prompt_text)
            except Exception:
                box = wait_box(driver)
                box.send_keys(prompt_text)
            time.sleep(0.5)
            via = try_click_send(driver)
            if not via:
                box = wait_box(driver)
                box.send_keys(Keys.ENTER)
                via = "enter"
            return via
        except Exception as exc:
            last_err = exc
            print(
                f"[send] percobaan {i + 1} gagal: {type(exc).__name__}",
                file=sys.stderr,
            )
            time.sleep(2)
    raise last_err


def try_click_send(driver):
    for b in driver.find_elements(By.TAG_NAME, "button"):
        try:
            label = (
                (b.get_attribute("aria-label") or "")
                + " "
                + (b.get_attribute("title") or "")
            ).lower()
            if b.is_displayed() and b.is_enabled() and (
                "send" in label or "kirim" in label
            ):
                b.click()
                return "button:" + (b.get_attribute("aria-label") or "")
        except Exception:
            continue
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", required=True)
    ap.add_argument("--file", required=True)
    ap.add_argument("--prompt-file", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--screenshot", default="")
    ap.add_argument("--timeout", type=int, default=300)
    args = ap.parse_args()

    profile = Path(args.profile).expanduser()
    src = Path(args.file).expanduser()
    prompt_text = Path(args.prompt_file).read_text(encoding="utf-8")
    output = Path(args.output).expanduser()
    if not profile.exists():
        print("STATUS:PROFILE_MISSING")
        return 2
    if not src.exists():
        print("STATUS:FILE_MISSING")
        return 2

    opts = make_options(profile, headless=True)  # layar virtual: tanpa window
    driver = (
        webdriver.Chrome(service=ChromeService(), options=opts)
        if BROWSER_ENGINE == "chrome"
        else webdriver.Firefox(service=Service(), options=opts)
    )
    status = "TIMEOUT"
    try:
        driver.get("https://muse.ai/new")  # chat baru terisolasi per job
        time.sleep(2)
        wait_box(driver)

        attach_status = attach_file(driver, src)
        print(f"ATTACH: {attach_status}")

        baseline = last_text(driver)

        box = wait_box(driver)
        box.click()
        box = wait_box(driver)
        try:
            driver.execute_script(SET_TEXT_JS, box, prompt_text)
        except Exception:
            box.send_keys(prompt_text)
        time.sleep(1)

        sent_via = try_click_send(driver)
        if not sent_via:
            box = wait_box(driver)
            box.send_keys(Keys.ENTER)
            sent_via = "enter"
        print(f"SENT_VIA: {sent_via}")

        prompt_head = prompt_text.strip()[:60]
        deadline = time.time() + max(30, args.timeout)
        stable = 0
        prev = ""
        last = ""
        while time.time() < deadline:
            time.sleep(3)
            last = last_text(driver)
            is_user_echo = last.startswith(prompt_head) if last else False
            ready = (
                bool(last)
                and not is_user_echo
                and last != baseline
                and not stop_visible(driver)
            )
            if ready and last == prev:
                stable += 1
                if stable >= 1:
                    status = "OK"
                    break
            else:
                stable = 0
            prev = last

        if status != "OK":
            print("STATUS:TIMEOUT")
            return 3

        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(last + "\n", encoding="utf-8")
        print(f"OUTPUT_CHARS: {len(last)}")
        print("STATUS:OK")
        return 0
    finally:
        if args.screenshot:
            try:
                shot = Path(args.screenshot).expanduser()
                shot.parent.mkdir(parents=True, exist_ok=True)
                driver.save_screenshot(str(shot))
            except Exception:
                pass
        driver.quit()


if __name__ == "__main__":
    raise SystemExit(main())
