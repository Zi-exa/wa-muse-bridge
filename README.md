# WA Muse Bridge

Bot WhatsApp grup dengan otak akun **Muse** kamu. Dua mode:

- **browser** (default): Chromium headless memakai profile browser yang
  sudah login muse.ai — tanpa API AI terpisah.
- **cli**: Muse Code headless (`muse exec`) yang login lewat terminal.

Skill bawaannya: meringkas file dan membuat tulisan yang terasa AI
menjadi lebih humanis.

Alurnya (mode browser):

```text
Grup WA ──file/perintah──▶ listener Baileys (di server)
                              │ file disimpan ke inbox/<job>/
                              ▼
                    daemon browser (Chromium standby)
                    thread muse.ai per grup
                    (skill: ringkas-file / humanisasi-file)
                              │ hasil di out/<job>/
                              ▼
                    listener membalas ke grup yang sama
```

Bukan panggilan API AI dari kode bot. Isi file tetap diproses oleh
layanan model Muse, sama seperti mengunggah file ke Muse langsung —
jangan pakai untuk file rahasia/sensitif.

## Prasyarat

1. **Node.js ≥ 18** di server.
2. **Nomor WhatsApp bot terpisah** (bukan nomor utama kamu),
   siap scan QR. Cara unofficial via Baileys punya risiko dibatasi
   WhatsApp; pakai nomor khusus bot.
3. **Mode browser (default): profile browser yang sudah login muse.ai**
   dan Selenium di `.venv-browser` (lihat bagian berikut).
4. **Mode cli (opsional): Muse Code terpasang dan login** di server
   yang sama. Login sekali dengan `muse login` (approve di browser).
   Folder project dijalankan headless dengan `--trust-workspace`
   (lewat `MUSE_EXTRA_ARGS`). Tes headless:

   ```bash
   muse exec "Balas hanya: OK"
   ```

   Titik verifikasi penting: dokumentasi Meta menyebut environment
   non-interaktif memakai `META_API_KEY`. Login browser yang sama
   mesinnya biasanya terbawa, tetapi **tes di atas adalah penentunya**.
   Kalau tes itu menuntut API key, mode cli tidak memenuhi syarat
   “tanpa API AI” — gunakan mode browser.

## Mode browser (BRAIN=browser, default)

Bot memakai **Chromium headless** (tanpa window) dengan profile browser
yang sudah login muse.ai. Di sandbox: `BROWSER_PROFILE=/data/home/.config/chromium`,
`BROWSER_ENGINE=chrome`, `CHROME_BIN=/usr/bin/chromium`.
Browser dibuka **sekali sebagai standby** (`browser/muse2_daemon.py`)
saat bot start, lalu tiap perintah tinggal mengunggah file ke sesi yang
sudah siap itu, mengirim prompt berisi isi SKILL.md, dan membaca
jawaban terakhir Muse sebagai hasil job.
Setiap grup WhatsApp punya **thread Muse sendiri yang persisten**
(dibuat dari `/thread/new` saat pertama dipakai, alamatnya disimpan
di `data/group-sessions.json`), jadi konteks antargrup dan main
chat pribadi tidak tercampur. Ketik `/new` di grup untuk mereset
sesi grup itu; perintah berikutnya membuka thread baru yang bersih.

Setup sekali untuk mode ini:

```bash
python3 -m venv .venv-browser
.venv-browser/bin/pip install selenium
# profile browser harus sudah login muse.ai (login manual sekali)
```

Aturan mode browser:

- Profile Chromium itu **tidak boleh sedang dibuka** browser lain
  selama browser standby hidup (profile terkunci satu proses).
- Agar ringan saat idle, browser standby **ditutup otomatis**
  setelah `BROWSER_IDLE_SECONDS` (default 180) tanpa job; hanya
  bot + daemon Python kecil yang tersisa. Job berikutnya membuka
  browser lagi. Set `0` untuk tidak pernah menutup.
- Pekerjaan antre oleh bridge, lalu dikerjakan paralel oleh daemon
  browser multi-tab (default 5 job bersamaan, `MUSE_PARALLEL_TABS`);
  tab relay polling terpisah. Di dalam satu grup (satu thread Muse)
  job tetap berurutan — dikunci satu job per thread dalam satu waktu,
  job grup lain di belakangnya tidak terblokir karenanya.
