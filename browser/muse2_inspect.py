#!/usr/bin/env python3
"""Inspeksi struktur DOM chat muse.ai via profile muse 2 (headless).

Hanya mencetak nama selector, jumlah elemen, atribut kelas,
dan panjang teks — TANPA isi pesan.
"""

import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

PROFILE = Path.home() / ".config/mozilla/firefox/zhiB9FuR.Profile 1"

JS = """
const sels = [
  '[data-testid*="message" i]',
  '[data-message-author-role]',
  'article',
  '[class*="prose"]',
  '[class*="markdown"]',
  '[class*="message"]'
];
const out = [];
for (const s of sels) {
  const els = [...document.querySelectorAll(s)];
  const vis = els.filter(e => e.getBoundingClientRect().height > 0);
  const last = vis[vis.length - 1];
  out.push({
    sel: s,
    total: els.length,
    visible: vis.length,
    lastTag: last ? last.tagName : '',
    lastClass: last ? String(last.className).slice(0, 90) : '',
    lastLen: last ? (last.innerText || '').length : 0,
    lastTestId: last ? String(last.getAttribute('data-testid') || '') : '',
    lastRole: last ? String(last.getAttribute('data-message-author-role') || '') : ''
  });
}
// Elemen yang mengandung teks prompt job terakhir: rantai kelas ancestor-nya.
let chain = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
let node;
while ((node = walker.nextNode())) {
  if ((node.textContent || '').includes('Kamu menerima pertanyaan')) {
    let el = node.parentElement;
    for (let i = 0; i < 6 && el; i++) {
      chain.push(el.tagName + '.' + String(el.className).slice(0, 70));
      el = el.parentElement;
    }
    break;
  }
}
return {selectors: out, promptChain: chain};
"""


def main():
    opts = Options()
    opts.binary_location = "/usr/bin/firefox"
    opts.profile = str(PROFILE)
    opts.add_argument("--headless")
    opts.add_argument("--width=1280")
    opts.add_argument("--height=900")
    driver = webdriver.Firefox(service=Service(), options=opts)
    try:
        driver.get("https://muse.ai")
        time.sleep(4)
        res = driver.execute_script(JS)
        for row in res.get("selectors", []):
            print(
                f"SEL {row['sel']!r} total={row['total']} visible={row['visible']} "
                f"lastTag={row['lastTag']} lastLen={row['lastLen']} "
                f"testid={row['lastTestId']!r} role={row['lastRole']!r} "
                f"class={row['lastClass']!r}"
            )
        print("PROMPT_CHAIN:")
        for c in res.get("promptChain", []):
            print("  ", c)
    finally:
        driver.quit()


if __name__ == "__main__":
    main()
