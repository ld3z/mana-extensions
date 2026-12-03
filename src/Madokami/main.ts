import {
  BasicAuthenticationUIIdentifier,
  CatalogRating,
  DefinedLanguages,
  SectionStyle,
  type BasicAuthenticatable,
  type Chapter,
  type ChapterData,
  type ChapterSource,
  type Content,
  type CoverRequestHandler,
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
  type User,
} from "@mana-app/types";

import { buildClient, imageClient, IMAGE_ACCEPT, isSuccess } from "../common/http.ts";
import {
  BASE_URL,
  FEED_RECENT,
  LOGGED_OUT_MESSAGE,
  PAGE_SIZE,
  RECENT_SELECTOR,
  SEARCH_SELECTOR,
  SECURE_PASSWORD,
  SECURE_USERNAME,
} from "./constants.ts";
import { parseChapters, parseContent, parseCover, parseItems, parsePages } from "./parsers.ts";
import { basicAuthHeader, detailsPath } from "./utils.ts";

const VERIFY_LOGIN = "verifyLogin";

const info: SourceInfo = {
  id: "en.ldez.madokami",
  name: "Madokami",
  version: "1.0.0",
  description: "Madokami manga archive. Requires an account.",
  website: BASE_URL,
  rating: CatalogRating.MIXED,
  supportedLanguages: [DefinedLanguages.ENGLISH],
  thumbnail: `${BASE_URL}/favicon.ico`,
  developers: [{ name: "ldez", github: "https://github.com/ld3z/mana-extensions" }],
};

const config: SourceConfig = {
  requiresAuthenticationToAccessContent: true,
  owningLinks: ["manga.madokami.al", "madokami.al"],
};

type Credentials = {
  username: string;
  password: string;
};

