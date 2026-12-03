import {
  ContentRating,
  ContentType,
  DefinedLanguages,
  PublicationStatus,
  ReadingMode,
  additionalInfo,
  type Chapter,
  type Content,
  type Highlight,
} from "@mana-app/types";

import { BASE_URL, STATUS_REGEX, VOLUME_UNSPECIFIED, type HistoryEntry, type SeriesDto } from "./model.ts";

export function contentIdFromPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  // /read/{source}/{slug}/...
  if (parts[0] === "read" && parts.length >= 3) {
    return `${parts[1]}/${parts[2]}`;
  }
  return parts.slice(0, 2).join("/");
}

export function seriesPath(contentId: string): string {
  return `/read/${contentId}`;
}

export function seriesApiPath(contentId: string): string {
  const [source, ...slugParts] = contentId.split("/");
  if (!source || slugParts.length === 0) {
    throw new Error("Invalid Cubari content id");
  }
  return `/read/api/${source}/series/${slugParts.join("/")}/`;
}

export function absoluteUrl(url: string): string {
  if (!url) return "";
  if (url.startsWith("//")) return `https:${url}`;
  if (/^https?:\/\//i.test(url)) return url;
  return url.startsWith("/") ? `${BASE_URL}${url}` : `${BASE_URL}/${url}`;
}

export function pageSrc(value: unknown): string {
  if (typeof value === "string") return absoluteUrl(value);
  if (value && typeof value === "object" && "src" in value) {
    const src = (value as { src?: unknown }).src;
    if (typeof src === "string") return absoluteUrl(src);
  }
  throw new Error("Invalid Cubari page entry");
}

export function volumeText(volume: unknown): string | undefined {
  const text = volume == null ? "" : String(volume);
  return VOLUME_UNSPECIFIED.has(text) ? undefined : text || undefined;
}

export function parseStatus(description?: string | null): PublicationStatus | undefined {
  const match = description?.match(STATUS_REGEX);
  switch (match?.[1]?.trim().toLowerCase()) {
    case "ongoing":
      return PublicationStatus.ONGOING;
    case "completed":
      return PublicationStatus.COMPLETED;
    case "cancelled":
      return PublicationStatus.CANCELLED;
    default:
      return undefined;
  }
}

export function cleanDescription(description?: string | null): string | undefined {
  if (!description) return undefined;
  return description
    .replace(STATUS_REGEX, "")
    .replace(/\n?Tags:\s*[\s\S]*$/i, "")
    .trim() || undefined;
}

export function parseTags(description?: string | null) {
  if (!description || !/Tags:\s*/i.test(description)) return undefined;
  const raw = description.split(/Tags:\s*/i)[1]?.trim();
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean)
    .map((tag) =>
      additionalInfo.tags.item({
        id: tag.toLowerCase(),
        title: tag,
      }),
    );
  return items.length
    ? [
        additionalInfo.tags.section({
          id: "tags",
          title: "Tags",
          items,
        }),
      ]
    : undefined;
}

export function highlightFromHistory(entry: HistoryEntry): Highlight {
  const id = contentIdFromPath(entry.url);
  return {
    id,
    title: entry.title,
    cover: entry.coverUrl || entry.cover || "",
    webUrl: absoluteUrl(seriesPath(id)),
    subtitle: [entry.author, entry.artist].filter(Boolean).join(" · ") || undefined,
  };
}

export function contentFromSeries(series: SeriesDto, contentId: string): Content {
  const cover = series.coverUrl || series.cover || "";
  const authors = [series.author, series.artist].filter((name): name is string => Boolean(name));
  const uniqueAuthors = [...new Set(authors)];

  return {
    title: series.title,
    cover,
    webUrl: absoluteUrl(seriesPath(contentId)),
    summary: cleanDescription(series.description),
    status: parseStatus(series.description),
    contentType: ContentType.MANGA,
    recommendedPanelMode: ReadingMode.PAGED_MANGA,
    contentRating: ContentRating.SAFE,
    additionalInfo: [
      ...(uniqueAuthors.length
        ? [
            additionalInfo.staff.section({
              id: "staff",
              title: "Staff",
              hasMore: false,
              items: uniqueAuthors.map((name) =>
                additionalInfo.staff.item({
                  id: name.toLowerCase(),
                  title: name,
                }),
              ),
            }),
          ]
        : []),
      ...(parseTags(series.description) ?? []),
    ],
  };
}

export function chaptersFromSeries(series: SeriesDto, contentId: string): Chapter[] {
  const chapters: Chapter[] = [];

  for (const [chapterNum, chapter] of Object.entries(series.chapters ?? {})) {
    const volume = volumeText(chapter.volume);
    const volumeNumber = volume != null && !Number.isNaN(Number(volume)) ? Number(volume) : undefined;
    const number = Number.parseFloat(chapterNum);
    const titleParts = [
      volume ? `Vol.${volume}` : undefined,
      `Ch.${chapterNum}`,
      chapter.title?.trim() ? chapter.title.trim() : undefined,
    ].filter(Boolean);

    for (const [groupNum, groupValue] of Object.entries(chapter.groups ?? {})) {
      const release = chapter.release_date?.[groupNum];
      const releaseSeconds =
        typeof release === "number"
          ? release
          : typeof release === "string" && release.trim()
            ? Number(release)
            : undefined;

      const chapterId = Array.isArray(groupValue)
        ? `${seriesPath(contentId)}/${chapterNum}/${groupNum}`
        : typeof groupValue === "string"
          ? groupValue
          : pageSrc(groupValue);

      chapters.push({
        chapterId: chapterId.startsWith("http")
          ? chapterId
          : chapterId.startsWith("/")
            ? chapterId
            : `/${chapterId}`,
        number: Number.isFinite(number) ? number : -1,
        index: 0,
        language: DefinedLanguages.ENGLISH,
        title: titleParts.join(" - "),
        volume: volumeNumber,
        date:
          releaseSeconds != null && Number.isFinite(releaseSeconds)
            ? new Date(releaseSeconds * 1000)
            : new Date(0),
        webUrl: absoluteUrl(`${seriesPath(contentId)}/${chapterNum}`),
        provider: series.groups?.[groupNum]
          ? {
              id: groupNum,
              name: series.groups[groupNum]!,
            }
          : undefined,
      });
    }
  }

  chapters.sort((a, b) => b.number - a.number);
  chapters.forEach((chapter, index) => {
    chapter.index = index;
  });
  return chapters;
}

/** Inline page arrays are stored under chapterId `/read/source/slug/chapter/group`. */
export function isInlineChapterId(chapterId: string): boolean {
  return !chapterId.includes("/chapter/") && !chapterId.includes("/proxy/");
}
