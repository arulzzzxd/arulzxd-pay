# ArulzXD Pay — Official Favicon Update

Semua ikon dan favicon disimpan di `public/assets/`:
- favicon.ico
- favicon.svg
- favicon-16.png, favicon-32.png, favicon-48.png
- apple-touch-icon.png
- icon-192.png, icon-512.png
- arulzxd-official.png (gambar logo asli)

Semua halaman HTML di `public/` dan `private/admin.html` memakai URL `/assets/...`.
Pastikan Express menyajikan folder `public` sebagai static root (seperti konfigurasi proyek).
Setelah deploy, lakukan hard refresh atau bersihkan cache browser.
