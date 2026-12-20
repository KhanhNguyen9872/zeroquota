# Third-Party Notices

ZeroQuota acknowledges and depends on (or references) the following third-party open-source projects:

---

## 1. `xob0t/gotohp`

- **Repository:** https://github.com/xob0t/gotohp
- **Pinned Version:** `v0.11.1`
- **License:** MIT License
- **Usage:** Shallow-cloned at build time into `.vendor/` (not committed to this repository) to compile `gotohp-cli` as a Tauri `externalBin` sidecar for Pixel-profile Google Photos uploads, SHA-1 deduplication, Live Photos pairing, and album assignment.

```text
MIT License

Copyright (c) xob0t

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. `xob0t/Google-Photos-Toolkit`

- **Repository:** https://github.com/xob0t/Google-Photos-Toolkit
- **Pinned Version:** `v3.3.2`
- **License:** MIT License
- **Usage:** Referenced for Google Photos internal Web RPC (`batchexecute`) schemas when implementing the pure-Rust RPC client (`src-tauri/src/rpc/`) for timeline listing, quota filtering, album queries, original downloads, and trash management.

```text
MIT License

Copyright (c) xob0t

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 3. ExifTool

- **Project:** https://exiftool.org/ (by Phil Harvey)
- **Windows Package:** `OliverBetz.ExifTool` (`13.69`)
- **License:** Same terms as Perl (Artistic License / GPL) — verify exact redistribution terms before bundling an ExifTool binary in public releases.
- **Usage:** Invoked for writing EXIF/QuickTime timestamps accurately, including files whose magic bytes differ from their file extension (e.g., JPEG content stored with a `.png` extension).