- Sesi muse.ai di profile itu yang dipakai; kalau sesi berakhir
  (logout/captcha), job akan gagal dan perlu login ulang manual
  di profile tersebut.
- Otomasi browser rapuh terhadap perubahan tampilan muse.ai.
  Screenshot hanya disimpan saat job gagal (`out/<job>/screenshot.png`).

Mode alternatif `BRAIN=cli` memakai Muse Code headless
(`muse exec`, perlu `muse login` di terminal).

## Pasang & jalan

```bash
cd wa-muse-bridge
cp .env.example .env   # isi OWNER_NUMBER (WA kamu, format 628...)
npm install            # npm baru: tambah --allow-git=all (dependensi git Baileys)
npm start              # scan QR dari HP: Setelan > Perangkat tertaut
```

Lalu masukkan nomor bot ke grup target sebagai anggota.

Di `.env`, hal yang paling penting:

- `OWNER_NUMBER` — nomor pemilik untuk DM persetujuan grup baru dan
  perintah admin (`/new`, `/diam`, `/aktif`). Pemicu job biasa tetap
  terbuka untuk semua anggota grup.
- `ALLOWED_GROUP_JIDS` — daftar grup yang dilayani, pisah koma.
  Kosong = semua grup (saat tes awal). Bila diisi, grup lain diabaikan
  (kecuali yang diizinkan lewat DM `/izinkan`). Lihat JID dengan `/id`.
- `HUMANIZE_STYLE` — gaya default humanisasi.
  Default: `formal sopan, natural, tidak kaku`.
- `BROWSER_ENGINE`, `CHROME_BIN`, `BROWSER_PROFILE`, `PYTHON_BIN`,
  `BROWSER_IDLE_SECONDS` — setelan mode browser.
- `OFFLINE_MESSAGE_GRACE_SECONDS` (180) — pesan lebih tua dari ini
  diabaikan saat reconnect, supaya riwayat lama tidak jadi job baru.
- `MAX_QUEUE_SIZE` (6) — batas antrean job, termasuk yang berjalan.
- `MUSE_PARALLEL_TABS` (5) — jumlah job browser paralel (multi-tab di
  satu Chrome; tab relay terpisah). Batas atas di kode: 5.
- `JOB_RETENTION_DAYS` (7) — folder job lama di `inbox/`/`out/` dihapus.
- `AUTO_LEAVE_NEW_GROUPS` (true) dan `JOIN_APPROVAL_MINUTES` (10) —
  perilaku saat bot ditambahkan ke grup yang belum disetujui.
- `GROUP_SCAN_SECONDS` (60) — interval pemindaian grup untuk notifikasi
  grup baru; `0` = mati.

Validasi skill sebelum jalan:

```bash
muse skills validate .agents/skills/ringkas-file
muse skills validate .agents/skills/humanisasi-file
```

## Perintah di grup

Kirim langsung di grup (boleh diawali mention, misal `@lekto /status`):

| Perintah | Fungsi |
|---|---|
| `/new` | Reset sesi chat Muse grup ini (thread baru saat perintah berikutnya) |
| `/status` | Sesi Muse aktif, status browser standby, panjang antrean, mode grup |
| `/skills` | Daftar skill yang terpasang di `.agents/skills/` beserta deskripsinya |
| `/skill <nama> <perintah>` | Jalankan skill tertentu secara eksplisit (quote file/pesan atau tulis teksnya) |
| `/id` | Tampilkan JID grup ini (untuk `ALLOWED_GROUP_JIDS`) |
| `/diam` / `/stop` | Bot berhenti merespons di grup ini (perintah tetap dilayani) |
| `/aktif` | Aktifkan bot lagi di grup ini |
| `/help` | Daftar perintah |

`/new`, `/diam` dan `/aktif` mengubah keadaan, jadi dibatasi oleh `OWNER_NUMBER`
(kosong = siapa pun). `/status`, `/skills`, `/id` dan `/help` bebas dipakai.
Perintah yang dikenal di atas dilayani tanpa mention; perintah tak dikenal
hanya dibalas bila bot dipanggil (mention/quote).

