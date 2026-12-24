// ==UserScript==
// @name         SoraRaw ↔ JAMR Browser Bridge
// @namespace    https://github.com/nagefurin/jamr-tmbl-pryk
// @version      0.1.0
// @description  Sends SoraRaw catalog and chapter pages to your local JAMR reader after normal browser access.
// @match        https://soraraw.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @connect      api.mangarawgo.site
// @connect      rawcontent.top
// @connect      *.rawcontent.top
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  const STORAGE_ORIGIN = "jamr-soraraw-origin";
  const STORAGE_TOKEN = "jamr-soraraw-token";
  const IMAGE_LIST_KEY = "/fuCkYou!!!";
  const IMAGE_PATH_SECRET = "202508055d0db38bae2e86cc41649f90";
  const ROOT_ID = "jamr-soraraw-bridge";
  let config = null;
  let polling = false;
  let commandBusy = false;
  let heartbeatTimer = 0;
  let commandTimer = 0;

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  function setStatus(message, error = false) {
    const label = document.getElementById(ROOT_ID + "-status");
    if (!label) return;
    label.textContent = message;
    label.style.color = error ? "#fca5a5" : "#bbf7d0";
  }

  function localRequest(path, options = {}) {
    if (!config) return Promise.reject(new Error("Connect the JAMR bridge first."));
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: options.method || "GET",
        url: config.origin + "/__soraraw/bridge" + path,
        headers: {
          "X-JAMR-Bridge-Token": config.token,
          ...(options.contentType ? { "Content-Type": options.contentType } : {})
        },
        data: options.data,
        responseType: options.responseType || "text",
        timeout: options.timeout || 45000,
        onload: (response) => {
          if (response.status < 200 || response.status >= 300) {
            let message = response.responseText || ("Local JAMR bridge returned HTTP " + response.status);
            try { message = JSON.parse(message).error || message; } catch { /* Plain-text response. */ }
            reject(new Error(String(message)));
            return;
          }
          resolve(response);
        },
        onerror: () => reject(new Error("Could not reach the local JAMR bridge. Check that npm run dev is running.")),
        ontimeout: () => reject(new Error("Timed out while contacting the local JAMR bridge."))
      });
    });
  }

  async function localJson(path, method, value) {
    const response = await localRequest(path, {
      method,
      contentType: "application/json",
      data: value === undefined ? undefined : JSON.stringify(value),
      responseType: "text"
    });
    return response.responseText ? JSON.parse(response.responseText) : {};
  }

  async function sameOriginFetch(path, accept = "text/html,application/json") {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw new Error("The SoraRaw page request must remain on the current site.");
    const response = await window.fetch(url.toString(), {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: accept }
    });
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok) {
      const body = await response.text();
      if (/just a moment|cf_chl|challenge-platform/i.test(body)) {
        throw new Error("SoraRaw's Cloudflare browser verification is still active. Complete it in this tab, then retry.");
      }
      throw new Error("SoraRaw returned HTTP " + response.status + " for " + url.pathname + ".");
    }
    if (/text\/html/i.test(contentType) && accept.includes("application/json")) {
      throw new Error("SoraRaw returned an HTML verification page instead of JSON.");
    }
    return { response, contentType };
  }

  async function sameOriginJson(path) {
    const { response } = await sameOriginFetch(path, "application/json");
    const text = await response.text();
    if (/just a moment|cf_chl|challenge-platform/i.test(text)) {
      throw new Error("SoraRaw's Cloudflare browser verification is still active. Complete it in this tab, then retry.");
    }
    try { return JSON.parse(text); }
    catch { throw new Error("SoraRaw did not return valid JSON for " + path + "."); }
  }

  async function sameOriginPageProps(path) {
    const { response } = await sameOriginFetch(path, "text/html");
    const html = await response.text();
    if (/just a moment|cf_chl|challenge-platform/i.test(html)) {
      throw new Error("SoraRaw's Cloudflare browser verification is still active. Complete it in this tab, then retry.");
    }
    const match = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) throw new Error("SoraRaw page metadata was not found. The page layout may have changed.");
    const next = JSON.parse(match[1]);
    if (!next?.props?.pageProps?.data) throw new Error("SoraRaw did not return its expected page data.");
    return next.props.pageProps;
  }

  function gmRequest(url, responseType = "text", headers = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url,
        headers,
        responseType,
        timeout: 45000,
        onload: (response) => {
          if (response.status < 200 || response.status >= 300) {
            let hint = "HTTP " + response.status;
            if (response.responseText && /just a moment|cf_chl|challenge-platform/i.test(response.responseText)) {
              hint += " (Cloudflare browser verification)";
            }
            reject(new Error("SoraRaw resource request failed for " + new URL(url).hostname + ": " + hint));
            return;
          }
          resolve(response);
        },
        onerror: () => reject(new Error("Browser request failed for " + new URL(url).hostname + ". Check userscript @connect permissions.")),
        ontimeout: () => reject(new Error("Timed out requesting " + new URL(url).hostname + "."))
      });
    });
  }

  function base64UrlToBytes(value) {
    let normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/").trim();
    normalized = normalized.padEnd(normalized.length + ((4 - normalized.length % 4) % 4), "=");
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function xorBytes(bytes, key) {
    const output = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) output[i] = bytes[i] ^ key[i % key.length];
    return output;
  }

  function decodeImageManifest(encoded) {
    const bytes = xorBytes(base64UrlToBytes(encoded), new TextEncoder().encode(IMAGE_LIST_KEY));
    const parsed = JSON.parse(new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").replace(/\u0000/g, "").trim());
    if (!Array.isArray(parsed)) throw new Error("SoraRaw returned an invalid chapter image list.");
    return parsed;
  }

  function bytesFromHex(value) {
    const clean = String(value || "").trim();
    if (!/^(?:[a-f0-9]{2})+$/i.test(clean)) throw new Error("SoraRaw returned an invalid chapter UUID.");
    const bytes = new Uint8Array(clean.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }

  async function decodeImageFilename(encoded, uuid) {
    if (/^https?:\/\//i.test(encoded)) return encoded;
    const cipher = xorBytes(base64UrlToBytes(encoded), new TextEncoder().encode(IMAGE_PATH_SECRET));
    if (cipher.length <= 16) throw new Error("SoraRaw returned an invalid encrypted image path.");
    const key = await crypto.subtle.importKey("raw", bytesFromHex(uuid), { name: "AES-CTR" }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CTR", counter: cipher.slice(0, 16), length: 128 },
      key,
      cipher.slice(16)
    );
    return new TextDecoder().decode(plain);
  }

  function getChapterUrl(manga, chapter) {
    const path = String(chapter.path || "");
    if (/^https:\/\//i.test(path)) {
      const parsed = new URL(path);
      if (parsed.origin !== location.origin) throw new Error("Chapter path points outside SoraRaw.");
      return parsed.pathname;
    }
    if (path.startsWith("/manga/")) return path;
    const normalized = path.replace("-ch-", "/ch-");
    return normalized.startsWith("/") ? normalized : "/manga/" + normalized;
  }

  async function fetchApiJson(url) {
    const response = await gmRequest(url, "text");
    try { return JSON.parse(response.responseText); }
    catch { throw new Error("SoraRaw image API returned invalid JSON."); }
  }

  async function sendNotice(message) {
    try { await localJson("/notice", "POST", { message: String(message).slice(0, 1800) }); }
    catch (error) { console.warn("[JAMR SoraRaw bridge]", error); }
  }

  async function syncCatalog(page) {
    setStatus("Reading SoraRaw catalog page " + page + " in this browser…");
    let items = [];
    try {
      const payload = await sameOriginJson("/mangas_" + page + ".json");
      items = Array.isArray(payload.list) ? payload.list.filter((item) => item?.name && item?.slug) : [];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (page === 1 || !/HTTP 404/.test(message)) throw error;
    }
    await localJson("/catalog", "POST", { page, items, hasMore: items.length > 0 });
    setStatus(items.length ? "Sent " + items.length + " titles from catalog page " + page + "." : "Catalog is up to date.");
  }

  async function syncManga(slug) {
    if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error("Invalid SoraRaw manga slug.");
    setStatus("Reading manga details in this browser…");
    const props = await sameOriginPageProps("/manga/" + encodeURIComponent(slug));
    const manga = props.data?.manga;
    if (!manga || !Array.isArray(manga.chapters)) throw new Error("SoraRaw did not return a chapter list.");
    await localJson("/manga", "POST", { manga });
    setStatus("Sent " + manga.chapters.length + " chapters for " + (manga.name || slug) + ".");
  }

  async function getImagePages(chapter) {
    const config = await sameOriginJson("/config.json");
    if (!config.apiImage) throw new Error("SoraRaw config.json did not provide an image API.");
    const apiBase = new URL(config.apiImage, location.origin);
    if (apiBase.protocol !== "https:") throw new Error("SoraRaw returned an unsupported image API URL.");
    const manifestUrl = new URL(
      String(chapter.manga_id) + "/" + String(chapter.id) + ".json",
      apiBase.toString().replace(/\/+$/, "") + "/"
    );
    const manifest = await fetchApiJson(manifestUrl.toString());
    if (!manifest?.d) throw new Error("SoraRaw image manifest did not contain an encrypted page list.");

    const pageData = decodeImageManifest(manifest.d);
    const pages = [];
    for (const page of pageData) {
      const candidates = [
        { key: "t", host: chapter._t },
        { key: "p", host: chapter._p },
        { key: "d", host: chapter._d },
        { key: "b", host: chapter._b }
      ];
      const urls = [];
      for (const source of candidates) {
        if (!page[source.key] || !source.host) continue;
        const decoded = await decodeImageFilename(String(page[source.key]), chapter.uuid);
        const imageUrl = /^https?:\/\//i.test(decoded)
          ? decoded
          : new URL(decoded.replace(/^\/+/, ""), String(source.host).replace(/\/+$/, "") + "/").toString();
        if (new URL(imageUrl).protocol !== "https:") throw new Error("SoraRaw returned a non-HTTPS image URL.");
        if (!urls.includes(imageUrl)) urls.push(imageUrl);
      }
      if (urls.length) pages.push({ url: urls[0], mirrors: urls.slice(1) });
    }
    if (!pages.length) throw new Error("No usable page URLs were found in the SoraRaw chapter manifest.");
    return pages;
  }

  async function uploadPage(jobId, index, page) {
    const urls = [page.url, ...(page.mirrors || [])];
    let lastError = null;
    for (const url of urls) {
      try {
        const image = await gmRequest(url, "arraybuffer", { Referer: "https://soraraw.com/" });
        const buffer = image.response;
        if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength) throw new Error("SoraRaw returned an empty image for page " + (index + 1) + ".");
        let contentType = (image.responseHeaders.match(/content-type:\s*([^\r\n]+)/i)?.[1] || "").split(";")[0].trim().toLowerCase();
        if (/text\/html/i.test(contentType)) {
          const beginning = new TextDecoder().decode(new Uint8Array(buffer).slice(0, 2048));
          if (/just a moment|cf_chl|challenge-platform/i.test(beginning)) {
            throw new Error("Cloudflare browser verification blocked an image host. No challenge was automated.");
          }
          throw new Error("The image host returned HTML instead of an image.");
        }
        if (!contentType.startsWith("image/")) {
          const extension = new URL(url).pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
          const mimeByExtension = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", avif: "image/avif", gif: "image/gif", bmp: "image/bmp" };
          contentType = mimeByExtension[extension] || "";
        }
        if (!contentType.startsWith("image/")) throw new Error("The image host did not return an image content type.");
        await localRequest("/job/" + encodeURIComponent(jobId) + "/page/" + index, {
          method: "POST",
          contentType,
          data: buffer,
          responseType: "text",
          timeout: 90000
        });
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError || new Error("No SoraRaw image mirror was available for page " + (index + 1) + ".");
  }
  async function loadChapter(command) {
    const { slug, chapterPath } = command;
    if (!slug || !chapterPath) throw new Error("Chapter command is missing its manga or chapter path.");
    setStatus("Reading chapter metadata in this browser…");

    const props = await sameOriginPageProps(getChapterUrl({ slug }, { path: chapterPath }));
    const chapter = props.data?.chapter;
    if (!chapter?.id || !chapter?.manga_id || !chapter?.uuid) throw new Error("SoraRaw chapter metadata is incomplete.");
    const manga = props.data?.manga;
    const pages = await getImagePages(chapter);
    const mode = chapter.mode === "canva" || chapter.mode === "canva2" ? chapter.mode : "raw";
    const title = String((manga?.name || slug) + " " + (chapter.name ?? chapter.title ?? chapter.order ?? "")).replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 100);
    await localJson("/job", "POST", {
      id: command.id,
      title: title || "SoraRaw chapter",
      mode,
      chapterId: String(chapter.id),
      token: chapter.token || "",
      pageCount: pages.length
    });

    let cursor = 0;
    let completed = 0;
    let firstError = null;
    const worker = async () => {
      while (!firstError && cursor < pages.length) {
        const index = cursor++;
        try {
          setStatus("Transferring chapter images " + (completed + 1) + " / " + pages.length + "…");
          await uploadPage(command.id, index, pages[index]);
          completed++;
          await localJson("/job/" + encodeURIComponent(command.id) + "/progress", "POST", {
            status: "loading",
            message: "Received " + completed + " / " + pages.length + " pages."
          });
        } catch (error) {
          firstError = error instanceof Error ? error : new Error(String(error));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, pages.length) }, () => worker()));
    if (firstError) throw firstError;
    await localJson("/job/" + encodeURIComponent(command.id) + "/progress", "POST", {
      status: "complete",
      message: "All " + pages.length + " chapter images transferred."
    });
    setStatus("Chapter images sent to JAMR.");
  }

  async function handleCommand(command) {
    if (command.type === "catalog_next") return syncCatalog(command.page);
    if (command.type === "open_series") return syncManga(command.slug);
    if (command.type === "load_chapter") return loadChapter(command);
    throw new Error("Unknown JAMR browser bridge command.");
  }

  async function heartbeat() {
    if (!config) return;
    try {
      await localJson("/heartbeat", "POST", { url: location.href });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  async function pollCommands() {
    if (!config || commandBusy) return;
    commandBusy = true;
    try {
      await heartbeat();
      const result = await localJson("/commands", "GET");
      const commands = Array.isArray(result.commands) ? result.commands : [];
      for (const command of commands) {
        try {
          await handleCommand(command);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (command.type === "load_chapter") {
            try {
              await localJson("/job/" + encodeURIComponent(command.id) + "/progress", "POST", {
                status: "failed", error: message, message: "Chapter transfer failed."
              });
            } catch {
              await sendNotice(message);
            }
          } else {
            await sendNotice(message);
          }
          setStatus(message, true);
        }
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), true);
    } finally {
      commandBusy = false;
    }
  }

  function startPolling() {
    if (polling) return;
    polling = true;
    window.clearInterval(heartbeatTimer);
    window.clearInterval(commandTimer);
    void pollCommands();
    heartbeatTimer = window.setInterval(() => void heartbeat(), 7000);
    commandTimer = window.setInterval(() => void pollCommands(), 1800);
  }

  async function connect() {
    const storedOrigin = GM_getValue(STORAGE_ORIGIN, "http://127.0.0.1:5173");
    const storedToken = GM_getValue(STORAGE_TOKEN, "");
    const originInput = window.prompt("JAMR local URL (the npm run dev address):", storedOrigin);
    if (!originInput) return;
    const tokenInput = window.prompt("Paste the pairing code shown in JAMR:", storedToken);
    if (!tokenInput) return;
    let origin;
    try {
      const parsed = new URL(originInput.trim());
      if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
        throw new Error("Use the local JAMR address, such as http://127.0.0.1:5173.");
      }
      origin = parsed.origin;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error), true);
      return;
    }
    const token = tokenInput.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(token)) {
      setStatus("The pairing code must be 64 hexadecimal characters.", true);
      return;
    }
    config = { origin, token };
    try {
      await localJson("/status", "GET");
      GM_setValue(STORAGE_ORIGIN, origin);
      GM_setValue(STORAGE_TOKEN, token);
      setStatus("Connected. Keep this SoraRaw tab open; JAMR can now request catalog entries and chapters.");
      startPolling();
    } catch (error) {
      config = null;
      setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  function createUi() {
    if (document.getElementById(ROOT_ID)) return;
    const root = document.createElement("div");
    root.id = ROOT_ID;
    root.style.cssText = [
      "position:fixed", "right:18px", "bottom:18px", "z-index:2147483647",
      "width:min(340px,calc(100vw - 36px))", "padding:13px",
      "border:1px solid rgba(255,255,255,.2)", "border-radius:12px",
      "background:rgba(20,20,24,.96)", "color:#fff",
      "font:12px/1.5 system-ui,sans-serif", "box-shadow:0 12px 40px rgba(0,0,0,.35)"
    ].join(";");
    const title = document.createElement("strong");
    title.textContent = "JAMR · SoraRaw browser bridge";
    title.style.cssText = "display:block;margin-bottom:8px;font-size:13px";
    const status = document.createElement("div");
    status.id = ROOT_ID + "-status";
    status.textContent = "Not connected to JAMR.";
    status.style.cssText = "min-height:36px;color:#a1a1aa;margin-bottom:9px";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Connect / reconnect to JAMR";
    button.style.cssText = "width:100%;padding:9px 12px;border:0;border-radius:8px;background:#6862e8;color:white;font-weight:650;cursor:pointer";
    button.addEventListener("click", () => void connect());
    const note = document.createElement("div");
    note.textContent = "No Cloudflare challenge is automated. Complete any site verification in this browser tab first.";
    note.style.cssText = "margin-top:8px;color:#a1a1aa;font-size:10px";
    root.append(title, status, button, note);
    document.body.appendChild(root);
  }

  function initialize() {
    createUi();
    const origin = GM_getValue(STORAGE_ORIGIN, "");
    const token = GM_getValue(STORAGE_TOKEN, "");
    if (origin && /^[a-f0-9]{64}$/.test(token)) {
      config = { origin, token };
      void localJson("/status", "GET").then(() => {
        setStatus("Reconnect detected. Waiting for JAMR commands…");
        startPolling();
      }).catch(() => {
        config = null;
        setStatus("Pairing expired or JAMR is not running. Click Connect / reconnect.", true);
      });
    }
  }

  initialize();
})();
