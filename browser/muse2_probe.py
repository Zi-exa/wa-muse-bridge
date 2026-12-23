#!/usr/bin/env python3
"""Probe muse.ai di Firefox profile 'muse 2' (sudah login) TANPA mengirim prompt.

Tujuan tes awal:
- membuka https://muse.ai dengan profile yang diberikan
- menyimpan screenshot untuk inspeksi visual
- melaporkan elemen input yang ditemukan (tag/atribut saja,
  TANPA isi chat, TANPA cookie/token)

Pakai:
  .venv-browser/bin/python browser/muse2_probe.py [--headless] [profile_dir] [screenshot]

Catatan: profile tidak boleh sedang dipakai instance Firefox lain.
Tutup dulu window Firefox profile muse 2 sebelum menjalankan ini.
"""

import sys
import time
from pathlib import Path

from muse2_worker import BROWSER_ENGINE, make_options

try:
    from selenium.webdriver.chrome.service import Service as ChromeService
except Exception:
    ChromeService = None

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

HOME = Path.home()
DEFAULT_PROFILE = HOME / ".config/mozilla/firefox/zhiB9FuR.Profile 1"
DEFAULT_SHOT = Path("/tmp/opencode/muse2-probe.png")


def clean_url(url: str) -> str:
    # Jangan tampilkan query string (bisa berisi token).
    return url.split("?", 1)[0].split("#", 1)[0]


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--headless"]
    headless = "--headless" in sys.argv
    profile = Path(args[0]).expanduser() if args else DEFAULT_PROFILE
    shot = Path(args[1]).expanduser() if len(args) > 1 else DEFAULT_SHOT

    if not profile.exists():
        print(f"PROFILE TIDAK DITEMUKAN: {profile}")
        return 2

    opts = make_options(profile, headless=headless)
    driver = (
        webdriver.Chrome(service=ChromeService(), options=opts)
        if BROWSER_ENGINE == "chrome"
        else webdriver.Firefox(service=Service(), options=opts)
    )
    try:
        driver.set_window_size(1280, 900)
        driver.get("https://muse.ai")
        WebDriverWait(driver, 30).until(
            lambda d: d.execute_script("return document.readyState") == "complete"
        )
        time.sleep(3)

        shot.parent.mkdir(parents=True, exist_ok=True)
        driver.save_screenshot(str(shot))

        print(f"TITLE: {driver.title}")
        print(f"URL: {clean_url(driver.current_url)}")
        print(f"SCREENSHOT: {shot}")

        selectors = [
            "textarea",
            '[contenteditable="true"]',
            '[role="textbox"]',
            'button[aria-label]',
            'button[type="submit"]',
            "input[type='text']",
            "input[type='search']",
        ]
        seen = set()
        for sel in selectors:
            try:
                els = driver.find_elements(By.CSS_SELECTOR, sel)
            except Exception as exc:  # selector tidak valid dll.
                print(f"SELECTOR GAGAL {sel}: {exc.__class__.__name__}")
                continue
            for el in els[:6]:
                key = (el.tag_name, el.get_attribute("class") or "")
                if key in seen:
                    continue
                seen.add(key)
                try:
                    print(
                        "ELEM:"
                        f" tag={el.tag_name}"
                        f" type={el.get_attribute('type')!r}"
                        f" aria={el.get_attribute('aria-label')!r}"
                        f" placeholder={el.get_attribute('placeholder')!r}"
                        f" visible={el.is_displayed()}"
                        f" enabled={el.is_enabled()}"
                        f" class={str(el.get_attribute('class') or '')[:80]!r}"
                    )
                except Exception:
                    continue

        # Inventaris tombol: hanya aria-label/title (bukan teks isi chat).
        all_buttons = driver.find_elements(By.TAG_NAME, "button")
        for i, b in enumerate(all_buttons[:40]):
            try:
                print(
                    "BTN:"
                    f" i={i}"
                    f" aria={b.get_attribute('aria-label')!r}"
                    f" title={b.get_attribute('title')!r}"
                    f" visible={b.is_displayed()}"
                    f" enabled={b.is_enabled()}"
                    f" class={str(b.get_attribute('class') or '')[:60]!r}"
                )
            except Exception:
                continue

        # Indikator kasar status login (boolean saja, tanpa isi halaman).
        buttons = all_buttons
        login_visible = any(
            b.is_displayed() and (b.text or "").strip().lower() in {"log in", "login", "masuk"}
            for b in buttons
        )
        textareas = [
            e for e in driver.find_elements(By.CSS_SELECTOR, "textarea")
            if e.is_displayed()
        ]
        editables = [
            e
            for e in driver.find_elements(By.CSS_SELECTOR, '[contenteditable="true"]')
            if e.is_displayed()
        ]
        print(f"LOGIN_BUTTON_VISIBLE: {login_visible}")
        print(f"VISIBLE_TEXTAREA: {len(textareas)}")
        print(f"VISIBLE_CONTENTEDITABLE: {len(editables)}")
    finally:
        driver.quit()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