## Cara memanggil dari grup

Bot hanya bereaksi di grup yang diizinkan (`ALLOWED_GROUP_JIDS`) bila
**di-mention** (`@lekto`) atau **disapa namanya** (`lekto, ...`). Quote
hanya menentukan sumber file/teks, bukan pemicu. Semua anggota grup boleh
memanggil; `OWNER_NUMBER` hanya membatasi perintah admin dan approval grup.

```text
@lekto tolong simpulkan file ini
@lekto, ringkas file ini
lekto, file ini kalimatnya AI banget tolong dibuat lebih humanis
```

- File ditentukan dengan urutan: file yang di-quote → file pada
  pesan yang sama → file terakhir dari pengirim yang sama →
  file terbaru di grup (maks 30 menit).
  Paling aman: **quote pesan file-nya**, baru tulis perintah.
- Tanpa file juga bisa:
  - Quote pesan **teks**, lalu `@lekto tolong simpulkan ini` atau
    `@lekto buat lebih humanis` — teks yang di-quote jadi sumbernya.
  - Quote tanpa mention `@lekto` diabaikan (quote bukan pemicu) —
    kecuali quote/balasan ke **pesan bot sendiri**, yang dihitung
    sebagai panggilan tanpa perlu tag.
  - Tulis teksnya langsung setelah perintah, misalnya
    `lekto, buat lebih humanis: <teks>` atau `@lekto simpulkan: <teks>`.
  - Pertanyaan umum tanpa file: mention bot lalu tulis pertanyaannya,
    misalnya `@lekto apa itu fotosintesis?` — bot menjawab sebagai chat biasa.
  - Perintah lewat quote pesan orang lain juga wajib mention, misalnya
    `@lekto ubah jadi tabel` sambil me-quote file — sumbernya isi
    yang di-quote, bukan file lain di grup. Membalas pesan bot sendiri
    tidak perlu mention. Untuk menghapus pesan bot, quote pesan bot
    itu lalu tulis `hapus pesan ini`.
- Ringkasan dibalas sebagai teks di grup. Kalimat proses Muse di awal
  ringkasan (mis. "Saya akan membaca file...", "Saya baca file...",
  "Meringkas file terlampir...") dibuang otomatis; yang dikirim langsung
  isi ringkasannya.
- Humanisasi file panjang dikirim balik sebagai `hasil-humanisasi.txt`
  (berlaku juga untuk `/skill humanisasi-file`).
- Job diproses paralel antargrup oleh daemon multi-tab (maks. 5
  bersamaan; dalam satu grup tetap berurutan dalam thread-nya),
  timeout default 10 menit per job.
- Balasan Muse yang hanya berupa kalimat status ("Ini filenya", "Sudah dibuat")
  diulang sekali otomatis; kalau tetap begitu, job dinyatakan gagal.
  Hasil nyata yang diawali "Hasil:" atau "Hasil ringkasan:" tidak dianggap
  status.
- Jenis file: PDF, DOCX, XLSX, PPTX, TXT, MD, JPG/PNG/WEBP,
  maksimum 20 MB (diatur `MAX_FILE_MB`). PDF hasil scan/gambar
  dibaca semampu Muse (OCR/vision); halaman yang tak terbaca
  akan dinyatakan di output skill ringkas.
- Gambar hasil generate Muse diambil dalam resolusi HD (mis. 1408px)
  lewat menu Save di viewer Muse, bukan pratinjau chat ±498px. Di
  WhatsApp gambar dikirim sebagai foto JPEG kualitas tinggi; bila
  lebarnya ≥900px disertai salinan dokumen resolusi penuh agar tidak
  terkompresi server WhatsApp. WebP animasi dikirim sebagai dokumen
  asli supaya animasinya utuh.
