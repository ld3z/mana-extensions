import {
  CatalogRating,
  DefinedLanguages,
  SectionStyle,
  type Chapter,
  type ChapterData,
  type ChapterSource,
  type Content,
  type CoverRequestHandler,
  type DeepLinkContext,
  type Highlight,
  type HttpClient,
  type ImageRequest,
  type PageLink,
  type PageLinkResolver,
  type PageRequestHandler,
  type PageSection,
  type PagedSearchResult,
  type ResolvedPageSection,
  type SearchProvider,
  type SearchRequest,
  type SourceConfig,
  type SourceInfo,
} from "@mana-app/types";

import { buildClient, imageClient, IMAGE_ACCEPT } from "../common/http.ts";
import {
  absoluteUrl,
  chaptersFromSeries,
  contentFromSeries,
  highlightFromHistory,
  isInlineChapterId,
  pageSrc,
  seriesApiPath,
  seriesPath,
} from "./parsers.ts";
import { BASE_URL, ListID, SEARCH_FALLBACK_MSG, type HistoryEntry, type SeriesDto } from "./model.ts";

const info: SourceInfo = {
  id: "moe.cubari",
  name: "Cubari",
  version: "1.0.0",
  description: "Proxy reader for Cubari.moe series, Imgur albums, Reddit galleries, and GitHub JSON.",
  website: BASE_URL,
  rating: CatalogRating.MIXED,
  supportedLanguages: [DefinedLanguages.UNIVERSAL],
  thumbnail: `${BASE_URL}/static/logo.png`,
  developers: [{ name: "ldez", github: "https://github.com/ld3z/mana-extensions" }],
};

const config: SourceConfig = {
  owningLinks: [
    "cubari.moe",
    "imgur.com",
    "reddit.com",
    "www.reddit.com",
    "imgchest.com",
    "catbox.moe",
    "raw.githubusercontent.com",
    "gist.githubusercontent.com",
  ],
};

function bytesToBase64Url(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    output += alphabet[(triple >> 18) & 63];
    output += alphabet[(triple >> 12) & 63];
    output += b === undefined ? "" : alphabet[(triple >> 6) & 63];
    output += c === undefined ? "" : alphabet[triple & 63];
  }
  return output.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of input) {
    const cp = char.codePointAt(0)!;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return Uint8Array.from(bytes);
}

