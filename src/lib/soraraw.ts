import { restoreSoraRawImage } from "./soraraw-drm";

type SoraRawChapter = {
  id: number;
  name?: string | number;
  title?: string;
  order?: number;
  path: string;
  mode: string;
  [key: string]: unknown;
};

type SoraRawManga = {
  id?: number;
  slug: string;
  name: string;
  chapters: SoraRawChapter[];
};

type BridgeStatus = {
  connected: boolean;
  lastSeen: number;
  notice?: string;
  sourceUrl: string;
  catalogCount: number;
  catalogPage: number;
  catalogHasMore: boolean;
  manga: SoraRawManga | null;
  job: {
    id: string;
    title: string;
    status: "loading" | "complete" | "failed";
    message: string;
    error?: string;
    pageCount: number;
    receivedCount: number;
    mode: "raw" | "canva" | "canva2";
    chapterId: string;
    token?: string;
  } | null;
};

type CatalogItem = { name: string; slug: string };

const BRIDGE_BASE = "/__soraraw/bridge";
const PAIRING_KEY = "soraraw_browser_bridge_token_v1";

function newPairingToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeTitle(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "SoraRaw";
}

export class SoraRawCatalog {
  private readonly panel: HTMLElement;
  private readonly root: HTMLElement;
  private readonly onRead: (files: File[]) => Promise<void>;
  private token = "";
  private items: CatalogItem[] = [];
  private catalogPage = 0;
  private catalogHasMore = true;
  private selectedManga: SoraRawManga | null = null;
  private pendingSlug = "";
  private catalogCommandPending = false;
  private loadingJobId = "";
  private lastHandledJobId = "";
  private pollTimer = 0;
  private polling = false;
  private destroyed = false;

