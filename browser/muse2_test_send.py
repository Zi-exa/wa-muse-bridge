#!/usr/bin/env python3
"""Tes dua arah muse.ai via Firefox profile 'muse 2' dalam mode HEADLESS.

- Membuka muse.ai dengan profile yang sudah login (tanpa window terlihat).
- Mengetik prompt tes ke kotak Message, mengirimnya.
- Menunggu jawaban terakhir muncul, menyimpan screenshot ke file.

Output script hanya status + potongan jawaban terakhir (tes),
tidak mencetak isi riwayat chat.

Pakai:
  .venv-browser/bin/python browser/muse2_test_send.py [profile_dir] [screenshot]
"""

import sys
import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

HOME = Path.home()
DEFAULT_PROFILE = HOME / ".config/mozilla/firefox/zhiB9FuR.Profile 1"
DEFAULT_SHOT = Path("/tmp/opencode/muse2-test-send.png")
PROMPT = "Balas hanya: OK"

LAST_TEXT_JS = """
const sels = [
  '[data-testid*="message" i]',
  '[data-message-author-role]',
  'article',
  '[class*="prose"]',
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
            pass  # elemen stale saat SPA re-render -> coba lagi
        time.sleep(0.5)
    raise TimeoutError("kotak Message tidak muncul/aktif")


def try_click_send(driver):
    """Klik tombol kirim bila ketemu; kalau tidak, tekan Enter."""
    for b in driver.find_elements(By.TAG_NAME, "button"):
        try:
            label = ((b.get_attribute("aria-label") or "") + " " +
                     (b.get_attribute("title") or "")).lower()
            if b.is_displayed() and b.is_enabled() and ("send" in label or "kirim" in label):
                b.click()
                return "button:" + (b.get_attribute("aria-label") or "")
        except Exception:
            continue
    return None


def main() -> int:
    args = sys.argv[1:]
    profile = Path(args[0]).expanduser() if args else DEFAULT_PROFILE
    shot = Path(args[1]).expanduser() if len(args) > 1 else DEFAULT_SHOT

    if not profile.exists():
        print(f"STATUS: profile tidak ditemukan: {profile}")
        return 2

    opts = Options()
    opts.binary_location = "/usr/bin/firefox"
    opts.profile = str(profile)
    opts.add_argument("--headless")  # <-- TIDAK tampil di layar fisik
    opts.add_argument("--width=1280")
    opts.add_argument("--height=900")

    driver = webdriver.Firefox(service=Service(), options=opts)
    try:
        driver.get("https://muse.ai")
        time.sleep(2)
        box = wait_box(driver)
        box.click()
        box = wait_box(driver)  # ambil elemen segar setelah klik
        box.send_keys(PROMPT)
        time.sleep(1)

        clicked = try_click_send(driver)
        if not clicked:
            box = wait_box(driver)
            box.send_keys(Keys.ENTER)
            clicked = "enter"
        print(f"SENT_VIA: {clicked}")

        deadline = time.time() + 90
        last = ""
        while time.time() < deadline:
            time.sleep(3)
            try:
                last = (driver.execute_script(LAST_TEXT_JS) or "").strip()
            except Exception:
                last = ""
            stop_visible = False
            for b in driver.find_elements(By.TAG_NAME, "button"):
                try:
                    if b.is_displayed() and "stop" in (
                        (b.get_attribute("aria-label") or "").lower()
                    ):
                        stop_visible = True
                        break
                except Exception:
                    continue
            if last and last != PROMPT and not stop_visible and "ok" in last.lower():
                break

        shot.parent.mkdir(parents=True, exist_ok=True)
        driver.save_screenshot(str(shot))
        print(f"SCREENSHOT: {shot}")
        print(f"LAST_REPLY: {last[:300]!r}")

        ok = bool(last) and "ok" in last.lower() and last != PROMPT
        print(f"STATUS: {'OK' if ok else 'TIMEOUT/BELUM JELAS'}")
        return 0 if ok else 3
    finally:
        driver.quit()


if __name__ == "__main__":
    raise SystemExit(main())