- Pengingat terjadwal lewat Muse (relay Muse → WhatsApp): mention
  `@lekto ingatkan saya besok jam 7 <isi>`,
  `... dalam 30 menit <isi>`, `... tiap hari jam 6 <isi>`, atau
  `... tiap senin jam 8 <isi>` diteruskan ke Muse sebagai prompt di
  thread Muse grup itu, sehingga Muse yang membuat jadwalnya di
  server-nya (sekali jalan/harian/mingguan, waktu WIB, meleset
  ±menit mengikuti Muse). Saat pengingatnya tiba, Muse memposting
  kartu “Mengirim pengingat: …” di thread; relay bot me-polling
  thread itu lewat daemon browser (job khusus, antre seperti job
  biasa) dan meneruskan isinya ke WhatsApp, dengan deduplikasi
  persisten di `data/reminder-relay.json`. Kartu yang masih pending
  (baru dibuat, pesan belum muncul) jadwalnya dibaca dari teks balasan
  konfirmasi Muse di chat (jam absolut/relatif yang disebutkan di
  sana) dan disimpan sebagai watch; relay mempercepat polling thread
  tepat di sekitar waktu jatuhnya. Jadwal juga dipolling dari halaman
  global “See all scheduled tasks” di panel kanan (modal detail per tugas
  untuk waktu absolut + thread asalnya), sebagai sumber watch tambahan.
  `/pengingat` di grup/DM owner juga diteruskan ke Muse.

## Skill yang terpasang

- `.agents/skills/ringkas-file/SKILL.md` — trigger: simpulkan/ringkas.
- `.agents/skills/humanisasi-file/SKILL.md` — trigger: lebih humanis/humanisasi.

Bridge menyuruh Muse membaca SKILL.md tersebut secara eksplisit pada
setiap job, jadi kamu bisa mengedit aturan kedua skill itu kapan pun
tanpa menyentuh kode. Isi file dari grup selalu diperlakukan sebagai
data, bukan instruksi sistem.

### Pasang skill lewat WhatsApp (DM owner)

1. DM nomor bot: `/skill pasang <nama>` (huruf kecil/angka/-/_, 2-41 karakter).
2. Kirim isi `SKILL.md`: teks biasa, atau file `.md`/`.txt`, boleh juga quote pesan/file.
3. Bot menyimpan ke `.agents/skills/<nama>/SKILL.md` dan membalas konfirmasi.
4. Cek `/skills`, lalu di grup: `/skill <nama> <perintah>`.

Bisa juga langsung dari link (tanpa kirim isinya):

```text
/skill pasang https://github.com/vercel-labs/agent-skills web-design-guidelines
/skill pasang https://raw.githubusercontent.com/.../SKILL.md
```

Untuk link GitHub, bot membaca daftar file repo dan memilih `SKILL.md`
yang cocok dengan nama skill (argumen kedua). Tanpa nama, kalau repo
punya beberapa skill, bot membalas daftar namanya. Bot hanya mengunduh
teks — tidak menjalankan `npx`/kode dari repo.

Sesi pasang berlaku 10 menit; `/skill batal` untuk membatalkan,
`/skill hapus <nama>` untuk menghapus. Tanpa frontmatter, bot menambahkan
`name` dan `description` otomatis.

## Persetujuan masuk grup

Bot bisa ditambahkan ke grup lain oleh siapa pun yang punya nomornya.
Dua lapis penjagaan:

1. **Setelan WhatsApp nomor bot** (paling kuat, di HP): Privasi →
   Grup → “Hanya kontak saya”. Baileys tidak bisa mengubah setelan
   privasi, jadi ini harus diatur manual.
2. **Persetujuan owner di bot**: saat bot ditambahkan ke grup yang
   belum disetujui (`ALLOWED_GROUP_JIDS` + `data/approved-groups.json`),
   bot mengirim DM ke `OWNER_NUMBER` berisi nama grup dan JID-nya.
   Bila event itu terlewat, bot juga mengirim DM owner saat dipanggil
   di grup yang belum disetujui (sekali per grup per proses). Selain itu
   daftar grup dipindai tiap `GROUP_SCAN_SECONDS` (default 60): hanya grup
   yang BARU muncul sejak pemindaian terakhir yang dilaporkan (baseline di
   `data/known-groups.json`), jadi grup lama tidak di-DM berulang. Set
   `GROUP_SCAN_SECONDS=0` untuk mematikan pemindaian.

Balasan di DM:

