# Temuan: pindah dari Google Chrome ke CloakBrowser

**Tanggal:** 8 Desember 2026
**Versi:** `cloakbrowser` 0.8.0, Chromium 158.0.8127.36.1, key gratis

## Hasil login sungguhan

Satu akun uji per platform.

| Platform | Lingkungan | Percobaan | Hasil |
|---|---|---|---|
| Instagram | Docker | 1 | ✅ `200`, cookie sesi diterima |
| Threads | Docker | 1 | ✅ `200`, cookie sesi diterima |
| Facebook | Docker | 1 | ❌ `503`, diminta CAPTCHA setelah password |
| X | Docker (sebelum perbaikan konfigurasi) | 1 | ❌ `429` "temporarily limited" setelah username |
| X | Host + Xvfb (sebelum perbaikan) | 1 | ❌ `503` "Something went wrong" setelah username |
| X | Host, display fisik (sebelum perbaikan) | 1 | ❌ gagal, dihentikan manual, log tidak tertangkap |
| X | Host, display fisik (sesudah perbaikan) | 1 | ❌ `429` "temporarily limited" setelah username |

Login manual di browser biasa dengan akun X tersebut dilaporkan aman.

**Belum diketahui:** apakah X menolak CloakBrowser, profil yang selalu baru, atau skrip otomatisasinya. Uji pemisahnya: login manual di CloakBrowser profil kosong tanpa skrip. Cookie hasil login Instagram/Threads juga belum dipakai untuk request lain. Chrome lama tidak dibandingkan dengan akun yang sama.

## Situs uji bot

Host (Xvfb) dan Docker, sebelum maupun sesudah perbaikan:

- deviceandbrowserinfo.com: `isBot: false`
- browserscan.net: "Normal"
- bot.sannysoft.com: tidak ada kegagalan yang terlihat

Situs ini hanya memeriksa browser yang diam, bukan cara skrip mengetik dan menunggu. Lolos di sini tidak berarti X menerima.

## Perbaikan konfigurasi yang diterapkan

| Masalah | Perbaikan |
|---|---|
| `page.waitForTimeout()` mengirim perintah CDP yang bisa dideteksi | `setTimeout` di Node |
| Zona waktu container `UTC` | `geoip: true`, mengikuti IP keluar |
| Layar 1280x900 dengan `--window-size` dipaksa | Xvfb 1920x1080, ukuran jendela diatur CloakBrowser |
| Font dasar kurang di image | paket font ditambahkan di `Dockerfile` |

Belum dikerjakan: font Windows (browser menyamar sebagai Windows di Linux). Font ini berlisensi Microsoft dan harus disalin sendiri, lihat README CloakBrowser bagian "Font Setup on Linux".

## Batasan CloakBrowser

- Binary hanya diunduh dengan `CLOAKBROWSER_LICENSE_KEY`. Patch-nya tertutup, jadi tidak bisa di-build atau di-fork.
- Binary tidak boleh didistribusikan ulang (tidak ikut di image). Melayani pihak ketiga butuh lisensi OEM/SaaS.
- Key gratis: 1 sesi bersamaan. Browser yang crash atau dimatikan paksa menahan sesi itu sampai 4 menit.
- Selalu memakai `--no-sandbox`, juga di luar Docker.
- Kredensial proxy diteruskan lewat argumen proses browser (terlihat di daftar proses).
- Xvfb masih disarankan: sebagian situs mengenali mode headless.
