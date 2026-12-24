import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const isGitHubPages = process.env.GITHUB_ACTIONS === "true";
const BRIDGE_PREFIX = "/__soraraw/bridge";
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_PAGE_BYTES = 40 * 1024 * 1024;
const MAX_JOB_BYTES = 300 * 1024 * 1024;

type BridgeCommand = {
  id: string;
  type: "catalog_next" | "open_series" | "load_chapter";
  page?: number;
  slug?: string;
  chapterPath?: string;
};

type BridgeImage = { body: Buffer; contentType: string };

type BridgeJob = {
  id: string;
  title: string;
  mode: "raw" | "canva" | "canva2";
  chapterId: string;
  token?: string;
  pageCount: number;
  status: "loading" | "complete" | "failed";
  message: string;
  error?: string;
  images: Map<number, BridgeImage>;
  totalBytes: number;
  updatedAt: number;
};

function soraRawBridge(): Plugin {
  let token = "";
  let heartbeatAt = 0;
  let sourceUrl = "";
  let bridgeNotice = "";
  let catalog: Array<{ name: string; slug: string }> = [];
  let catalogPage = 0;
  let catalogHasMore = true;
  let selectedManga: unknown = null;
  let commands: BridgeCommand[] = [];
  let activeJob: BridgeJob | null = null;

  const sendJson = (response: import("node:http").ServerResponse, status: number, value: unknown) => {
    response.statusCode = status;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify(value));
  };

  const readBody = async (request: import("node:http").IncomingMessage, limit: number): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) throw new Error("Request body exceeded the local bridge size limit.");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, size);
  };

  const readJson = async (request: import("node:http").IncomingMessage, limit = MAX_JSON_BYTES): Promise<any> => {
    const body = await readBody(request, limit);
    try { return JSON.parse(body.toString("utf8")); }
    catch { throw new Error("Invalid JSON request body."); }
  };

  const authorized = (request: import("node:http").IncomingMessage): boolean => {
    const supplied = request.headers["x-jamr-bridge-token"];
    return typeof supplied === "string" && token.length > 0 && supplied === token;
  };

  return {
    name: "soraraw-browser-bridge",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        let requestUrl: URL;
        try { requestUrl = new URL(request.url || "/", "http://127.0.0.1"); }
        catch { next(); return; }
        if (!requestUrl.pathname.startsWith(BRIDGE_PREFIX)) { next(); return; }
        const remoteAddress = request.socket.remoteAddress || "";
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)) {
          response.statusCode = 403;
          response.end("The SoraRaw bridge is available only to local loopback clients.");
          return;
        }

        void (async () => {
          const path = requestUrl.pathname.slice(BRIDGE_PREFIX.length) || "/";
          const method = request.method || "GET";

          if (path === "/pair" && method === "POST") {
            const origin = request.headers.origin;
            if (origin) {
              let originUrl: URL;
              try { originUrl = new URL(origin); }
              catch { sendJson(response, 403, { error: "Invalid pairing origin." }); return; }
              if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(originUrl.hostname)) {
                sendJson(response, 403, { error: "Pairing is only allowed from the local JAMR app." });
                return;
              }
            }
            const payload = await readJson(request, 4096);
            if (typeof payload.token !== "string" || !/^[a-f0-9]{64}$/.test(payload.token)) {
              sendJson(response, 400, { error: "A 64-character hexadecimal pairing token is required." });
              return;
            }
            if (token !== payload.token) {
              heartbeatAt = 0;
              sourceUrl = "";
              bridgeNotice = "";
              catalog = [];
              catalogPage = 0;
              catalogHasMore = true;
              selectedManga = null;
              commands = [];
              activeJob = null;
            }
            token = payload.token;
            sendJson(response, 200, { ok: true });
            return;
          }

          if (!authorized(request)) {
            sendJson(response, 401, { error: "JAMR browser bridge is not paired. Pair it from the JAMR SoraRaw panel." });
            return;
          }

          if (path === "/status" && method === "GET") {
            sendJson(response, 200, {
              connected: heartbeatAt > 0 && Date.now() - heartbeatAt < 20000,
              lastSeen: heartbeatAt,
              sourceUrl,
              catalogCount: catalog.length,
              catalogPage,
              catalogHasMore,
              notice: bridgeNotice,
              manga: selectedManga,
              job: activeJob ? {
                id: activeJob.id, title: activeJob.title, status: activeJob.status,
                message: activeJob.message, error: activeJob.error,
                pageCount: activeJob.pageCount, receivedCount: activeJob.images.size,
                mode: activeJob.mode, chapterId: activeJob.chapterId, token: activeJob.token,
                updatedAt: activeJob.updatedAt
              } : null
            });
            return;
          }

          if (path === "/heartbeat" && method === "POST") {
            const payload = await readJson(request, 16 * 1024);
            heartbeatAt = Date.now();
            if (typeof payload.url === "string" && payload.url.startsWith("https://soraraw.com/")) sourceUrl = payload.url.slice(0, 2048);
            sendJson(response, 200, { ok: true });
            return;
          }

          if (path === "/catalog/reset" && method === "POST") {
            catalog = [];
            catalogPage = 0;
            catalogHasMore = true;
            commands = commands.filter((command) => command.type !== "catalog_next");
            sendJson(response, 200, { ok: true });
            return;
          }

          if (path === "/catalog" && method === "GET") {
            sendJson(response, 200, { items: catalog, page: catalogPage, hasMore: catalogHasMore });
            return;
          }

          if (path === "/catalog" && method === "POST") {
            const payload = await readJson(request);
            if (!Number.isInteger(payload.page) || payload.page < 1 || !Array.isArray(payload.items) || payload.items.length > 2000) {
              sendJson(response, 400, { error: "Invalid catalog page." });
              return;
            }
            if (payload.page !== catalogPage + 1) {
              sendJson(response, 409, { error: "Unexpected catalog page. Refresh the JAMR catalog and retry." });
              return;
            }
            const seen = new Set(catalog.map((item) => item.slug));
            for (const item of payload.items) {
              if (item && typeof item.name === "string" && typeof item.slug === "string" && !seen.has(item.slug)) {
                catalog.push({ name: item.name.slice(0, 1000), slug: item.slug.slice(0, 500) });
                seen.add(item.slug);
              }
            }
            catalogPage = payload.page;
            catalogHasMore = Boolean(payload.hasMore);
            sendJson(response, 200, { ok: true, count: catalog.length, page: catalogPage, hasMore: catalogHasMore });
            return;
          }

          if (path === "/notice" && method === "POST") {
            const payload = await readJson(request, 16 * 1024);
            bridgeNotice = typeof payload.message === "string" ? payload.message.slice(0, 2000) : "";
            sendJson(response, 200, { ok: true });
            return;
          }

          if (path === "/manga" && method === "GET") {
            sendJson(response, 200, { manga: selectedManga });
            return;
          }

          if (path === "/manga" && method === "POST") {
            const payload = await readJson(request);
            if (!payload.manga || typeof payload.manga.slug !== "string" || !Array.isArray(payload.manga.chapters)) {
              sendJson(response, 400, { error: "Invalid SoraRaw manga metadata." });
              return;
            }
            selectedManga = payload.manga;
            sendJson(response, 200, { ok: true, chapterCount: payload.manga.chapters.length });
            return;
          }

          if (path === "/commands" && method === "GET") {
            const pending = commands;
            commands = [];
            sendJson(response, 200, { commands: pending });
            return;
          }

          if (path === "/commands" && method === "POST") {
            const payload = await readJson(request, 16 * 1024);
            if (!["catalog_next", "open_series", "load_chapter"].includes(payload.type)) {
              sendJson(response, 400, { error: "Unknown browser bridge command." });
              return;
            }
            if (commands.length >= 10) {
              sendJson(response, 429, { error: "The browser command queue is full." });
              return;
            }
            const command: BridgeCommand = {
              id: crypto.randomUUID(),
              type: payload.type,
              ...(Number.isInteger(payload.page) ? { page: payload.page } : {}),
              ...(typeof payload.slug === "string" ? { slug: payload.slug.slice(0, 500) } : {}),
              ...(typeof payload.chapterPath === "string" ? { chapterPath: payload.chapterPath.slice(0, 1000) } : {})
            };
            if (command.type === "open_series" && !command.slug) {
              sendJson(response, 400, { error: "A manga slug is required." });
              return;
            }
            if (command.type === "load_chapter" && (!command.slug || !command.chapterPath)) {
              sendJson(response, 400, { error: "A manga slug and chapter path are required." });
              return;
            }
            if (command.type === "open_series") selectedManga = null;
            commands.push(command);
            sendJson(response, 202, { ok: true, commandId: command.id });
            return;
          }

          if (path === "/job" && method === "POST") {
            const payload = await readJson(request, 16 * 1024);
            if (typeof payload.id !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(payload.id) ||
                !Number.isInteger(payload.pageCount) || payload.pageCount < 1 || payload.pageCount > 1200 ||
                !["raw", "canva", "canva2"].includes(payload.mode) || typeof payload.chapterId !== "string") {
              sendJson(response, 400, { error: "Invalid chapter transfer metadata." });
              return;
            }
            activeJob = {
              id: payload.id,
              title: typeof payload.title === "string" ? payload.title.slice(0, 300) : "SoraRaw chapter",
              mode: payload.mode,
              chapterId: payload.chapterId.slice(0, 100),
              token: typeof payload.token === "string" ? payload.token.slice(0, 500) : undefined,
              pageCount: payload.pageCount,
              status: "loading",
              message: "Receiving images from the SoraRaw browser tab…",
              images: new Map(),
              totalBytes: 0,
              updatedAt: Date.now()
            };
            sendJson(response, 202, { ok: true });
            return;
          }

          const jobMatch = path.match(/^\/job\/([a-zA-Z0-9-]{8,80})(?:\/(page\/(\d+)|progress))?$/);
          if (jobMatch) {
            const jobId = jobMatch[1];
            if (!activeJob || activeJob.id !== jobId) {
              sendJson(response, 404, { error: "Chapter transfer job not found." });
              return;
            }
            const suffix = jobMatch[2] || "";
            if (suffix.startsWith("page/")) {
              const pageIndex = Number(jobMatch[3]);
              if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= activeJob.pageCount) {
                sendJson(response, 404, { error: "Chapter page index is invalid." });
                return;
              }
              if (method === "POST") {
                const body = await readBody(request, MAX_PAGE_BYTES);
                if (!body.length) { sendJson(response, 400, { error: "Empty page image." }); return; }
                const rawContentType = String(request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
                const contentType = /^image\/[a-z0-9.+-]+$/.test(rawContentType) ? rawContentType : "application/octet-stream";
                if (!contentType.startsWith("image/")) {
                  sendJson(response, 415, { error: "Only image pages can be transferred into the local reader." });
                  return;
                }
                if (activeJob.totalBytes + body.length > MAX_JOB_BYTES) {
                  sendJson(response, 413, { error: "This chapter exceeds the 300 MiB local transfer limit." });
                  return;
                }
                const previous = activeJob.images.get(pageIndex);
                if (previous) activeJob.totalBytes -= previous.body.length;
                activeJob.images.set(pageIndex, { body, contentType });
                activeJob.totalBytes += body.length;
                activeJob.message = "Received " + activeJob.images.size + " / " + activeJob.pageCount + " pages.";
                activeJob.updatedAt = Date.now();
                sendJson(response, 200, { ok: true, receivedCount: activeJob.images.size });
                return;
              }
              if (method === "GET") {
                const image = activeJob.images.get(pageIndex);
                if (!image) { sendJson(response, 404, { error: "This page has not arrived yet." }); return; }
                response.statusCode = 200;
                response.setHeader("Content-Type", image.contentType);
                response.setHeader("Content-Length", String(image.body.length));
                response.setHeader("Cache-Control", "no-store");
                response.end(image.body);
                return;
              }
            }

            if (suffix === "progress" && method === "POST") {
              const payload = await readJson(request, 16 * 1024);
              if (["loading", "complete", "failed"].includes(payload.status)) activeJob.status = payload.status;
              if (typeof payload.message === "string") activeJob.message = payload.message.slice(0, 1000);
              if (typeof payload.error === "string") activeJob.error = payload.error.slice(0, 2000);
              activeJob.updatedAt = Date.now();
              sendJson(response, 200, { ok: true });
              return;
            }

            if (!suffix && method === "GET") {
              sendJson(response, 200, {
                id: activeJob.id, title: activeJob.title, mode: activeJob.mode,
                chapterId: activeJob.chapterId, token: activeJob.token,
                pageCount: activeJob.pageCount, receivedCount: activeJob.images.size,
                status: activeJob.status, message: activeJob.message, error: activeJob.error
              });
              return;
            }
            if (!suffix && method === "DELETE") {
              activeJob = null;
              sendJson(response, 200, { ok: true });
              return;
            }
          }

          sendJson(response, 404, { error: "Unknown SoraRaw bridge endpoint." });
        })().catch((error: unknown) => {
          if (response.headersSent || response.destroyed) return;
          const message = error instanceof Error ? error.message : "Local SoraRaw bridge failed.";
          sendJson(response, message.includes("size limit") ? 413 : 400, { error: message });
        });
      });
    }
  };
}

export default defineConfig({
  base: isGitHubPages ? "/jamr-tmbl-pryk/" : "/",
  plugins: [svelte(), soraRawBridge()],
  build: { target: "es2022", sourcemap: false, assetsInlineLimit: 4096 },
  server: { host: "0.0.0.0" }
});