export class Target
  implements ChapterSource, SearchProvider, PageLinkResolver, CoverRequestHandler, PageRequestHandler
{
  readonly info = info;
  readonly config = config;

  private client: HttpClient | undefined;
  private images: HttpClient | undefined;

  private get http(): HttpClient {
    this.client ??= buildClient({
      baseUrl: BASE_URL,
      json: true,
      requests: 4,
      interval: 1,
      sendOrigin: false,
    });
    return this.client;
  }

  private get imageHttp(): HttpClient {
    this.images ??= imageClient({
      referer: `${BASE_URL}/`,
      accept: IMAGE_ACCEPT,
      "accept-language": "en-US,en;q=0.9",
    });
    return this.images;
  }

  getCoverTransport(_request: ImageRequest): HttpClient {
    return this.imageHttp;
  }

  getPageTransport(_request: ImageRequest): HttpClient {
    return this.imageHttp;
  }

  async getSectionsForPage(_link: PageLink): Promise<PageSection[]> {
    return [
      {
        id: ListID.Pinned,
        title: "Pinned",
        style: SectionStyle.SimpleHero,
      },
      {
        id: ListID.History,
        title: "History",
        style: SectionStyle.DetailedVerticalListGrouped,
      },
    ];
  }

  async resolvePageSection(_link: PageLink, sectionID: string): Promise<ResolvedPageSection> {
    const history = await this.fetchHistory();
    if (sectionID === ListID.Pinned) {
      return {
        items: history.filter((entry) => entry.pinned).map(highlightFromHistory),
      };
    }
    if (sectionID === ListID.History) {
      return {
        items: history.filter((entry) => !entry.pinned).map(highlightFromHistory),
      };
    }
    return { items: [] };
  }

  async search(request: SearchRequest): Promise<PagedSearchResult> {
    const query = request.query?.trim() ?? "";

    if (!query) {
      const history = await this.fetchHistory();
      return { results: history.map(highlightFromHistory), isLastPage: true };
    }

    if (query.toLowerCase().startsWith("cubari:")) {
      const path = query.slice("cubari:".length).replace(/^\/+/, "");
      const [source, ...slugParts] = path.split("/");
      if (!source || slugParts.length === 0) {
        throw new Error(SEARCH_FALLBACK_MSG);
      }
      const content = await this.fetchSeriesHighlight(`${source}/${slugParts.join("/")}`);
      return { results: [content], isLastPage: true };
    }

    const parsed = this.parseExternalUrl(query);
    if (parsed) {
      const content = await this.fetchSeriesHighlight(`${parsed.source}/${parsed.slug}`);
      return { results: [content], isLastPage: true };
    }

    const history = await this.fetchHistory();
    const results = history
      .filter((entry) => entry.title.toLowerCase().includes(query.toLowerCase()))
      .map(highlightFromHistory);

    if (results.length === 0) {
      throw new Error(SEARCH_FALLBACK_MSG);
    }

    return { results, isLastPage: true };
  }

  async getContent(contentId: string): Promise<Content> {
    const series = await this.fetchSeries(contentId);
    return contentFromSeries(series, contentId);
  }

  async getChapters(contentId: string): Promise<Chapter[]> {
    const series = await this.fetchSeries(contentId);
    return chaptersFromSeries(series, contentId);
  }

  async getChapterData(contentId: string, chapterId: string): Promise<ChapterData> {
    const pages = await this.fetchPages(contentId, chapterId);
    return { pages: pages.map((url) => ({ url })) };
  }

  async handleURL(url: string): Promise<DeepLinkContext | null> {
    const parsed = this.parseExternalUrl(url);
    if (!parsed) return null;
    const contentId = `${parsed.source}/${parsed.slug}`;
    try {
      return { content: await this.fetchSeriesHighlight(contentId) };
    } catch {
      return {
        content: {
          id: contentId,
          title: contentId,
          cover: "",
          webUrl: absoluteUrl(seriesPath(contentId)),
        },
      };
    }
  }

  private async fetchSeries(contentId: string): Promise<SeriesDto> {
    const response = await this.http.get(seriesApiPath(contentId));
    return (await response.json()) as SeriesDto;
  }

  private async fetchSeriesHighlight(contentId: string): Promise<Highlight> {
    const series = await this.fetchSeries(contentId);
    void this.tagHistory(contentId).catch(() => undefined);
    return {
      id: contentId,
      title: series.title,
      cover: series.coverUrl || series.cover || "",
      webUrl: absoluteUrl(seriesPath(contentId)),
      subtitle: [series.author, series.artist].filter(Boolean).join(" · ") || undefined,
    };
  }

  private async fetchPages(contentId: string, chapterId: string): Promise<string[]> {
    if (!isInlineChapterId(chapterId)) {
      const path = chapterId.startsWith("/") ? chapterId : `/${chapterId}`;
      const response = await this.http.get(path);
      const payload = await response.json();
      if (!Array.isArray(payload)) {
        throw new Error("Cubari chapter pages were not an array");
      }
      return payload.map(pageSrc);
    }

    const parts = chapterId.split("/").filter(Boolean);
    const groupKey = parts[parts.length - 1];
    const chapterKey = parts[parts.length - 2];
    if (!groupKey || !chapterKey) {
      throw new Error("Invalid Cubari chapter id");
    }

    const series = await this.fetchSeries(contentId);
    const group = series.chapters?.[chapterKey]?.groups?.[groupKey];
    if (!Array.isArray(group)) {
      throw new Error("Cubari chapter pages were unavailable");
    }
    return group.map(pageSrc);
  }

  private async fetchHistory(): Promise<HistoryEntry[]> {
    const factory = (globalThis as { WebViewPage?: typeof WebViewPage }).WebViewPage;
    if (!factory) {
      return [];
    }

    const page = await factory.create({ timeout: 15 });
    try {
      await page.goto(`${BASE_URL}/`, { waitUntil: "load", timeout: 15 });
      const entries = await page.evaluate(async () => {
        const root = globalThis as {
          globalHistoryHandler?: {
            getAllPinnedSeries: () => Promise<HistoryEntry[]>;
            getAllUnpinnedSeries: () => Promise<HistoryEntry[]>;
          };
        };
        const handler = root.globalHistoryHandler;
        if (!handler) return [] as HistoryEntry[];
        const [pinned, unpinned] = await Promise.all([
          handler.getAllPinnedSeries(),
          handler.getAllUnpinnedSeries(),
        ]);
        return [...(pinned ?? []), ...(unpinned ?? [])];
      });
      return Array.isArray(entries) ? (entries as HistoryEntry[]) : [];
    } catch {
      return [];
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  private async tagHistory(contentId: string): Promise<void> {
    const factory = (globalThis as { WebViewPage?: typeof WebViewPage }).WebViewPage;
    if (!factory) return;

    const page = await factory.create({ timeout: 10 });
    try {
      await page.goto(absoluteUrl(seriesPath(contentId)), {
        waitUntil: "domcontentloaded",
        timeout: 10,
      });
      await page.evaluate(() => {
        const root = globalThis as { tag?: () => void };
        root.tag?.();
      });
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  private parseExternalUrl(input: string): { source: string; slug: string } | null {
    const parsed = splitHttpUrl(input.trim());
    if (!parsed) return null;

    const host = parsed.host.toLowerCase();
    const segments = parsed.pathname.split("/").filter(Boolean);

    if (host.endsWith("imgur.com") && segments.length >= 2 && ["a", "gallery"].includes(segments[0]!)) {
      return { source: "imgur", slug: segments[1]! };
    }
    if (host.endsWith("reddit.com") && segments.length >= 2 && segments[0] === "gallery") {
      return { source: "reddit", slug: segments[1]! };
    }
    if (host === "imgchest.com" && segments.length >= 2 && segments[0] === "p") {
      return { source: "imgchest", slug: segments[1]! };
    }
    if (host.endsWith("catbox.moe") && segments.length >= 2 && segments[0] === "c") {
      return { source: "catbox", slug: segments[1]! };
    }
    if (host.endsWith("cubari.moe") && segments.length >= 3) {
      return { source: segments[1]!, slug: segments[2]! };
    }
    if (host.endsWith(".githubusercontent.com")) {
      const src = host.split(".")[0]!;
      return {
        source: "gist",
        slug: bytesToBase64Url(utf8Bytes(`${src}${parsed.pathname}`)),
      };
    }

    return null;
  }
}

function splitHttpUrl(value: string): { host: string; pathname: string } | null {
  const match = value.match(/^https?:\/\/([^/?#]+)([^?#]*)/i);
  if (!match) return null;
  return {
    host: match[1]!,
    pathname: match[2] || "/",
  };
}
