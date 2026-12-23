#!/usr/bin/env python3
"""Cek dan nyalakan ulang VPN ekstensi di profile worker (headless).

Pakai (di server/kotak):
  cd ~/wa-muse-bridge
  BROWSER_ENGINE=chrome CHROME_BIN=/usr/bin/chromium \
    .venv-browser/bin/python browser/vpn_check.py

Profile diambil dari BROWSER_PROFILE (default ~/.config/chromium).
Pastikan bot sedang berhenti: satu profile hanya bisa dipakai satu proses.
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from selenium import webdriver  # noqa: E402
from selenium.webdriver.chrome.service import Service  # noqa: E402

from muse2_worker import make_options, vpn_ensure  # noqa: E402


def main():
    profile = os.environ.get(
        "BROWSER_PROFILE", str(Path.home() / ".config/chromium")
    )
    driver = webdriver.Chrome(
        service=Service(), options=make_options(profile, headless=True)
    )
    try:
        status = vpn_ensure(driver)
        print(f"status VPN: {status}")
        return 0 if status == "connected" else 1
    finally:
        driver.quit()


if __name__ == "__main__":
    raise SystemExit(main())