export class Target
  implements
    ChapterSource,
    SearchProvider,
    PageLinkResolver,
    BasicAuthenticatable,
    CoverRequestHandler,
    PageRequestHandler
{
  readonly info = info;
  readonly config = config;
  readonly BasicAuthUIIdentifier = BasicAuthenticationUIIdentifier.USERNAME;

  private client: HttpClient | undefined;
  private images: HttpClient | undefined;
  /** `undefined` until loaded from the secure store; `null` when signed out. */
  private authHeader: string | null | undefined;
  private username: string | null | undefined;

  private get http(): HttpClient {
    this.client ??= this.buildAuthedClient();
    return this.client;
  }

  private get imageHttp(): HttpClient {
    this.images ??= imageClient({
      referer: `${BASE_URL}/`,
      accept: IMAGE_ACCEPT,
      "accept-language": "en-US,en;q=0.9",
    }).addRequestInterceptor(async (request) => {
      const authHeader = await this.getAuthHeader();
      if (authHeader) request.headers.set("Authorization", authHeader);
      return request;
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
        id: FEED_RECENT,
        title: "Recent Manga",
        style: SectionStyle.DetailedVerticalListGrouped,
      },
    ];
  }

  async resolvePageSection(_link: PageLink, sectionID: string): Promise<ResolvedPageSection> {
    if (sectionID !== FEED_RECENT) return { items: [] };
    const { results } = await this.pageWithCovers(await this.fetchRecentItems(), 1);
    return { items: results };
  }

  async search(request: SearchRequest): Promise<PagedSearchResult> {
    const query = request.query?.trim();
    const page = Math.max(1, request.page || 1);

    if (!query || request.listId === FEED_RECENT) {
      return this.pageWithCovers(await this.fetchRecentItems(), page);
    }

    const response = await this.http.get("/search", { params: { q: query } });
    const items = parseItems(await response.text(), SEARCH_SELECTOR);
    return this.pageWithCovers(items, page);
  }

  async getContent(contentId: string): Promise<Content> {
    return parseContent(await this.fetchHtml(detailsPath(contentId)), contentId);
  }

  async getChapters(contentId: string): Promise<Chapter[]> {
    return parseChapters(await this.fetchHtml(contentId));
  }

  async getChapterData(_contentId: string, chapterId: string): Promise<ChapterData> {
    if (!chapterId.startsWith("/")) {
      throw new Error("Refresh the chapter list and open the chapter again.");
    }
    return { pages: parsePages(await this.fetchHtml(chapterId)) };
  }

  async getAuthenticatedUser(): Promise<User | null> {
    const credentials = await this.loadCredentials();
    if (!credentials) return null;
    this.username = credentials.username;
    return { handle: credentials.username, displayName: credentials.username };
  }

  async handleBasicAuth(identifier: string, password: string): Promise<void> {
    const username = identifier.trim();
    const pass = password.trim();
    if (!username || !pass) {
      throw new Error("Enter both your Madokami username and password.");
    }

    const authHeader = basicAuthHeader(username, pass);
    const response = await this.http.get("/", {
      headers: { Authorization: authHeader },
      metadata: { [VERIFY_LOGIN]: true },
    });
    if (response.status === 401) {
      throw new Error("Invalid Madokami username or password.");
    }

    await SecureStore.set(SECURE_USERNAME, username);
    await SecureStore.set(SECURE_PASSWORD, pass);
    this.authHeader = authHeader;
    this.username = username;
  }

  async handleUserSignOut(): Promise<void> {
    await SecureStore.remove(SECURE_USERNAME);
    await SecureStore.remove(SECURE_PASSWORD);
    this.authHeader = null;
    this.username = null;
  }

  private buildAuthedClient(): HttpClient {
    return buildClient({
      baseUrl: BASE_URL,
      requests: 3,
      interval: 1,
      sendOrigin: false,
      statusValidator: (status) => isSuccess(status) || status === 401,
    })
      .addRequestInterceptor(async (request, context) => {
        if (context.metadata?.[VERIFY_LOGIN]) return request;
        const authHeader = await this.getAuthHeader();
        if (authHeader) request.headers.set("Authorization", authHeader);
        return request;
      })
      .addResponseInterceptor(async (response, context) => {
        if (response.status === 401 && !context.metadata?.[VERIFY_LOGIN]) {
          throw new Error(LOGGED_OUT_MESSAGE);
        }
        return response;
      });
  }

  private async getAuthHeader(): Promise<string | null> {
    if (this.authHeader === undefined) {
      const credentials = await this.loadCredentials();
      this.authHeader = credentials
        ? basicAuthHeader(credentials.username, credentials.password)
        : null;
      this.username = credentials?.username ?? null;
    }
    return this.authHeader;
  }

  private async loadCredentials(): Promise<Credentials | null> {
    const [username, password] = await Promise.all([
      SecureStore.string(SECURE_USERNAME),
      SecureStore.string(SECURE_PASSWORD),
    ]);
    return username && password ? { username, password } : null;
  }

  private async fetchHtml(path: string): Promise<string> {
    const response = await this.http.get(path);
    return response.text();
  }

  private async fetchRecentItems(): Promise<Highlight[]> {
    return parseItems(await this.fetchHtml("/recent"), RECENT_SELECTOR);
  }

  /**
   * The site returns whole lists without pagination, so they are paged
   * locally. Covers are only on series pages and are fetched per page.
   */
  private async pageWithCovers(items: Highlight[], page: number): Promise<PagedSearchResult> {
    const start = (page - 1) * PAGE_SIZE;
    const pageItems = items.slice(start, start + PAGE_SIZE);

    const withCovers = await Promise.all(
      pageItems.map(async (item) => ({
        ...item,
        cover: (await this.fetchCover(item.id)) || item.cover,
      })),
    );

    return {
      results: withCovers,
      totalResultCount: items.length,
      isLastPage: start + PAGE_SIZE >= items.length,
    };
  }

  private async fetchCover(contentId: string): Promise<string | undefined> {
    try {
      const response = await this.http.get(detailsPath(contentId), {
        retry: 2,
      });
      return parseCover(await response.text());
    } catch {
      return undefined;
    }
  }
}
