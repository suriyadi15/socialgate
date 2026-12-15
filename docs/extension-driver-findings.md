# Temuan: Google Chrome asli yang dikendalikan extension (tanpa CDP)

**Tanggal:** 15 Desember 2026
**Versi:** Google Chrome 159.0.8154.58 (Docker), socialgate 0.14.0, kode di `src/chrome/`

Chrome dijalankan sebagai proses biasa: tanpa `--remote-debugging-port`, tanpa `chrome.debugger`, tanpa Playwright. Extension menerima perintah lewat WebSocket lokal; alur login tetap di `src/platforms/`. Cara memakai dan memasang: README, bagian Browser.

## Hasil

| Uji | Lingkungan | Hasil |
|---|---|---|
| Unduh Chrome saat container start, pack extension, tulis policy | Docker | ✅; restart tidak mengunduh ulang |
| Login Threads dengan TOTP (`POST /threads/login`) | Docker, IP rumah | ✅ `200`, `sessionid` |
| Login X dengan TOTP (`POST /twitter/login`) | Docker, IP rumah | ✅ `200`, `auth_token`, `ct0` |
| Posting TikTok ke halaman tiruan (`BROWSER_E2E=1`) | Docker | ✅ unggah 7 MB bertahap, caption dua baris, visibilitas, id terbaca |
| Proxy HTTP dan SOCKS5 (`socks5h`) berkata sandi, proxy uji lokal | Docker | ✅ halaman terbuka lewat proxy |

Pembanding: CloakBrowser selalu ditolak X setelah username (`cloakbrowser-findings.md`, 8 Desember 2026). Akun dan hari ujinya berbeda, jadi ini belum membuktikan bahwa browsernya yang menentukan.

**Belum diuji:** posting TikTok ke situs asli (editor caption TikTok mungkin berperilaku lain; kalau tidak cocok, jawabannya `422` dan tidak ada yang terbit), login Instagram dan Facebook dengan driver ini, proxy komersial dan login lewat proxy, kebocoran IP lewat WebRTC, login berulang, dan host tanpa Docker dengan versi `src/chrome/`.

## Pemasangan extension

| Cara | Berlaku? |
|---|---|
| `--load-extension` | Tidak: dihapus dari Chrome bermerek sejak Chrome 137 |
| `<user-data-dir>/External Extensions/<id>.json` | Tidak: diabaikan Chrome di Linux (diuji di Chrome 158) |
| Policy `ExtensionSettings` `force_installed` + `.crx` dari server lokal | Ya |

## Batasan

- Semua input sintetis (`isTrusted=false`).
- Selektor hanya mendukung bentuk yang dipakai gateway: CSS, `text=/re/`, `role=button|textbox[name=…]`, `css:has-text(/re/)`, `A >> B`.
- Hanya frame utama: form di dalam iframe tidak terjangkau.
- Zona waktu mengikuti mesin (`TZ`), bukan IP proxy.
- Untuk membaca id video TikTok, `fetch` dan `XMLHttpRequest` halaman dibungkus (hanya membaca); pembungkus ini bisa terdeteksi halaman.
- Di Docker Chrome berjalan dengan `--no-sandbox`.