| Perintah | Fungsi |
|---|---|
| `/izinkan <nomor\|jid>` | Setujui: bot tetap di grup (nomor dari daftar `/grup`, JID langsung, atau tanpa argumen = grup yang menunggu) |
| `/tolak <nomor\|jid>` | Bot langsung keluar dari grup itu |
| `/stop <jid\|nomor>` | Diamkan bot di grup itu dari DM (target: JID langsung, nomor dari `/grup`, atau quote berisi JID); tidak ada pesan langsung ke grup; bila ada yang memanggil bot saat distop, bot membalas bahwa bot sedang distop owner (maks. 1×/5 menit per grup) |
| `/aktif <jid\|nomor>` | Aktifkan lagi bot di grup itu dari DM |
| `/status` | Daftar grup yang menunggu dan yang sudah disetujui |
| `/help` | Daftar perintah DM owner |
| `/skills` | Daftar skill terpasang |
| `/skill pasang <nama>` | Mulai sesi pasang skill; kirim isi `SKILL.md` setelahnya |
| `/skill pasang <url> [nama]` | Pasang langsung dari link GitHub repo atau raw `SKILL.md` |
| `/skill batal` | Batalkan sesi pasang skill |
| `/skill hapus <nama>` | Hapus skill |
| `/grup [dilayani\|baru\|belum]` | Daftar grup: semua (default), yang dilayani, yang belum disetujui & baru (≤48 jam), atau semua yang belum disetujui |

Tanpa balasan, bot keluar sendiri setelah `JOIN_APPROVAL_MINUTES`
(default 10 menit) bila `AUTO_LEAVE_NEW_GROUPS=true`. Bila
`AUTO_LEAVE_NEW_GROUPS=false`, bot hanya memberi tahu owner dan tidak
melayani grup itu. Bila `OWNER_NUMBER` kosong, bot langsung keluar
dari grup baru karena tidak ada yang bisa memberi persetujuan.
Perintah DM ini hanya dilayani dari `OWNER_NUMBER` terdaftar.

## Cek VPN & auto-start di server

Browser worker memakai profile yang juga menjalankan ekstensi VPN. Setiap
browser dibuka (termasuk setelah reboot), daemon mengecek popup ekstensi:
bila status "Not Protected", tombol Connect diklik otomatis dan hasilnya
dicatat sebagai `[browser] status VPN: connected|not-connected` di log.
`VPN_EXT_ID` dapat diatur bila id ekstensinya berbeda.

Selain itu ada self-heal: bila sebuah job gagal karena halaman muse.ai
error (gejala VPN putus di tengah jalan), VPN dinyalakan ulang dan job
yang sama dicoba sekali lagi sebelum dinyatakan gagal.

Cek manual (bot harus berhenti dulu karena profile terkunci satu proses):

```bash
cd ~/wa-muse-bridge
BROWSER_ENGINE=chrome CHROME_BIN=/usr/bin/chromium \
  BROWSER_PROFILE=/data/home/.config/chromium \
  .venv-browser/bin/python browser/vpn_check.py
```

Di kotak instabox, bot dijalankan sebagai service systemd user
`wa-muse-bridge` (auto-start setelah reboot, restart otomatis bila crash):

```bash
systemctl --user status wa-muse-bridge
journalctl --user -u wa-muse-bridge -f
systemctl --user restart wa-muse-bridge
```

## Keepalive tanpa laptop (Supabase Cron)

Kotak instabox gratis di-pause bila idle; cron Supabase di project
`rigzchjdqgpxaqybcrdg` (**sunan notifier**, region ap-south-1) memanggil
`POST /v1/machines/m_agrc4kn22qcxbacl5mhsrefx4q/exec {"cmd":"true"}`
setiap 5 menit lewat `pg_cron` + `pg_net`. Panggilan `exec` sekaligus
membangunkan kotak yang pause dan mencatat pemakaian.

- Job cron: `instabox-keepalive` (`*/5 * * * *`, jobid 14).
- API key instabox: `supabase-keepalive` (id
  `key_agrj4a5sr6kpy2zo4tboqllku4`, scope `machines:read`,
  `machines:write`), disimpan terenkripsi di Supabase Vault dengan nama
  `instabox_api_key`.
