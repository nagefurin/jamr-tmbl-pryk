# Tumbal Proyek

A local-first manga reader with OwOCR/Yomitan, MangaOCR, AnkiConnect, and texthooker integration.

## Development

Requires Node.js 20 or newer.

    npm install
    npm run dev

Open the local Vite URL printed by the dev server. The app is now a multi-file Svelte/TypeScript project, so it must be served over HTTP/HTTPS; opening index.html directly with the file:// protocol is not supported.

## Validate and build

    npm run check
    npm run build
    npm run preview

The production site is emitted to dist/.

## Local integrations

| Service | Default endpoint | Use |
| --- | --- | --- |
| OwOCR | ws://127.0.0.1:7331 | JSON OCR with coordinates |
| MangaOCR | ws://127.0.0.1:7441 | Text-only second pass |
| Texthooker | ws://127.0.0.1:6677 | Receive extracted text |
| AnkiConnect | http://127.0.0.1:8765 | Update the most recently added note |
| tmbl-helper.py | http://127.0.0.1:7332 | AVIF/JXL image encoding |

The helper is retained as-is. AVIF requires FFmpeg with libaom-av1; JPEG XL requires cjxl or FFmpeg with libjxl. WebP uses the browser encoder.

For AnkiConnect, allow requests from the reader's origin in AnkiConnect's CORS settings. Use the same OwOCR launch configurations as before:

    owocr -r websocket -w websocket -of json -wp 7331
    owocr -r websocket -w websocket -of text -wp 7441

## Reading features

- Load image files, folders, ZIP/CBZ archives, and EPUB books.
- Single-page, dual-page, and continuous-scroll reading; Japanese right-to-left or left-to-right order.
- Automatic publisher-combined page detection, page progress, page focus, zoom, drag panning, and fullscreen.
- OwOCR overlay with selectable text regions for Yomitan, hover/always display, grouping, geometry options, and second-pass MangaOCR.
- Configurable OCR look-ahead cache and automatic OCR.
- AnkiConnect export of the current page or spread, optional image resizing, sentence/misc fields, tags, NSFW tag, and deterministic media reuse.
- WebP, AVIF, and JXL export.
- Texthooker capture, edit, clear, copy, import/export, reverse order, alignment, and font controls.
- Saved settings, JSON import/export, reset, and offline caching.

## SoraRaw browser bridge (local development)

The opening screen includes **Browse SoraRaw**. SoraRaw requests run from a browser userscript in a normal SoraRaw tab, not from Node.js or a server-side scraper. Complete any site verification manually in that browser tab. The userscript uses the browser's current SoraRaw session to read catalog and page metadata, then transfers the selected chapter to the local JAMR development server.

### Setup

1. Start JAMR with `npm run dev` and open the printed local URL.
2. Open **Browse SoraRaw** in JAMR. Copy the pairing code shown in the Browser bridge panel.
3. Install `public/soraraw-bridge.user.js` in Tampermonkey or a compatible userscript manager. Open the local install URL at `/soraraw-bridge.user.js` to install it.
4. Open `https://soraraw.com` in another browser tab. Complete any Cloudflare or site verification yourself.
5. In the userscript panel, choose **Connect / reconnect to JAMR**. Enter the local JAMR URL and paste the pairing code.
6. Back in JAMR, choose **Sync first page**, then use **Load more titles** to page through the catalog. Select a manga and chapter to transfer it into the existing reader.

Keep the SoraRaw tab open while browsing and transferring chapters. The userscript polls the local bridge for commands; chapter images are transferred directly to the local server with two concurrent image requests and are not uploaded to SoraRaw or another remote service.

### Security and limitations

- The bridge is local-development-only. The Vite middleware accepts a random 256-bit pairing token, rejects non-loopback clients, and exposes no public server endpoint or static Pages API.
- The userscript's catalog and page-metadata fetches are same-origin browser requests with the browser's normal credentials. It does not read, copy, export, or send SoraRaw cookies.
- Chapter image requests use explicit userscript host permissions for the observed SoraRaw image API and `rawcontent.top` hosts. If SoraRaw changes these hosts, update the userscript's `@connect` metadata deliberately.
- The integration does not solve, replay, or automate Cloudflare challenges. A challenge page or upstream 403 is reported as an error; complete any required verification in the browser and retry.
- Local image transfer is capped at 40 MiB per page and 300 MiB per chapter. Only one chapter transfer is held in memory at a time.
- Static GitHub Pages builds do not include this local bridge. A hosted setup would require a separately secured bridge service and a different pairing model.

## Source notes

The metadata and image-restoration flow is informed by the public [Haruneko SoraRaw connector](https://github.com/manga-download/haruneko) (Unlicense). No Haruneko runtime dependency is added.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| A / D or Left / Right | Previous / next (respects Japanese reading order) |
| Shift + A / D | Step one source image in dual-page mode |
| W / S or Up / Down | Scroll vertically in single/scroll mode |
| Z / X | Zoom in / out |
| Shift + Z / X | Smaller zoom step |
| G | Toggle dual-page mode |
| V | Toggle continuous-scroll mode |
| Q | Toggle OCR |
| Shift + Q | Force OCR again |
| Ctrl + Q | Toggle automatic OCR |
| B | Cycle OCR display mode |
| C | Open texthooker |
| E | Open Anki export |
| O | Open options |
| F | Toggle fullscreen |
| Space | Next page |

## GitHub Pages

The build check runs automatically on every push to main. Deployment is kept as a separate manual workflow so the repository can be built and checked even before Pages has been enabled.

To publish:

1. Open the repository's **Settings → Pages**.
2. Under **Build and deployment → Source**, select **GitHub Actions**.
3. Open **Actions → Deploy GitHub Pages** and select **Run workflow**.

The deployment workflow publishes the Vite dist/ output. Vite uses the repository subpath /jamr-tmbl-pryk/ when running in GitHub Actions.

GitHub Pages is currently not enabled for this repository. Its initial activation must be done in repository Settings. The configure-pages action's automated enablement requires a separate token with repository administration/Pages permissions, not the workflow's built-in GITHUB_TOKEN.
