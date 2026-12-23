#!/usr/bin/env python3
"""Probe rute chat baru di muse.ai (headless, tanpa mengirim pesan).

Mencoba kandidat URL new-chat dan mendata tombol (label/posisi saja,
tanpa isi chat) seperti tombol di dekat daftar Side chats.
Screenshot disimpan ke /tmp/opencode/route-<nama>.png.
"""

import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

PROFILE = Path.home() / ".config/mozilla/firefox/zhiB9FuR.Profile 1"
ROUTES = ["/new", "/chat/new", "/chats/new", "/chat", "/"]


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
        for route in ROUTES:
            name = route.strip("/").replace("/", "_") or "root"
            try:
                driver.get(f"https://muse.ai{route}")
                WebDriverWait(driver, 20).until(
                    lambda d: d.execute_script("return document.readyState") == "complete"
                )
                time.sleep(2)
                tas = [
                    e for e in driver.find_elements(By.CSS_SELECTOR, "textarea")
                    if e.is_displayed()
                ]
                shot = Path(f"/tmp/opencode/route-{name}.png")
                driver.save_screenshot(str(shot))
                print(
                    f"ROUTE {route} -> URL={clean(driver.current_url)} "
                    f"title={driver.title!r} textarea={len(tas)} shot={shot.name}"
                )
            except Exception as exc:
                print(f"ROUTE {route} GAGAL: {type(exc).__name__}: {str(exc)[:120]}")

        # Data tombol di dekat daftar Side chats (label + posisi saja).
        driver.get("https://muse.ai/")
        time.sleep(3)
        rows = driver.execute_script(
            """
            const els = [...document.querySelectorAll('button, [role="button"]')];
            return els.slice(0, 160).map((e, i) => {
              const r = e.getBoundingClientRect();
              return {
                i,
                aria: e.getAttribute('aria-label') || '',
                title: e.getAttribute('title') || '',
                x: Math.round(r.x), y: Math.round(r.y),
                w: Math.round(r.width), h: Math.round(r.height),
                vis: r.width > 0 && r.height > 0
              };
            }).filter(r => r.vis);
            """
        )
        for r in rows:
            print(
                f"BTN i={r['i']} aria={r['aria']!r} title={r['title']!r} "
                f"pos=({r['x']},{r['y']}) size={r['w']}x{r['h']}"
            )
    finally:
        driver.quit()


if __name__ == "__main__":
    main()
