#!/usr/bin/env python3
"""Browser standby persisten tapi ringan untuk bridge WA (BRAIN=browser).

Satu proses Python daemon menerima job lewat stdin (JSON per baris).
Browser Firefox headless dibuka sekali saat start, dipakai berurutan,
lalu OTOMATIS DITUTUP bila idle melewati --idle-timeout detik
(0 = tidak pernah ditutup). Job berikutnya membuka browser lagi.
Tujuannya: saat tidak ada perintah, sistem ringan (tidak ada Firefox).

Protocol:
  in : {"id","file","prompt_file","output","screenshot","timeout","attach"}
  out: {"ready": true} | {"idle": true} | {"id","status","output_chars"|"error"}
Log manusiawi ke stderr. Stdin tertutup (bot mati) -> worker berhenti.
"""

import argparse
import base64
import glob
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.service import Service

from muse2_worker import (
    BROWSER_ENGINE,
    attach_file,
    make_options,
    reply_after_prompt,
    send_prompt,
    stop_visible,
    vpn_ensure,
    wait_box,
)

try:
    from selenium.webdriver.chrome.service import Service as ChromeService
except Exception:
    ChromeService = None


def emit(obj):
    print(json.dumps(obj), flush=True)


def launch_driver(profile):
    # Bersihkan sisa proses browser yang memegang lock profile dan file
    # unduhan lama sebelum membuka Chromium baru.
    cleanup_stale_browser(profile)
    clear_download_dir()
    opts = make_options(profile, headless=True)  # layar virtual
    if BROWSER_ENGINE == "chrome":
        driver = webdriver.Chrome(service=ChromeService(), options=opts)
    else:
        # Pangkas beban memori/disk Firefox sebisa mungkin tanpa mengganggu sesi.
        for pref, val in [
            ("browser.cache.disk.enable", False),
            ("network.prefetch-next", False),
            ("network.predictor.enabled", False),
            ("browser.sessionstore.max_tabs_undo", 0),
        ]:
            try:
                opts.set_preference(pref, val)
            except Exception:
                pass
        driver = webdriver.Firefox(service=Service(), options=opts)
    try:
        driver.set_page_load_timeout(90)
        last_exc = None
        for attempt in range(2):
            try:
                driver.get("https://muse.ai")
                time.sleep(2)
                wait_box(driver, timeout=60)
                last_exc = None
                break
            except Exception as exc:
                last_exc = exc
                if attempt == 0:
                    print(
                        "[browser] halaman muse.ai lambat, coba muat ulang...",
                        file=sys.stderr,
                    )
                    time.sleep(3)
        if last_exc is not None:
            raise last_exc
        # VPN dicek tiap browser dibuka: setelah reboot/cold start, VPN
        # ekstensi bisa mati; coba nyalakan ulang otomatis.
        vpn = vpn_ensure(driver)
        print(f"[browser] status VPN: {vpn}", file=sys.stderr)
        driver.get("https://muse.ai")
        time.sleep(1)
    except Exception:
        try:
            driver.quit()
        except Exception:
            pass
        raise
    return driver


def clear_download_dir():
    """Kosongkan folder unduhan sementara (dedicated untuk bridge ini)."""
    try:
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        for p in DOWNLOAD_DIR.iterdir():
            try:
                if p.is_file():
                    p.unlink()
            except OSError:
                pass
    except OSError:
        pass


def cleanup_stale_browser(profile):
    """Matikan sisa browser headless yang masih memakai profile ini.

    Bila daemon sebelumnya di-kill paksa saat browser terbuka, proses Chrome
    yatim bisa memegang lock profile sehingga pembukaan berikutnya gagal.
    Hanya proses dengan --headless + --user-data-dir=<profile> yang disentuh.
    """
    if BROWSER_ENGINE != "chrome":
        return
    target = f"--user-data-dir={profile}"
    killed = []
    try:
        pids = [p for p in os.listdir("/proc") if p.isdigit()]
    except OSError:
        return
    for pid in pids:
        if int(pid) == os.getpid():
            continue
        try:
            raw = Path(f"/proc/{pid}/cmdline").read_bytes()
        except OSError:
            continue
        args = [a for a in raw.decode("utf-8", "ignore").split("\x00") if a]
        if (
            target in args
            and "--headless" in " ".join(args).lower()
            and any("chrom" in a.lower() for a in args[:2])
        ):
            try:
                os.kill(int(pid), signal.SIGTERM)
                killed.append(int(pid))
            except OSError:
                pass
    if killed:
        # Tunggu proses benar-benar keluar sebelum Chromium baru membuka
        # profile yang sama (lock profile masih dipegang proses lama).
        deadline = time.time() + 5
        while time.time() < deadline:
            if not any(Path(f"/proc/{p}").exists() for p in killed):
                break
            time.sleep(0.2)
        for p in killed:
            if Path(f"/proc/{p}").exists():
                try:
                    os.kill(p, signal.SIGKILL)
                except OSError:
                    pass
        for name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
            try:
                (Path(profile) / name).unlink()
            except OSError:
                pass
        print(
            f"[browser] {len(killed)} proses Chromium headless sisa dimatikan",
            file=sys.stderr,
        )


def clean_stale_mozprofiles(max_age_minutes=60):
    """Hapus profile sementara Firefox (/tmp/rust_mozprofile*) yang sudah lama.

    geckodriver membuat profile temp per peluncuran; bila proses dihentikan
    paksa, folder itu tertinggal dan memenuhi tmpfs. Hanya folder yang tidak
    disentuh selama max_age_minutes jam yang dihapus, agar tidak mengganggu
    sesi lain yang sedang berjalan.
    """
    cutoff = time.time() - max_age_minutes * 60
    removed = 0
    for path in glob.glob("/tmp/rust_mozprofile*"):
        try:
            if os.path.getmtime(path) < cutoff:
                shutil.rmtree(path, ignore_errors=True)
                removed += 1
        except OSError:
            pass
    if removed:
        print(f"[browser] {removed} profile Firefox sementara dibersihkan", file=sys.stderr)