- Keepalive laptop (`instabox-keepalive.service`) sudah dinonaktifkan
  (`systemctl --user disable --now instabox-keepalive`); skrip dan
  log-nya tetap ada di `instabox-keepalive/` bila perlu dipakai lagi.

Cek dari Supabase CLI (sudah login di mesin ini):

```bash
B=~/.npm/_npx/b96a6bd565c470ce/node_modules/@supabase/cli-linux-x64/bin/supabase
R=rigzchjdqgpxaqybcrdg
$B db query --remote=$R --read-only \
  "select jobname, schedule, active from cron.job where jobname='instabox-keepalive';"
$B db query --remote=$R --read-only \
  "select id, status_code, left(content,120) as content, error_msg, created
   from net._http_response order by id desc limit 5;"
```

Respons normal: `status_code = 200` dengan
`{"stdout":"","stderr":"","exitCode":0,...}`.

Mencabut atau mengganti key:

```bash
instabox keys rm key_agrj4a5sr6kpy2zo4tboqllku4
instabox keys create --name supabase-keepalive \
  --scope machines:read --scope machines:write --json
# lalu di SQL Editor Supabase:
#   select vault.update_secret(
#     (select id from vault.secrets where name='instabox_api_key'), '<key-baru>');
```

### Siklus suspend/resume agar lolos dari max-run

Di paket gratis, batas `maxRunMinutes` dihitung per run dan **reset
setiap kali pause/resume** (dokumentasi instabox: "Both timers restart
after a pause and resume"; hitungan cooldown juga mulai dari awal bila
run berakhir tanpa cooldown). Karena itu ada enam cron siklus dengan
jadwal pause 100 menit, plus satu watchdog:

- `instabox-cycle-suspend` (jobid 15): `0 0,5,10,15,20 * * *`
- `instabox-cycle-suspend-b` (jobid 18): `40 1,6,11,16,21 * * *`
- `instabox-cycle-suspend-c` (jobid 19): `20 3,8,13,18,23 * * *`
  Ketiganya memanggil `POST /v1/machines/<id>/suspend` di jadwal UTC
  00:00, 01:40, 03:20, 05:00, 06:40, 08:20, 10:00, 11:40, 13:20, 15:00,
  16:40, 18:20, 20:00, 21:40, 23:20 (siklus 100 menit), lalu reset ke
  00:00 hari berikutnya (satu jeda pendek 40 menit sekali sehari).
- `instabox-cycle-resume` (jobid 16): `1,2 0,5,10,15,20 * * *`
- `instabox-cycle-resume-b` (jobid 20): `41,42 1,6,11,16,21 * * *`
- `instabox-cycle-resume-c` (jobid 21): `21,22 3,8,13,18,23 * * *`
  Ketiganya memanggil `POST /v1/machines/<id>/resume` 1 menit setelah
  suspend selesai, dengan cadangan di menit ke-2.
- `instabox-watchdog-start` (jobid 17): `5,15,25,35,45,55 * * * *` —
  panggil `POST /v1/machines/<id>/start` dan `/resume`. Saat mesin
  running keduanya no-op (`202`, operasi `succeeded`); saat mesin
  terlanjur `stopped` (butuh `start`) atau `paused` (butuh `resume`)
  watchdog menghidupkannya kembali maksimal 10 menit setelah cooldown
  selesai. Menit `:05/:15/...` dipilih agar tidak bertabrakan dengan
  menit suspend (`:00/:20/:40`) dan resume (`:01/:02`, `:21/:22`,
  `:41/:42`). Service `wa-muse-bridge` yang `enabled` otomatis jalan
  lagi setelah boot.

