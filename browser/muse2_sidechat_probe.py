#!/usr/bin/env python3
"""Probe pembuatan side chat di muse.ai (headless, TANPA mengirim pesan).

Klik tombol 'New side chat', screenshot, lalu laporkan URL,
jumlah kotak pesan, dan tombol yang terlihat (label saja).
"""

import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

PROFILE = Path.home() / ".config/mozilla/firefox/zhiB9FuR.Profile 1"
SHOT = Path("/tmp/opencode/sidechat-create.png")


def clean(url):
    return url.split("?", 1)[0].split("#", 1)[0]


def main():
    opts = Options()
    opts.binary_location = "/usr/bin/firefox"
    opts.profile = str(PROFILE)
    opts.add_argument("--headless")
    opts.add_argument("--width=1280")
    opts.add_argument("--height=900")
    driver = webdriver.Firefox(service=Service(), options=opts)
    try:
        driver.get("https://muse.ai/")
        WebDriverWait(driver, 30).until(
            lambda d: d.execute_script("return document.readyState") == "complete"
        )
        time.sleep(3)
        print(f"SEBELUM URL={clean(driver.current_url)}")

        btns = driver.find_elements(
            By.CSS_SELECTOR, "button[aria-label='New side chat']"
        )
        vis = [b for b in btns if b.is_displayed()]
        print(f"TOMBOL_NEW_SIDE_CHAT: {len(vis)}")
        if not vis:
            driver.save_screenshot(str(SHOT))
            print(f"SCREENSHOT: {SHOT}")
            return 1
        vis[0].click()
        time.sleep(3)
        driver.save_screenshot(str(SHOT))
        print(f"SESUDAH URL={clean(driver.current_url)} TITLE={driver.title!r}")
        print(f"SCREENSHOT: {SHOT}")

        tas = [
            e for e in driver.find_elements(By.CSS_SELECTOR, "textarea")
            if e.is_displayed()
        ]
        print(f"TEXTAREA_VISIBLE: {len(tas)}")
        for t in tas:
            print(
                "TEXTAREA:"
                f" aria={t.get_attribute('aria-label')!r}"
                f" placeholder={t.get_attribute('placeholder')!r}"
                f" class={str(t.get_attribute('class') or '')[:70]!r}"
            )
        return 0
    finally:
        driver.quit()


if __name__ == "__main__":
    raise SystemExit(main())