  constructor(root: HTMLElement, onRead: (files: File[]) => Promise<void>) {
    this.root = root;
    this.panel = root.querySelector<HTMLElement>(".file-panel")!;
    this.onRead = onRead;

    try {
      this.token = localStorage.getItem(PAIRING_KEY) || "";
      if (!/^[a-f0-9]{64}$/.test(this.token)) {
        this.token = newPairingToken();
        localStorage.setItem(PAIRING_KEY, this.token);
      }
    } catch {
      this.token = newPairingToken();
    }

    this.$<HTMLInputElement>("soraSearchInput").addEventListener("input", () => this.renderCatalog());
    this.$<HTMLButtonElement>("soraLoadMore").addEventListener("click", () => void this.loadMore());
    this.$<HTMLButtonElement>("soraRefresh").addEventListener("click", () => void this.refreshCatalog());
    this.$<HTMLButtonElement>("soraPairBrowser").addEventListener("click", () => void this.pairBrowser(true));
    this.$<HTMLButtonElement>("soraCopyBridgeToken").addEventListener("click", () => void this.copyToken());
    this.$<HTMLButtonElement>("soraBackToLocal").addEventListener("click", () => this.showLocal());
    this.$<HTMLButtonElement>("soraBackToList").addEventListener("click", () => this.showCatalogList());
    this.$<HTMLFormElement>("soraUrlForm").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.openSeriesFromInput();
    });

    void this.pairBrowser(false);
    this.pollTimer = window.setInterval(() => void this.pollBridge(), 1500);
  }

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.root.querySelector<T>("#" + id);
    if (!element) throw new Error("Missing SoraRaw UI element #" + id);
    return element;
  }

  private async bridgeRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers || {});
    headers.set("X-JAMR-Bridge-Token", this.token);
    if (init.body && !headers.has("Content-Type") && !(init.body instanceof Blob)) {
      headers.set("Content-Type", "application/json");
    }
    const response = await fetch(BRIDGE_BASE + path, { ...init, headers, cache: "no-store" });
    const contentType = response.headers.get("Content-Type") || "";
    if (!contentType.includes("application/json")) {
      throw new Error("The local SoraRaw bridge is not available here. Run JAMR with npm run dev.");
    }
    const result = await response.json();
    if (!response.ok) {
      const message = typeof result === "object" && result && "error" in result
        ? String((result as { error: unknown }).error)
        : String(result || response.statusText);
      throw new Error(message);
    }
    return result as T;
  }

  private async pairBrowser(showMessage: boolean): Promise<void> {
    try {
      await this.bridgeRequest<{ ok: boolean }>("/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: this.token })
      });
      this.$("soraBridgeToken").textContent = this.token;
      if (showMessage) this.setStatus("JAMR is paired. Copy the code into the SoraRaw userscript's Connect dialog.");
    } catch (error) {
      if (showMessage) this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async copyToken(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.token);
      this.setStatus("Pairing code copied. Paste it into the SoraRaw userscript.");
    } catch {
      this.setStatus("Clipboard access was blocked. Select and copy the pairing code shown above.", true);
    }
  }

  async open(): Promise<void> {
    if (this.destroyed) return;
    this.$("localFilesView").hidden = true;
    this.$("soraRawView").hidden = false;
    this.panel.classList.add("sora-mode");
    await this.pairBrowser(false);
    await this.pollBridge();
    this.$<HTMLInputElement>("soraSearchInput").focus();
  }

  private showLocal(): void {
    this.$("soraRawView").hidden = true;
    this.$("localFilesView").hidden = false;
    this.panel.classList.remove("sora-mode");
  }

  private showCatalogList(): void {
    this.selectedManga = null;
    this.pendingSlug = "";
    this.$("soraDetailPanel").hidden = true;
    this.$("soraCatalogPanel").hidden = false;
    this.renderCatalog();
  }

  private setStatus(message: string, error = false): void {
    const status = this.$("soraStatus");
    status.textContent = message;
    status.classList.toggle("error", error);
  }

  private async requestCommand(type: "catalog_next" | "open_series" | "load_chapter", payload: Record<string, unknown> = {}): Promise<{ commandId: string }> {
    return this.bridgeRequest<{ commandId: string }>("/commands", {
      method: "POST",
      body: JSON.stringify({ type, ...payload })
    });
  }

  private async refreshCatalog(): Promise<void> {
    try {
      await this.pairBrowser(false);
      await this.bridgeRequest("/catalog/reset", { method: "POST" });
      this.items = [];
      this.catalogPage = 0;
      this.catalogHasMore = true;
      await this.requestCommand("catalog_next", { page: 1 });
      this.catalogCommandPending = true;
      this.renderCatalog();
      this.setStatus("Requested catalog page 1 from the SoraRaw browser tab…");
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async loadMore(): Promise<void> {
    if (this.catalogCommandPending || !this.catalogHasMore) return;
    try {
      await this.requestCommand("catalog_next", { page: this.catalogPage + 1 });
      this.catalogCommandPending = true;
      this.$<HTMLButtonElement>("soraLoadMore").disabled = true;
      this.setStatus("Waiting for the SoraRaw browser tab to load catalog page " + (this.catalogPage + 1) + "…");
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private renderCatalog(): void {
    const grid = this.$("soraMangaGrid");
    grid.replaceChildren();
    const query = this.$<HTMLInputElement>("soraSearchInput").value.trim().toLocaleLowerCase();
    const filtered = this.items.filter((item) =>
      item.name.toLocaleLowerCase().includes(query) || item.slug.toLocaleLowerCase().includes(query)
    );
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "sora-empty";
      empty.textContent = this.items.length
        ? "No loaded titles match. Load another catalog page to search more."
        : "No titles loaded yet. Connect the userscript on a SoraRaw browser tab, then refresh the catalog.";
      grid.appendChild(empty);
      return;
    }
    for (const manga of filtered) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "sora-manga-card";
      const title = document.createElement("span");
      title.className = "sora-manga-title";
      title.textContent = manga.name;
      const slug = document.createElement("span");
      slug.className = "sora-manga-slug";
      slug.textContent = manga.slug;
      card.append(title, slug);
      card.addEventListener("click", () => void this.openSeries(manga.slug));
      grid.appendChild(card);
    }
  }

  private async openSeriesFromInput(): Promise<void> {
    const value = this.$<HTMLInputElement>("soraUrlInput").value.trim();
    if (!value) return;
    let url: URL;
    try { url = new URL(value); }
    catch {
      this.setStatus("Paste a full SoraRaw manga URL.", true);
      return;
    }
    if (url.origin !== "https://soraraw.com" || !/^\/manga\/[^/]+\/?$/.test(url.pathname)) {
      this.setStatus("Use a SoraRaw series URL, not a chapter or another website.", true);
      return;
    }
    const slug = url.pathname.split("/").filter(Boolean)[1];
    await this.openSeries(slug);
  }

  private async openSeries(slug: string): Promise<void> {
    try {
      this.pendingSlug = slug;
      this.selectedManga = null;
      this.$("soraCatalogPanel").hidden = true;
      this.$("soraDetailPanel").hidden = false;
      this.$("soraChapterList").replaceChildren();
      this.$("soraDetailTitle").textContent = slug;
      this.setStatus("Requesting manga details from the SoraRaw browser tab…");
      await this.requestCommand("open_series", { slug });
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private renderChapters(manga: SoraRawManga): void {
    const list = this.$("soraChapterList");
    list.replaceChildren();
    const chapters = manga.chapters.filter((chapter) => chapter?.path && chapter.mode !== "spoiler");
    if (!chapters.length) {
      this.setStatus("No readable chapters were found.", true);
      return;
    }
    chapters.forEach((chapter, index) => {
      const label = chapter.name ?? chapter.title ?? chapter.order ?? (index + 1);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "sora-chapter-button";
      button.textContent = "Chapter " + String(label);
      button.addEventListener("click", () => void this.openChapter(chapter));
      list.appendChild(button);
    });
  }

  private async openChapter(chapter: SoraRawChapter): Promise<void> {
    try {
      const slug = this.selectedManga?.slug || this.pendingSlug;
      if (!slug) throw new Error("Select a manga before opening a chapter.");
      const command = await this.requestCommand("load_chapter", { slug, chapterPath: chapter.path });
      this.loadingJobId = command.commandId;
      this.lastHandledJobId = "";
      this.setStatus("Chapter requested. Keep the SoraRaw browser tab open while its images are transferred.");
      const buttons = Array.from(this.$("soraChapterList").querySelectorAll<HTMLButtonElement>("button"));
      buttons.forEach((button) => { button.disabled = true; });
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async receiveCompletedJob(job: NonNullable<BridgeStatus["job"]>): Promise<void> {
    if (this.lastHandledJobId === job.id || this.loadingJobId && this.loadingJobId !== job.id) return;
    this.lastHandledJobId = job.id;
    try {
      this.setStatus("Receiving " + job.pageCount + " restored reader pages…");
      const files: File[] = [];
      for (let index = 0; index < job.pageCount; index++) {
        const response = await fetch(BRIDGE_BASE + "/job/" + encodeURIComponent(job.id) + "/page/" + index, {
          headers: { "X-JAMR-Bridge-Token": this.token },
          cache: "no-store"
        });
        if (!response.ok) throw new Error("Local bridge could not provide page " + (index + 1) + ".");
        let blob = await response.blob();
        if (job.mode === "canva" || job.mode === "canva2") {
          blob = await restoreSoraRawImage(blob, job.mode, job.chapterId, job.token);
        }
        const extension = job.mode === "raw"
          ? (blob.type.includes("jpeg") ? "jpg" : blob.type.includes("png") ? "png" : blob.type.includes("avif") ? "avif" : blob.type.includes("gif") ? "gif" : "webp")
          : "png";
        const filename = String(index + 1).padStart(4, "0") + "." + extension;
        const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
        Object.defineProperty(file, "relativePath", { value: job.title + "/" + filename, configurable: true });
        files.push(file);
        this.setStatus("Preparing reader pages " + (index + 1) + " / " + job.pageCount + "…");
      }
      await this.bridgeRequest("/job/" + encodeURIComponent(job.id), { method: "DELETE" });
      this.loadingJobId = "";
      await this.onRead(files);
      this.$("soraChapterList").querySelectorAll("button").forEach((button) => {
        (button as HTMLButtonElement).disabled = false;
      });
    } catch (error) {
      this.lastHandledJobId = "";
      this.loadingJobId = "";
      this.$("soraChapterList").querySelectorAll("button").forEach((button) => {
        (button as HTMLButtonElement).disabled = false;
      });
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async pollBridge(): Promise<void> {
    if (this.polling || this.destroyed) return;
    this.polling = true;
    try {
      const status = await this.bridgeRequest<BridgeStatus>("/status");
      const catalog = await this.bridgeRequest<{ items: CatalogItem[]; page: number; hasMore: boolean }>("/catalog");
      if (catalog.page !== this.catalogPage || catalog.items.length !== this.items.length) {
        this.items = catalog.items;
        this.catalogPage = catalog.page;
        this.catalogHasMore = catalog.hasMore;
        this.catalogCommandPending = false;
        this.renderCatalog();
      }
      if (status.manga?.slug && status.manga.slug === this.pendingSlug &&
          status.manga !== this.selectedManga) {
        this.selectedManga = status.manga;
        this.pendingSlug = "";
        this.$("soraDetailTitle").textContent = status.manga.name || status.manga.slug;
        this.renderChapters(status.manga);
        const readableCount = status.manga.chapters.filter((chapter) => chapter?.path && chapter.mode !== "spoiler").length;
        this.setStatus(readableCount + " readable chapters listed.");
      }

      const statusText = status.connected
        ? "Browser connected · " + status.sourceUrl.replace("https://soraraw.com", "SoraRaw")
        : "Waiting for the SoraRaw userscript. Keep a SoraRaw tab open and connect it using the pairing code above.";
      this.$("soraBridgeStatus").textContent = statusText;
      if (status.notice) {
        this.setStatus(status.notice, /blocked|failed|error|403|challenge/i.test(status.notice));
        if (this.loadingJobId) {
          this.loadingJobId = "";
          this.$("soraChapterList").querySelectorAll("button").forEach((button) => {
            (button as HTMLButtonElement).disabled = false;
          });
        }
        await this.bridgeRequest("/notice", { method: "POST", body: JSON.stringify({ message: "" }) });
      }
      if (status.job) {
        if (status.job.status === "complete") await this.receiveCompletedJob(status.job);
        else if (status.job.status === "failed" && (!this.loadingJobId || status.job.id === this.loadingJobId) && this.lastHandledJobId !== status.job.id) {
          this.lastHandledJobId = status.job.id;
          this.loadingJobId = "";
          this.setStatus(status.job.error || status.job.message || "Chapter transfer failed.", true);
          this.$("soraChapterList").querySelectorAll("button").forEach((button) => { (button as HTMLButtonElement).disabled = false; });
        } else if (status.job.status === "loading" && status.job.id === this.loadingJobId) {
          this.setStatus(status.job.message);
        }
      }
      if (catalog.items.length && this.catalogPage > 0 && !this.selectedManga && !this.pendingSlug) {
        // Keep the catalog state visible while the browser source heartbeat updates.
      }
      if (!status.connected && !catalog.items.length) {
        this.setStatus("Pair the userscript on SoraRaw, then request the first catalog page.");
      }
      this.$<HTMLButtonElement>("soraLoadMore").disabled = !status.connected || !this.catalogHasMore || this.catalogCommandPending;
      this.$<HTMLButtonElement>("soraLoadMore").textContent = this.catalogHasMore ? "Load more titles" : "End of catalog";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.$("soraBridgeStatus").textContent = "Local bridge unavailable: " + message;
    } finally {
      this.polling = false;
    }
  }

  destroy(): void {
    this.destroyed = true;
    window.clearInterval(this.pollTimer);
  }
}