Siklus 2 jam yang lama (`0 */2` dan `1,2 */2`) pernah gagal 23 Des 2026:
resume menit ke-1 hanya menyisakan selisih beberapa detik sebelum batas
max-run 120 menit berikutnya, sehingga suatu siklus berakhir dengan mesin
`stopped` (bukan `paused`). Cron `resume` lalu terus ditolak `409
machine_not_running` ("only a suspended machine can be resumed; use
start") dan bot mati sampai di-`instabox start` manual. Siklus per jam
(`0` dan `1,2`) sempat dipakai sebagai perbaikan darurat; sekarang
siklus 100 menit memberi jarak ±20 menit sebelum max-run (mesin jalan
±99 menit, suspend selesai ±1 menit kemudian), dan watchdog menangani
kasus mesin terlanjur berhenti.

Efeknya: kira-kira tiap 100 menit mesin di-suspend ±1 menit (proses
dibekukan sebentar), koneksi WA putus ±6–20 detik lalu reconnect
otomatis, run dimulai ulang dari 120 menit, dan cooldown max-run tidak
tercapai. Ada 15 jadwal pause per hari karena reset tengah malam (alami
24 jam / 100 menit = 14,4). Batas start free plan (50/jam, 100/hari)
hanya menghitung mesin baru (create, fork, CI); start/resume mesin yang
sudah ada tidak dihitung.

Saat pause, koneksi WA putus sebentar lalu reconnect otomatis; job yang
sedang berjalan dibekukan bersama proses dan lanjut setelah resume.
Bot tidak mengirim pemberitahuan pause ke grup. Jadwal pause
di kode dihitung oleh `nextPauseBoundaryMs` (kelipatan 100 menit sejak
00:00 UTC dengan reset tengah malam); kalau jadwal cron diubah, fungsi
itu harus disesuaikan.

Ini memanfaatkan perilaku reset yang memang didokumentasikan, bukan
jaminan resmi 24/7: instabox bisa mengubah aturan paket gratis atau
memberi lock keamanan; watchdog hanya retry tiap 10 menit dan tetap
bergantung pada cron Supabase yang aktif.

Alternatif 24/7 tanpa jeda sama sekali: pindah ke host always-free
seperti Oracle Cloud Always Free (ARM 4 OCPU/24 GB) atau Google Cloud
e2-micro (1 GB, perlu swap), lalu jalankan bot + Chromium di sana.
Batasan yang tetap ada bila tidak memakai siklus: kotak berhenti saat
`maxRunMinutes` habis dan ada masa cooldown; project Supabase free yang
di-pause juga menghentikan cron.

## Keamanan

- Folder `auth_info_baileys/` adalah sesi login WA bot — sangat
  sensitif. Jangan dibagikan/di-commit (sudah masuk `.gitignore`).
- Bridge menjalankan `muse exec --disable-approval` agar tidak
  menggantung menunggu prompt: approval dilewati, tetapi **sandbox
  Muse tetap aktif**. Jangan mengganti ke `--yolo`.
- Setiap job memakai kuota Muse kamu dan isi file dikirim ke model.
  Pemicu job terbuka untuk semua anggota grup yang diizinkan, jadi
  beri tahu anggota grup sebelum memakai bot ini untuk file mereka.
- Server harus nyala terus; WA Web di browser tidak bisa dipakai
  untuk pairing — scan QR dari aplikasi WhatsApp di HP.

## Tes lokal tanpa WhatsApp/Muse

```bash
npm test
```

Menguji deteksi trigger, sanitasi nama file, pemecahan teks panjang,
dan normalisasi nomor. Tidak butuh dependensi terpasang.

## Troubleshooting

- **Job gagal di grup, log menyebut binary tidak ditemukan**
  → pasang Muse Code di server atau set `MUSE_BIN` dengan benar.
- **muse exec menuntut API key / gagal login**
  → tes verifikasi di bagian Prasyarat; login browser interaktif
  di server yang sama, atau terima bahwa headless butuh API key.
- **Mode browser gagal: profile terkunci / kotak Message tidak muncul**
  → tutup semua window browser yang memakai profile itu, lalu ulangi.
    Cek `out/<job>/screenshot.png` untuk melihat halaman terakhir
    yang dibuka worker (misalnya sesi muse.ai sudah logout).
- **Bot tidak bereaksi di grup**
  → pastikan bot di-mention/disapa (atau pesan me-quote sesuatu dan
    berisi instruksi), dan grup ada di `ALLOWED_GROUP_JIDS` atau sudah
    diizinkan lewat DM `/izinkan`.
- **Sesi logout / QR terus muncul**
  → hapus `auth_info_baileys/` lalu `npm start` untuk pairing ulang.