def close_driver(driver):
    """Tutup browser DAN bersihkan proses Firefox headless yang tertinggal."""
    if driver is None:
        return
    try:
        driver.quit()
    except Exception:
        pass
    # Selenium kadang menyisakan Firefox headless (profile temp /tmp/rust_mozprofile*).
    if BROWSER_ENGINE != "chrome":
        try:
            subprocess.run(
                ["pkill", "-f", r"firefox.*--headless.*rust_mozprofile"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
            )
        except Exception:
            pass


THREAD_NEW = "https://muse.ai/thread/new"
DOWNLOAD_DIR = Path(
    os.environ.get("MUSE_DOWNLOAD_DIR", "/tmp/muse-downloads")
)
FILE_EXT_RE = r"\.(pdf|docx?|txt|md|csv|xlsx?|pptx?|json|zip|png|jpe?g|mp4|wav|mp3)\b"
# Kartu lampiran Muse kadang hanya menampilkan label jenis, tanpa nama ber-ekstensi.
FILE_LABEL_RE = r"\b(PDF|TXT|DOCX?|XLSX?|PPTX?|MD|CSV|JSON|ZIP|PNG|JPE?G|MP4|WAV|MP3)\b"


def mark_old_cards(driver):
    """Tandai semua kartu/gambar yang sudah ada, agar isi jawaban baru mudah dikenali."""
    try:
        driver.execute_script(
            """
            document.querySelectorAll('[role="button"], img')
              .forEach(e => e.setAttribute('data-bridge-old', '1'));
            // Preview lampiran pengguna bisa muncul/berubah setelah upload;
            // simpan src lamanya supaya tidak ikut terbaca sebagai gambar jawaban.
            window.__bridgeOldImgs = new Set(
              [...document.querySelectorAll('img')].map(e => e.currentSrc || e.src || '')
            );
            """
        )
    except Exception:
        pass


# Cari bubble prompt TERAKHIR di halaman (job ini) lalu tandai elemen yang
# berada SESUDAH-nya. Ini mencegah gambar lama yang baru lazy-load setelah
# prompt dikirim (atau gambar dari job sebelumnya yang terlambat muncul)
# terbaca sebagai lampiran jawaban baru.
PROMPT_AFTER_JS = """
const head = arguments[0] || "";
let promptEl = null;
if (head) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if ((node.textContent || "").includes(head)) promptEl = node.parentElement;
  }
}
const isAfter = (el) => !promptEl ||
  Boolean(promptEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
"""

NEW_IMAGES_JS = PROMPT_AFTER_JS + """
return [...document.querySelectorAll("img")]
  .filter(e => e.offsetHeight > 0
    && isAfter(e)
    && !e.hasAttribute("data-bridge-old")
    && !(window.__bridgeOldImgs && window.__bridgeOldImgs.has(e.currentSrc || e.src || ""))
    && (e.naturalWidth || e.width) >= 100
    && /^(blob:|data:)/.test(e.currentSrc || e.src || ""));
"""

NEW_CARDS_JS = PROMPT_AFTER_JS + """
const extRe = new RegExp(arguments[1], "i");
const labelRe = new RegExp(arguments[2], "i");
return [...document.querySelectorAll('[role="button"]')]
  .filter(e => e.offsetHeight > 0
    && isAfter(e)
    && !e.hasAttribute('data-bridge-old')
    && (extRe.test(e.innerText || "") || labelRe.test(e.innerText || "")));
"""


def _prompt_head(prompt_text):
    return (prompt_text or "").strip()[:60]


def count_new_images(driver, prompt_text=""):
    try:
        return len(
            driver.execute_script(NEW_IMAGES_JS, _prompt_head(prompt_text)) or []
        )
    except Exception:
        return 0


def count_new_cards(driver, prompt_text=""):
    try:
        return len(
            driver.execute_script(
                NEW_CARDS_JS,
                _prompt_head(prompt_text),
                FILE_EXT_RE,
                FILE_LABEL_RE,
            )
            or []
        )
    except Exception:
        return 0


def _close_generated_viewer(driver):
    """Tutup viewer gambar Muse (tombol Close di kiri atas) bila terbuka.

    Klik JS kadang baru berefek setelah animasi tutup selesai, jadi tunggu
    sampai tombol Close benar-benar hilang; fallback klik WebDriver + Escape.
    """
    close_js = """
    for (const b of document.querySelectorAll('button[aria-label="Close"]')) {
      const r = b.getBoundingClientRect();
      if ((b.offsetWidth || b.offsetHeight) > 0
          && r.top >= 0 && r.top < 110 && r.left >= 0 && r.left < 110) {
        b.setAttribute('data-bridge-close-modal', '1');
        return true;
      }
    }
    return false;
    """
    visible_js = """
    for (const b of document.querySelectorAll('button[aria-label="Close"]')) {
      const r = b.getBoundingClientRect();
      if ((b.offsetWidth || b.offsetHeight) > 0
          && r.top >= 0 && r.top < 110 && r.left >= 0 && r.left < 110) {
        return true;
      }
    }
    return false;
    """
    try:
        for _ in range(3):
            if not driver.execute_script(visible_js):
                return
            try:
                driver.execute_script(close_js)
                marked = driver.execute_script(
                    "return !!document.querySelector("
                    "'button[data-bridge-close-modal]');"
                )
                if marked:
                    driver.execute_script(
                        "const b = document.querySelector("
                        "'button[data-bridge-close-modal]');"
                        " b.click();"
                        " b.removeAttribute('data-bridge-close-modal');"
                    )
            except Exception:
                pass
            for _ in range(8):
                time.sleep(0.25)
                try:
                    if not driver.execute_script(visible_js):
                        return
                except Exception:
                    return
            # Belum hilang: coba klik WebDriver asli pada tombol yang ditandai.
            try:
                driver.execute_script(close_js)
                el = driver.find_element(
                    By.CSS_SELECTOR, "button[data-bridge-close-modal]"
                )
                el.click()
                driver.execute_script(
                    "const b = document.querySelector("
                    "'button[data-bridge-close-modal]');"
                    " if (b) b.removeAttribute('data-bridge-close-modal');"
                )
            except Exception:
                pass
            try:
                driver.execute_script(
                    "document.body.dispatchEvent(new KeyboardEvent("
                    "'keydown', {key: 'Escape', bubbles: true}));"
                )
            except Exception:
                pass
            time.sleep(0.4)
    except Exception:
        pass


def _save_generated_image(driver, job_id, idx):
    """Unduh gambar hasil generate lewat viewer -> More options -> Save.

    Pratinjau di bubble chat hanya ±498 px (blob). Menu Save menyimpan file
    aslinya (mis. WebP 1408x1760) ke folder unduhan. Mengembalikan
    (bytes, ext) atau None bila gagal.
    """
    opened = False
    try:
        clicked = driver.execute_script(
            """
            const img = document.querySelector(
              'img[data-bridge-new-img="' + arguments[0] + '"]'
            );
            if (!img) return false;
            const btn = img.closest('button');
            if (!btn) return false;
            btn.scrollIntoView({block: 'center'});
            btn.click();
            return true;
            """,
            idx,
        )
        if not clicked:
            return None
        opened = True
        # Tunggu viewer terbuka, lalu tandai tombol More options kanan atas.
        tagged = False
        for _ in range(30):
            time.sleep(0.2)
            tagged = bool(
                driver.execute_script(
                    """
                    document.querySelectorAll('[data-bridge-modal-more]')
                      .forEach(x => x.removeAttribute('data-bridge-modal-more'));
                    for (const b of document.querySelectorAll(
                      'button[aria-label="More options"]'
                    )) {
                      const r = b.getBoundingClientRect();
                      if ((b.offsetWidth || b.offsetHeight) > 0
                          && r.top >= 0 && r.top < 110 && r.left > 900) {
                        b.setAttribute('data-bridge-modal-more', '1');
                        return true;
                      }
                    }
                    return false;
                    """
                )
            )
            if tagged:
                break
        if not tagged:
            return None
        # Menu ini butuh klik WebDriver asli; .click() JS tidak membukanya.
        more = driver.find_element(
            By.CSS_SELECTOR, "button[data-bridge-modal-more]"
        )
        more.click()
        save_item = None
        for _ in range(25):
            time.sleep(0.2)
            for el in driver.find_elements(
                By.XPATH, "//*[@role='menuitem' and normalize-space(.)='Save']"
            ):
                try:
                    if el.is_displayed():
                        save_item = el
                        break
                except Exception:
                    continue
            if save_item:
                break
        if save_item is None:
            return None
        clear_download_dir()
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        save_item.click()
        downloaded = None
        for _ in range(60):
            time.sleep(0.5)
            try:
                fresh = [
                    f
                    for f in DOWNLOAD_DIR.glob("*")
                    if f.is_file()
                    and not f.name.endswith(".crdownload")
                    and not f.name.endswith(".part")
                    and f.stat().st_size > 128
                ]
            except OSError:
                fresh = []
            if fresh:
                fresh.sort(key=lambda p: p.stat().st_mtime, reverse=True)
                downloaded = fresh[0]
                break
        if downloaded is None:
            return None
        raw = downloaded.read_bytes()
        ext = downloaded.suffix.lstrip(".").lower() or "webp"
        ext = {"jpeg": "jpg"}.get(ext, ext)
        if not re.fullmatch(r"[a-z0-9]{2,5}", ext):
            ext = "webp"
        try:
            downloaded.unlink()
        except OSError:
            pass
        print(
            f"[job {job_id}] gambar HD disimpan via menu Save ({len(raw)} bytes)",
            file=sys.stderr,
        )
        return raw, ext
    except Exception as exc:
        print(
            f"[job {job_id}] gagal Save gambar HD: {type(exc).__name__}",
            file=sys.stderr,
        )
        return None
    finally:
        if opened:
            _close_generated_viewer(driver)


def collect_attachments(driver, job_id, output, reply_text="", prompt_text=""):
    """Unduh lampiran file dari jawaban Muse (kartu -> '...' -> Download).

    Hanya kartu/gambar SETELAH bubble prompt terakhir yang dianggap lampiran
    jawaban. File hasil unduhan disalin ke <out job>/attachments/.
    """
    import re
    import shutil

    head = _prompt_head(prompt_text)

    # Hanya kartu BARU (setelah prompt job ini) yang diunduh.
    cards = driver.execute_script(
        NEW_CARDS_JS, head, FILE_EXT_RE, FILE_LABEL_RE
    ) or []

    saved = []

    # Gambar hasil generate Muse tampil di bubble terpisah (blob:/data:),
    # bukan di dalam kartu file. Pratinjau di DOM hanya ±498 px; untuk
    # gambar baru ambil file HD lewat viewer Muse (More options -> Save),
    # dan pakai blob sebagai fallback bila menu Save gagal.
    entries = []
    try:
        entries = driver.execute_script(
            PROMPT_AFTER_JS
            + """
            const seen = new Set();
            const els = [];
            for (const e of document.querySelectorAll("img")) {
              if (!(e.offsetHeight > 0
                && isAfter(e)
                && !e.hasAttribute("data-bridge-old")
                && !(window.__bridgeOldImgs && window.__bridgeOldImgs.has(e.currentSrc || e.src || ""))
                && (e.naturalWidth || e.width) >= 100
                && /^(blob:|data:)/.test(e.currentSrc || e.src || ""))) continue;
              const src = e.currentSrc || e.src || "";
              if (seen.has(src)) continue;
              seen.add(src);
              els.push(e);
            }
            document.querySelectorAll("[data-bridge-new-img]")
              .forEach(e => e.removeAttribute("data-bridge-new-img"));
            const picked = els.slice(0, 6);
            picked.forEach((e, i) => e.setAttribute("data-bridge-new-img", String(i)));
            return picked.map((e, i) => {
              const btn = e.closest("button");
              return {
                idx: i,
                open: Boolean(btn && /^open generated image/i.test(
                  btn.getAttribute("aria-label") || ""
                )),
              };
            });
            """,
            head,
        ) or []
    except Exception:
        entries = []

    dest_dir = output.parent / "attachments"
    img_num = 0
    for entry in entries:
        idx = entry.get("idx", 0)
        raw = None
        ext = ""
        if entry.get("open"):
            try:
                hd = _save_generated_image(driver, job_id, idx)
                if hd:
                    raw, ext = hd
            except Exception as exc:
                print(
                    f"[job {job_id}] gagal simpan gambar HD: {type(exc).__name__}",
                    file=sys.stderr,
                )
        if raw is None:
            # Fallback: ambil pratinjau blob dari DOM bila Save gagal.
            try:
                img = driver.execute_async_script(
                    """
                    const done = arguments[arguments.length - 1];
                    const idx = arguments[0];
                    const img = document.querySelector(
                      'img[data-bridge-new-img="' + idx + '"]'
                    );
                    if (!img) { done(null); return; }
                    const u = img.currentSrc || img.src || "";
                    fetch(u).then(r => r.blob()).then(async b => {
                      const data = await new Promise(res => {
                        const fr = new FileReader();
                        fr.onload = () => res(fr.result);
                        fr.onerror = () => res("");
                        fr.readAsDataURL(b);
                      });
                      done({mime: b.type, data});
                    }).catch(() => done(null));
                    """,
                    idx,
                )
            except Exception:
                img = None
            if img:
                data = img.get("data") or ""
                if "," in data:
                    raw = base64.b64decode(data.split(",", 1)[1])
                    mime = img.get("mime") or "image/png"
                    ext = mime.split("/")[-1].lower()
                    ext = {"jpeg": "jpg", "pjpeg": "jpg"}.get(ext, ext)
                    if not re.fullmatch(r"[a-z0-9]{2,5}", ext):
                        ext = "png"
        if raw is None:
            continue
        try:
            img_num += 1
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / f"gambar-{img_num}.{ext}"
            dest.write_bytes(raw)
            saved.append(str(dest))
            print(
                f"[job {job_id}] gambar diunduh: {dest.name} ({len(raw)} bytes)",
                file=sys.stderr,
            )
        except Exception:
            continue

    if not cards:
        return saved

    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    for card in cards:
        try:
            before = set(DOWNLOAD_DIR.glob("*"))
            card.click()
            time.sleep(2)
            more = [
                b
                for b in driver.find_elements(By.TAG_NAME, "button")
                if b.is_displayed()
                and "more options"
                in ((b.get_attribute("aria-label") or "").lower())
            ]
            if not more:
                continue
            more[-1].click()
            time.sleep(1)
            item = None
            for el in driver.find_elements(By.XPATH, "//*[normalize-space(text())='Download']"):
                try:
                    if el.is_displayed():
                        item = el
                        break
                except Exception:
                    continue
            if item is None:
                continue
            item.click()
            new_file = None
            for _ in range(60):
                time.sleep(0.5)
                fresh = [
                    f
                    for f in set(DOWNLOAD_DIR.glob("*")) - before
                    if not f.name.endswith(".crdownload") and f.is_file()
                ]
                if fresh:
                    new_file = fresh[0]
                    break
            if new_file:
                dest_dir = output.parent / "attachments"
                dest_dir.mkdir(parents=True, exist_ok=True)
                dest = dest_dir / new_file.name
                n = 2
                while dest.exists():
                    dest = dest_dir / f"{new_file.stem}-{n}{new_file.suffix}"
                    n += 1
                shutil.copy2(new_file, dest)
                saved.append(str(dest))
                print(
                    f"[job {job_id}] lampiran diunduh: {new_file.name}",
                    file=sys.stderr,
                )
                try:
                    new_file.unlink()
                except OSError:
                    pass
            # Tutup panel preview sebelum kartu berikutnya.
            for b in driver.find_elements(By.TAG_NAME, "button"):
                try:
                    if b.is_displayed() and "close panel" in (
                        (b.get_attribute("aria-label") or "").lower()
                    ):
                        b.click()
                        break
                except Exception:
                    continue
        except Exception as exc:
            print(
                f"[job {job_id}] gagal unduh lampiran: {type(exc).__name__}",
                file=sys.stderr,
            )
            continue
    return saved


def page_error(driver):
    """True bila aplikasi muse.ai menampilkan halaman error."""
    try:
        body = driver.find_element(By.TAG_NAME, "body").text or ""
    except Exception:
        return False
    return "Something went wrong" in body


SCHEDULED_CARDS_JS = """
const NL = String.fromCharCode(10);
const all = [...document.querySelectorAll('div,article,section')];
const cands = all.filter(e => {
  const t = e.innerText || '';
  return t.includes('Scheduled task') && t.includes('View scheduled task') && t.length < 3000;
});
cands.sort((a, b) => (a.innerText.length - b.innerText.length));
const picked = [];
for (const c of cands) {
  if (picked.some(p => p.contains(c) || c.contains(p))) continue;
  picked.push(c);
}
picked.sort((a, b) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1
);
const prose = [...document.querySelectorAll('[data-testid*="message" i], [class*="markdown"], .prose, article')];
const occ = {};
const results = [];
for (const card of picked) {
  const rawText = card.innerText || '';
  const lines = rawText.split(NL).map(x => x.trim()).filter(Boolean);
  const raw = lines.join(' ');
  const title = lines[0] || '';
  const desc = lines[2] || '';
  let following = '';
  for (const e of prose) {
    if (!(card.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    if (!(e.offsetWidth || e.offsetHeight)) continue;
    const t = (e.innerText || '').trim();
    if (!t || t.includes('Scheduled task')) continue;
    if (t === title || t === desc) continue;
    following = t;
    break;
  }
  let ackText = '';
  for (const e of prose) {
    if (!(e.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    const t = (e.innerText || '').trim();
    if (/ingat/i.test(t)) ackText = t.slice(0, 200);
  }
  let candidate = '';
  for (const line of lines) {
    if (line.startsWith('Mengirim pengingat:')) {
      candidate = line.slice('Mengirim pengingat:'.length).trim();
      const vi = candidate.indexOf('View scheduled task');
      if (vi >= 0) candidate = candidate.slice(0, vi).trim();
      break;
    }
  }
  let fired = false;
  if (candidate) {
    fired = Boolean(following);
  } else if (following) {
    candidate = following;
    fired = true;
  }
  const occKey = candidate || title;
  occ[occKey] = (occ[occKey] || 0) + 1;
  results.push({
    message: fired ? candidate : '',
    pendingMessage: fired ? '' : candidate,
    pending: !fired,
    occ: occ[occKey],
    title,
    desc,
    ackText,
    raw: raw.slice(0, 300),
  });
}
return results;
"""


OPTIMIZE_JS = """
if (document.getElementById('relay-optim-style')) return;
const st = document.createElement('style');
st.id = 'relay-optim-style';
st.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
(document.head || document.documentElement).appendChild(st);
"""


def inject_optimizations(driver):
    """Matikan animasi/transisi halaman (load/render lebih ringan)."""
    try:
        driver.execute_script(OPTIMIZE_JS)
    except Exception:
        pass


SCROLL_UP_JS = """
const bubble = document.querySelector('[class*="markdown"], .prose, article');
let el = bubble;
while (el && el !== document.body) {
  let handled = false;
  try {
    const cs = getComputedStyle(el);
    if (el.scrollHeight > el.clientHeight + 50 && (cs.overflowY === 'auto' || cs.overflowY === 'scroll')) {
      handled = true;
    }
  } catch (e) { /* abaikan */ }
  if (handled) break;
  el = el.parentElement;
}
if (!el || el === document.body) return null;
el.scrollTop = Math.max(0, el.scrollTop - el.clientHeight * 0.85);
return {top: el.scrollTop, max: el.scrollHeight - el.clientHeight};
"""

SCROLL_BOTTOM_JS = """
const bubble = document.querySelector('[class*="markdown"], .prose, article');
let el = bubble;
while (el && el !== document.body) {
  let handled = false;
  try {
    const cs = getComputedStyle(el);
    if (el.scrollHeight > el.clientHeight + 50 && (cs.overflowY === 'auto' || cs.overflowY === 'scroll')) {
      handled = true;
    }
  } catch (e) { /* abaikan */ }
  if (handled) break;
  el = el.parentElement;
}
if (!el || el === document.body) return null;
el.scrollTop = el.scrollHeight;
return el.scrollTop;
"""

LAST_BUBBLES_JS = """
const els = [...document.querySelectorAll('[data-testid*="message" i], [class*="markdown"], .prose, article')]
  .filter(e => (e.offsetWidth || e.offsetHeight) > 0)
  .map(e => (e.innerText || '').trim())
  .filter(Boolean);
const dedup = [];
for (const t of els) {
  if (!dedup.length || dedup[dedup.length - 1] !== t) dedup.push(t);
}
return dedup.slice(-3);
"""


def _scroll_harvest(driver):
    """Scroll thread ke atas bertahap agar kartu lama yang jauh
    ter-render virtualisasi, lalu kembali ke bawah."""
    for _ in range(28):
        try:
            pos = driver.execute_script(SCROLL_UP_JS)
        except Exception:
            return
        if not pos or pos.get("top", 1) <= 0:
            break
        time.sleep(0.45)
    time.sleep(0.8)
    try:
        driver.execute_script(SCROLL_BOTTOM_JS)
    except Exception:
        pass
    time.sleep(0.8)


AVATAR_TAG_JS = """
const els = [...document.querySelectorAll('div')].filter(
  e => (e.getAttribute('aria-label') || '').trim().toLowerCase().includes('muse')
);
const cands = els
  .map(e => ({e, r: e.getBoundingClientRect()}))
  .filter(x => x.r.width >= 40 && x.r.height >= 40 && x.r.top < 200 && x.r.left > innerWidth * 0.4);
if (!cands.length) return false;
cands.sort((a, b) => (b.r.width * b.r.height) - (a.r.width * a.r.height));
cands[0].e.setAttribute('data-relay-avatar', '1');
return true;
"""

SEEALL_TAG_JS = """
const leaf = [...document.querySelectorAll('*')].filter(
  e => e.children.length === 0 && (e.innerText || '').trim() === 'See all scheduled tasks'
)[0];
if (!leaf) return false;
let p = leaf;
for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
  if (p.tagName === 'BUTTON' || p.tagName === 'A' || p.getAttribute('role') === 'button') {
    p.setAttribute('data-relay-seeall', '1');
    return true;
  }
}
leaf.setAttribute('data-relay-seeall', '1');
return true;
"""

SCHEDULED_ROWS_JS = """
const NL = String.fromCharCode(10);
const heading = [...document.querySelectorAll('*')].filter(
  e => e.children.length === 0 && (e.innerText || '').trim() === 'Scheduled tasks'
)[0];
if (!heading) return [];
let modal = heading;
for (let i = 0; i < 6 && modal; i++) {
  modal = modal.parentElement;
  if (modal && (modal.innerText || '').includes('in ')) break;
}
if (!modal) return [];
const rows = [...modal.querySelectorAll('button,[role=button],li')].filter(
  e => /in \\d+/.test(e.innerText || '')
);
rows.forEach((e, i) => e.setAttribute('data-relay-taskrow', String(i)));
return rows.map((e, i) => {
  const lines = (e.innerText || '').split(NL).map(x => x.trim()).filter(Boolean);
  return {idx: i, title: lines[0] || '', timeText: lines[1] || '', cadenceText: lines[2] || '', html: e.outerHTML.slice(0, 2000)};
});
"""

DETAIL_TEXT_JS = """
const cands = [...document.querySelectorAll('*')].filter(e => {
  const t = (e.innerText || '').trim();
  return t === 'Run history' || t === 'Has not run yet';
});
if (!cands.length) return '';
cands.sort((a, b) => (a.innerText.length - b.innerText.length));
let p = cands[0];
let best = '';
for (let i = 0; i < 12 && p; i++, p = p.parentElement) {
  const t = p.innerText || '';
  if (t.length > 6000) break;
  best = t;
  if (t.includes('Edit in chat') || t.includes('Run now')) return t.slice(0, 4000);
}
return best.slice(0, 4000);
"""

EDIT_TAG_JS = """
const leaf = [...document.querySelectorAll('*')].filter(
  e => e.children.length === 0 && (e.innerText || '').trim() === 'Edit in chat'
)[0];
if (!leaf) return false;
let p = leaf;
for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
  if (p.tagName === 'BUTTON' || p.tagName === 'A' || p.getAttribute('role') === 'button') {
    p.setAttribute('data-relay-edit', '1');
    return true;
  }
}
leaf.setAttribute('data-relay-edit', '1');
return true;
"""

_SEELALL_CACHE = {}


def _click_tagged(driver, selector):
    """Klik elemen bertanda; coba WebDriver dulu, fallback klik JS."""
    el = driver.find_element(By.CSS_SELECTOR, selector)
    try:
        driver.execute_script(
            "arguments[0].scrollIntoView({block: 'center'});", el
        )
        time.sleep(0.3)
    except Exception:
        pass
    try:
        el.click()
    except Exception:
        driver.execute_script("arguments[0].click();", el)


def poll_scheduled_tasks(driver, thread_url):
    """Baca daftar tugas terjadwal aktif dari panel 'See all scheduled tasks'.

    Membuka panel via avatar Muse di thread mana pun, lalu modal daftar
    semua tugas aktif akun. Untuk satu tugas yang belum pernah diproses,
    klik barisnya (baca modal detail) lalu 'Edit in chat' untuk
    mengetahui thread asal tugas itu. Mengembalikan {tasks: [...]}.
    """
    driver.get(thread_url)
    m = re.search(r"/thread/([0-9a-fA-F-]{36})", thread_url or "")
    if m:
        tid = m.group(1)
        for _ in range(40):
            if tid in (driver.current_url or ""):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("URL thread tujuan tidak tercapai saat polling jadwal")
    else:
        time.sleep(2)
    wait_box(driver, timeout=30)
    if page_error(driver):
        raise RuntimeError("halaman muse.ai error saat polling jadwal")
    inject_optimizations(driver)
    # Buka panel via avatar Muse (muncul belakangan di header).
    tagged = False
    for _ in range(30):
        try:
            if driver.execute_script(AVATAR_TAG_JS):
                tagged = True
                break
        except Exception:
            pass
        time.sleep(0.5)
    print(f"[poll-jadwal] avatar tagged={tagged}", file=sys.stderr)
    if not tagged:
        try:
            cands = driver.execute_script(
                "return [...document.querySelectorAll('[aria-label]')]"
                ".filter(e => (e.getAttribute('aria-label')||'').toLowerCase().includes('muse'))"
                ".map(e => { const r = e.getBoundingClientRect(); return e.tagName + ' aria=' + (e.getAttribute('aria-label')||'') + ' @' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height); }).slice(0, 10);"
            )
            print(f"[poll-jadwal] kandidat Muse: {cands} vw={driver.execute_script('return innerWidth;')}", file=sys.stderr)
        except Exception:
            pass
    if not tagged:
        return {"tasks": []}
    try:
        _click_tagged(driver, "div[data-relay-avatar='1']")
    except Exception:
        return {"tasks": []}
    time.sleep(1.5)
    tagged = False
    for _ in range(20):
        try:
            if driver.execute_script(SEEALL_TAG_JS):
                tagged = True
                break
        except Exception:
            pass
        time.sleep(0.5)
    print(f"[poll-jadwal] seeall tagged={tagged}", file=sys.stderr)
    if not tagged:
        return {"tasks": []}
    try:
        _click_tagged(driver, "[data-relay-seeall='1']")
    except Exception:
        return {"tasks": []}
    time.sleep(2.5)
    try:
        rows = driver.execute_script(SCHEDULED_ROWS_JS) or []
    except Exception as exc:
        rows = []
        print(f"[poll-jadwal] rows gagal: {type(exc).__name__}", file=sys.stderr)
    print(f"[poll-jadwal] rows={rows}", file=sys.stderr)
    tasks = []
    processed = False
    for row in rows[:6]:
        base = {
            "title": row.get("title") or "",
            "timeText": row.get("timeText") or "",
            "cadenceText": row.get("cadenceText") or "",
            "detailText": "",
            "threadUrl": "",
        }
        cache_key = (base["title"], base["cadenceText"])
        cached = _SEELALL_CACHE.get(cache_key)
        if cached and time.time() - cached[2] < 600:
            base["detailText"], base["threadUrl"] = cached[0], cached[1]
            tasks.append(base)
            continue
        if processed:
            tasks.append(base)
            continue
        processed = True
        try:
            _click_tagged(
                driver, f"[data-relay-taskrow='{row.get('idx', 0)}']"
            )
            time.sleep(1.5)
            for _ in range(14):
                try:
                    base["detailText"] = driver.execute_script(DETAIL_TEXT_JS) or ""
                except Exception:
                    base["detailText"] = ""
                if base["detailText"]:
                    break
                time.sleep(0.5)
            if not base["detailText"]:
                try:
                    probe = driver.execute_script(
                        "return {edit: document.body.innerText.includes('Edit in chat'), "
                        "runHist: document.body.innerText.includes('Run history')};"
                    )
                    print(f"[poll-jadwal] detail kosong probe={probe}", file=sys.stderr)
                    driver.save_screenshot("/tmp/poll_jadwal_fail.png")
                except Exception:
                    pass
            found_thread = ""
            try:
                url_before_edit = (driver.current_url or "").split("?")[0]
                if driver.execute_script(EDIT_TAG_JS):
                    _click_tagged(driver, "[data-relay-edit='1']")
                    time.sleep(2)
                    cur = (driver.current_url or "").split("?")[0]
                    # Hanya anggap terpetakan bila benar-benar berpindah
                    # thread; diam di URL yang sama berarti klik tidak
                    # menavigasi (jangan salahkan thread polling ini).
                    if "/thread/" in cur and cur.rstrip("/") != url_before_edit.rstrip("/"):
                        found_thread = cur.rstrip("/")
                    print(
                        f"[poll-jadwal] edit -> url={cur[:80]!r} found={found_thread!r} "
                        f"detailLen={len(base['detailText'])}",
                        file=sys.stderr,
                    )
                    try:
                        driver.save_screenshot("/tmp/poll_edit.png")
                    except Exception:
                        pass
            except Exception as exc:
                print(f"[poll-jadwal] edit gagal: {type(exc).__name__}", file=sys.stderr)
            base["threadUrl"] = found_thread
            if base["detailText"] or found_thread:
                _SEELALL_CACHE[cache_key] = (
                    base["detailText"],
                    found_thread,
                    time.time(),
                )
        except Exception:
            pass
        tasks.append(base)
    return {"tasks": tasks}


def poll_thread_cards(driver, thread_url, harvest=False):
    """Buka thread Muse dan kembalikan kartu pengingat terjadwal di dalamnya.

    Dipakai relay pengingat: bridge hanya memanggil ini saat browser idle
    (job polling antre seperti job biasa), lalu meneruskan isi kartu yang
    belum pernah diteruskan ke WhatsApp. Jadwal kartu pending dibaca
    dari balasan konfirmasi Muse di chat. Bila harvest=True (watch jatuh
    tempo), thread di-scroll ke atas dulu agar kartu jauh yang sudah
    tertimpa chat ikut ter-render.
    """
    driver.get(thread_url)
    # SPA muse.ai bisa lambat berpindah thread; composer dari thread
    # sebelumnya sudah ada sehingga wait_box saja tidak cukup. Tunggu
    # URL benar-benar thread tujuan, dan gagalkan polling bila tidak
    # tercapai — jangan pernah membaca kartu dari halaman yang salah.
    m = re.search(r"/thread/([0-9a-fA-F-]{36})", thread_url or "")
    if m:
        tid = m.group(1)
        for _ in range(40):
            if tid in (driver.current_url or ""):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("URL thread tujuan tidak tercapai saat polling")
    else:
        time.sleep(2)
    wait_box(driver, timeout=30)
    if page_error(driver):
        raise RuntimeError("halaman muse.ai error saat polling thread")
    inject_optimizations(driver)
    # Kotak pesan muncul sebelum bubble chat selesai dirender; tunggu
    # sampai bubble-nya ada supaya ekstraksi tidak membaca halaman kosong.
    n_bubbles = 0
    for _ in range(28):
        try:
            n_bubbles = driver.execute_script(
                "return [...document.querySelectorAll('[data-testid*=message], [class*=markdown], .prose, article')]"
                ".filter(e => (e.offsetWidth || e.offsetHeight) > 0 && (e.innerText || '').trim()).length;"
            ) or 0
        except Exception:
            n_bubbles = 0
        if n_bubbles > 0:
            break
        time.sleep(0.25)
    if harvest:
        _scroll_harvest(driver)
    cards = driver.execute_script(SCHEDULED_CARDS_JS) or []
    if not cards:
        _scroll_harvest(driver)
        try:
            cards = driver.execute_script(SCHEDULED_CARDS_JS) or []
        except Exception:
            cards = []
    last_bubbles = []
    try:
        last_bubbles = driver.execute_script(LAST_BUBBLES_JS) or []
    except Exception:
        last_bubbles = []
    return {"cards": cards, "lastBubbles": last_bubbles}

def do_job(driver, job):
    src = Path(job["file"])
    prompt_text = Path(job["prompt_file"]).read_text(encoding="utf-8")
    output = Path(job["output"])
    timeout = int(job.get("timeout") or 300)

    # Session per grup: coba thread grup dulu; bila thread rusak/error,
    # ulang sekali di thread baru supaya antrean tidak macet.
    saved_thread = job.get("thread_url") or ""
    targets = ([saved_thread] if saved_thread else []) + [THREAD_NEW]

    vpn_retried = False

    def retry_after_vpn_fix():
        """Sekali per job: nyalakan VPN lalu ulangi target yang sama."""
        nonlocal vpn_retried
        if vpn_retried:
            return False
        vpn_retried = True
        status = vpn_ensure(driver)
        print(
            f"[job {job.get('id')}] self-heal VPN: {status}",
            file=sys.stderr,
        )
        return status == "connected"

    last_error = "tidak ada target"
    while targets:
        target = targets.pop(0)
        driver.get(target)
        time.sleep(2)  # biarkan SPA selesai merutekan ke thread tujuan
        try:
            wait_box(driver, timeout=30)
        except Exception:
            last_error = "kotak pesan tidak muncul"
            continue
        if page_error(driver):
            last_error = "halaman muse.ai menampilkan error"
            print(
                f"[job {job.get('id')}] thread error, mencoba thread baru",
                file=sys.stderr,
            )
            if retry_after_vpn_fix():
                targets.insert(0, target)
            continue

        if job.get("attach") is False:
            attach_status = "skipped"
        else:
            attach_status = attach_file(driver, src)
        print(f"[job {job.get('id')}] attach={attach_status}", file=sys.stderr)

        mark_old_cards(driver)
        try:
            sent_via = send_prompt(driver, prompt_text)
            print(f"[job {job.get('id')}] sent_via={sent_via}", file=sys.stderr)
        except Exception as exc:
            last_error = f"gagal mengirim prompt: {type(exc).__name__}"
            print(
                f"[job {job.get('id')}] {last_error}, mencoba thread baru",
                file=sys.stderr,
            )
            if retry_after_vpn_fix():
                targets.insert(0, target)
            continue

        deadline = time.time() + max(30, timeout)
        stable = 0
        prev = ""
        last = ""
        crashed = False
        prev_cards = -1
        card_stable = 0
        while time.time() < deadline:
            time.sleep(1)
            if page_error(driver):
                crashed = True
                last_error = "halaman muse.ai error saat menunggu jawaban"
                break
            last = reply_after_prompt(driver, prompt_text)
            if last and last == prev:
                stable += 1
                # Selesai bila tombol Stop hilang, atau teks stabil 3x polling
                # (tombol Stop lain di UI bisa saja selalu ada).
                if not stop_visible(driver) or stable >= 3:
                    break
            else:
                stable = 0
            prev = last

            # Jawaban bisa BERUPA LAMPIRAN SAJA tanpa teks: anggap selesai
            # bila jumlah kartu baru stabil dan tidak ada indikator berjalan.
            if not last:
                n_cards = count_new_cards(driver, prompt_text)
                n_imgs = count_new_images(driver, prompt_text)
                n_new = n_cards + n_imgs
                if n_new > 0 and n_new == prev_cards:
                    card_stable += 1
                    if card_stable >= 2 and not stop_visible(driver):
                        last = "Gambar terlampir." if n_cards == 0 else "File terlampir."
                        break
                else:
                    card_stable = 0
                prev_cards = n_new

        if not crashed and not last:
            last_error = "timeout menunggu jawaban"

        # Muse kadang menulis teks ("ini filenya") lebih dulu, kartu file /
        # gambar menyusul beberapa detik kemudian. Beri kesempatan singkat
        # bila jawabannya menyebut file/gambar, agar lampirannya tidak terlewat.
        if last and re.search(
            r"\b(file|filenya|berkas|lampir|lampiran|pdf|docx?|xlsx?|pptx?|txt|md|"
            r"gambar|gambarnya|foto|image|png|jpe?g|webp|gif|ilustrasi|kartun)\b",
            last,
            re.I,
        ):
            # Kartu lampiran / gambar bisa muncul puluhan detik setelah teksnya.
            grace = time.time() + 45
            while time.time() < grace:
                if count_new_cards(driver, prompt_text) or count_new_images(
                    driver, prompt_text
                ):
                    break
                time.sleep(1)

        if last:
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(last + "\n", encoding="utf-8")
            # File asli yang dilampirkan Muse (PDF/DOCX/TXT/...) diunduh
            # ke <out job>/attachments/ agar bisa dikirim ke grup WA.
            collect_attachments(
                driver, job.get("id"), output, last, prompt_text=prompt_text
            )
            current = driver.current_url.split("?")[0].split("#")[0]
            thread_url = (
                current
                if "/thread/" in current and not current.endswith("/thread/new")
                else ""
            )
            return {
                "id": job.get("id"),
                "status": "OK",
                "output_chars": len(last),
                "thread_url": thread_url,
            }
        if crashed:
            # Halaman error: kemungkinan VPN putus. Nyalakan lalu ulangi.
            if retry_after_vpn_fix():
                targets.insert(0, target)
            continue

    return {"id": job.get("id"), "status": "ERROR", "error": last_error}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", required=True)
    ap.add_argument("--idle-timeout", type=int, default=180)
    args = ap.parse_args()
    profile = Path(args.profile).expanduser()
    idle_timeout = max(0, args.idle_timeout)

    if not profile.exists():
        emit({"ready": False, "error": f"profile tidak ditemukan: {profile}"})
        return 2

    clean_stale_mozprofiles()
    try:
        driver = launch_driver(profile)
    except Exception as exc:
        emit({"ready": False, "error": f"{type(exc).__name__}: {str(exc)[:200]}"})
        return 2

    holder = {"driver": driver}

    def _term(signum, frame):
        close_driver(holder.get("driver"))
        os._exit(0)

    signal.signal(signal.SIGTERM, _term)
    signal.signal(signal.SIGINT, _term)

    emit({"ready": True})
    print("[browser] standby siap, menunggu job...", file=sys.stderr)

    q = queue.Queue()

    def reader():
        for line in sys.stdin:
            q.put(line)
        q.put(None)

    threading.Thread(target=reader, daemon=True).start()

    # Multi-tab: satu proses Chrome, beberapa tab job paralel (default 2)
    # + satu tab khusus relay polling. Job di tab berbeda = thread grup
    # berbeda; daemon bergiliran melangkah di tiap tab aktif.
    try:
        max_parallel = max(
            1, min(5, int(os.environ.get("MUSE_PARALLEL_TABS", "5")))
        )
    except Exception:
        max_parallel = 2

    job_tabs = [driver.current_window_handle] if driver else []
    relay_tab = None
    active = {}  # handle tab -> state job
    job_queue = []
    poll_queue = []
    last_activity = time.time()
    stop_requested = False

    def _switch(handle):
        try:
            driver.switch_to.window(handle)
            return True
        except Exception:
            return False

    def _new_tab():
        driver.switch_to.new_window("tab")
        handle = driver.current_window_handle
        job_tabs.append(handle)
        return handle

    def _free_tab(handle):
        active.pop(handle, None)
        if handle not in job_tabs:
            job_tabs.append(handle)

    def _drop_tab(handle):
        active.pop(handle, None)
        if handle in job_tabs:
            job_tabs.remove(handle)

    def _fail_job(state, error):
        shot = state["job"].get("screenshot")
        if shot:
            try:
                p = Path(shot).expanduser()
                p.parent.mkdir(parents=True, exist_ok=True)
                driver.save_screenshot(str(p))
            except Exception:
                pass
        emit(
            {
                "id": state["job"].get("id"),
                "status": "ERROR",
                "error": error,
            }
        )
        print(f"[job {state['job'].get('id')}] gagal: {error}", file=sys.stderr)

    def _retry_or_fail(state, error):
        job = state["job"]
        if not state["vpn_retried"]:
            state["vpn_retried"] = True
            try:
                status = vpn_ensure(driver)
            except Exception:
                status = "unknown"
            print(
                f"[job {job.get('id')}] self-heal VPN: {status}",
                file=sys.stderr,
            )
            if status == "connected":
                state["phase"] = "navigate"
                state["nav_started"] = False
                return
        if state["targets"]:
            state["target"] = state["targets"].pop(0)
            state["phase"] = "navigate"
            state["nav_started"] = False
            return
        _fail_job(state, error)
        _free_tab(state["handle"])

    def _finish_wait(state):
        if state["last"] and re.search(
            r"\b(file|filenya|berkas|lampir|lampiran|pdf|docx?|xlsx?|pptx?|txt|md|"
            r"gambar|gambarnya|foto|image|png|jpe?g|webp|gif|ilustrasi|kartun)\b",
            state["last"],
            re.I,
        ):
            state["phase"] = "grace"
            state["grace_deadline"] = time.time() + 45
            return
        state["phase"] = "collect"

    def _step_job(state):
        job = state["job"]
        if not _switch(state["handle"]):
            _fail_job(state, "tab job hilang")
            _drop_tab(state["handle"])
            return
        phase = state["phase"]
        if phase == "navigate":
            if not state["nav_started"]:
                driver.get(state["target"])
                state["nav_started"] = True
                state["nav_at"] = time.time()
                return
            if time.time() - state["nav_at"] < 2:
                return
            try:
                wait_box(driver, timeout=12)
            except Exception:
                _retry_or_fail(state, "kotak pesan tidak muncul")
                return
            inject_optimizations(driver)
            if page_error(driver):
                print(
                    f"[job {job.get('id')}] thread error, mencoba thread baru",
                    file=sys.stderr,
                )
                _retry_or_fail(state, "halaman muse.ai menampilkan error")
                return
            state["phase"] = "attach"
            return
        if phase == "attach":
            if job.get("attach") is False:
                state["attach_status"] = "skipped"
            else:
                state["attach_status"] = attach_file(driver, state["src"])
            print(
                f"[job {job.get('id')}] attach={state['attach_status']}",
                file=sys.stderr,
            )
            mark_old_cards(driver)
            state["phase"] = "send"
            return
        if phase == "send":
            try:
                via = send_prompt(driver, state["prompt_text"])
                print(f"[job {job.get('id')}] sent_via={via}", file=sys.stderr)
            except Exception as exc:
                print(
                    f"[job {job.get('id')}] gagal mengirim prompt: "
                    f"{type(exc).__name__}, mencoba thread baru",
                    file=sys.stderr,
                )
                _retry_or_fail(
                    state, f"gagal mengirim prompt: {type(exc).__name__}"
                )
                return
            state["phase"] = "wait_reply"
            state["deadline"] = time.time() + max(30, state["timeout"])
            state["stable"] = 0
            state["prev"] = ""
            state["prev_cards"] = -1
            state["card_stable"] = 0
            return
        if phase == "wait_reply":
            if page_error(driver):
                _retry_or_fail(
                    state, "halaman muse.ai error saat menunggu jawaban"
                )
                return
            last = reply_after_prompt(driver, state["prompt_text"])
            if last and last == state["prev"]:
                state["stable"] += 1
                # Selesai bila tombol Stop hilang, atau teks stabil 3x polling.
                if not stop_visible(driver) or state["stable"] >= 3:
                    state["last"] = last
                    _finish_wait(state)
                    return
            else:
                state["stable"] = 0
            state["prev"] = last
            if not last:
                n_cards = count_new_cards(driver, state["prompt_text"])
                n_imgs = count_new_images(driver, state["prompt_text"])
                n_new = n_cards + n_imgs
                if n_new > 0 and n_new == state["prev_cards"]:
                    state["card_stable"] += 1
                    if state["card_stable"] >= 2 and not stop_visible(driver):
                        state["last"] = (
                            "Gambar terlampir." if n_cards == 0 else "File terlampir."
                        )
                        _finish_wait(state)
                        return
                else:
                    state["card_stable"] = 0
                state["prev_cards"] = n_new
            if time.time() > state["deadline"]:
                if state["prev"]:
                    state["last"] = state["prev"]
                    _finish_wait(state)
                else:
                    _fail_job(state, "timeout menunggu jawaban")
                    _free_tab(state["handle"])
            return
        if phase == "grace":
            if (
                count_new_cards(driver, state["prompt_text"])
                or count_new_images(driver, state["prompt_text"])
                or time.time() > state["grace_deadline"]
            ):
                state["phase"] = "collect"
            return
        if phase == "collect":
            last = state["last"]
            output = state["output"]
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(last + "\n", encoding="utf-8")
            collect_attachments(
                driver, job.get("id"), output, last, prompt_text=state["prompt_text"]
            )
            current = driver.current_url.split("?")[0].split("#")[0]
            thread_url = (
                current
                if "/thread/" in current and not current.endswith("/thread/new")
                else ""
            )
            emit(
                {
                    "id": job.get("id"),
                    "status": "OK",
                    "output_chars": len(last),
                    "thread_url": thread_url,
                }
            )
            _free_tab(state["handle"])
            return

    def _assign_jobs():
        nonlocal last_activity
        while job_queue and len(active) < max_parallel:
            # Kunci per thread: satu job per thread Muse dalam satu waktu.
            # Job yang thread-nya sedang jalan dilewati (grup lain di
            # belakangnya tetap bisa mengambil slot tab).
            active_keys = {st.get("lock_key") for st in active.values()}
            pick_idx = None
            pick_key = None
            for idx, candidate in enumerate(job_queue):
                key = (
                    candidate.get("group_jid")
                    or candidate.get("thread_url")
                    or "new"
                )
                if key not in active_keys:
                    pick_idx = idx
                    pick_key = key
                    break
            if pick_idx is None:
                break
            handle = next((h for h in job_tabs if h not in active), None)
            if handle is None:
                if len(job_tabs) >= max_parallel:
                    break
                try:
                    handle = _new_tab()
                except Exception:
                    break
            job = job_queue.pop(pick_idx)
            try:
                prompt_text = Path(job["prompt_file"]).read_text(encoding="utf-8")
                src = Path(job["file"])
                output = Path(job["output"])
            except Exception as exc:
                emit(
                    {
                        "id": job.get("id"),
                        "status": "ERROR",
                        "error": f"job tidak valid: {type(exc).__name__}",
                    }
                )
                continue
            targets = ([job.get("thread_url")] if job.get("thread_url") else []) + [
                THREAD_NEW
            ]
            active[handle] = {
                "handle": handle,
                "lock_key": pick_key,
                "job": job,
                "src": src,
                "prompt_text": prompt_text,
                "output": output,
                "timeout": int(job.get("timeout") or 300),
                "targets": targets[1:],
                "target": targets[0],
                "phase": "navigate",
                "nav_started": False,
                "nav_at": 0,
                "vpn_retried": False,
                "stable": 0,
                "prev": "",
                "last": "",
                "prev_cards": -1,
                "card_stable": 0,
                "deadline": 0,
                "grace_deadline": 0,
            }
            last_activity = time.time()

    def _run_one_poll():
        nonlocal relay_tab, last_activity
        job = poll_queue.pop(0)
        job_id = job.get("id")
        result = None
        try:
            if relay_tab is None or not _switch(relay_tab):
                driver.switch_to.new_window("tab")
                relay_tab = driver.current_window_handle
                try:
                    driver.set_window_size(1280, 900)
                except Exception:
                    pass
            try:
                driver.execute_cdp_cmd("Page.bringToFront", {})
                driver.execute_cdp_cmd(
                    "Emulation.setFocusEmulationEnabled", {"enabled": True}
                )
            except Exception:
                pass
            if job.get("poll_scheduled"):
                polled = poll_scheduled_tasks(driver, job["poll_scheduled"])
                result = {
                    "id": job_id,
                    "status": "OK",
                    "tasks": polled.get("tasks", []),
                }
            else:
                polled = poll_thread_cards(
                    driver,
                    job["poll_thread"],
                    harvest=bool(job.get("harvest")),
                )
                result = {
                    "id": job_id,
                    "status": "OK",
                    "thread_url": job["poll_thread"],
                    "cards": polled.get("cards", []),
                    "lastBubbles": polled.get("lastBubbles", []),
                }
        except Exception as exc:
            result = {
                "id": job_id,
                "status": "ERROR",
                "error": f"{type(exc).__name__}: {str(exc)[:200]}",
            }
        emit(result)
        last_activity = time.time()

    try:
        while True:
            # Drain stdin tanpa memblokir tab aktif.
            while True:
                try:
                    item = q.get_nowait()
                except queue.Empty:
                    break
                if item is None:
                    stop_requested = True
                    break
                line = item.strip()
                if not line:
                    continue
                try:
                    parsed = json.loads(line)
                except Exception as exc:
                    print(f"[browser] baris job tidak valid: {exc}", file=sys.stderr)
                    continue
                parsed["_queued_at"] = time.time()
                if parsed.get("poll_thread") or parsed.get("poll_scheduled"):
                    poll_queue.append(parsed)
                else:
                    job_queue.append(parsed)
                last_activity = time.time()

            if (
                stop_requested
                and not active
                and not job_queue
                and not poll_queue
            ):
                break

            if driver is None and (job_queue or poll_queue):
                driver = launch_driver(profile)
                holder["driver"] = driver
                job_tabs = [driver.current_window_handle]
                relay_tab = None
                print(
                    "[browser] browser dibuka ulang untuk job", file=sys.stderr
                )

            if driver is not None:
                _assign_jobs()
                for handle in list(active.keys()):
                    state = active.get(handle)
                    if state is not None:
                        _step_job(state)
                if poll_queue and (
                    not active
                    or time.time() - poll_queue[0].get("_queued_at", 0) > 15
                ):
                    _run_one_poll()

            if (
                driver is not None
                and idle_timeout > 0
                and not active
                and not job_queue
                and not poll_queue
                and time.time() - last_activity > idle_timeout
            ):
                close_driver(driver)
                driver = None
                holder["driver"] = None
                job_tabs = []
                relay_tab = None
                print(
                    "[browser] idle: browser ditutup (hemat memori)",
                    file=sys.stderr,
                )
                emit({"idle": True})

            time.sleep(0.15)
    finally:
        close_driver(holder.get("driver"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
