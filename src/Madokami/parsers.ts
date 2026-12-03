import { load } from "cheerio";
import {
  ContentRating,
  ContentType,
  DefinedLanguages,
  PublicationStatus,
  ReadingMode,
  additionalInfo,
  type Chapter,
  type ChapterPage,
  type Content,
  type Highlight,
} from "@mana-app/types";

import {
  BASE_URL,
  CHAPTER_SELECTOR,
  COVER_SELECTOR,
  FILE_EXTENSION,
  MATURE_GENRES,
  SUGGESTIVE_GENRES,
} from "./constants.ts";
import { absoluteUrl, nonEmpty, titleFromPath, toPath } from "./utils.ts";

/** Parses linked series, without covers; the site lists the same series once per file. */
export function parseItems(html: string, selector: string): Highlight[] {
  const $ = load(html);
  const seen = new Set<string>();
  const items: Highlight[] = [];

  $(selector).each((_, el) => {
    const id = toPath($(el).attr("href") ?? "");
    const title = titleFromPath(id);
    if (!id || !title || seen.has(id)) return;
    seen.add(id);
    items.push({
      id,
      title,
      cover: "",
      webUrl: `${BASE_URL}${id}`,
      contentRating: ContentRating.SAFE,
    });
  });

  return items;
}

export function parseCover(html: string): string | undefined {
  const cover = load(html)(COVER_SELECTOR).attr("src");
  return cover ? absoluteUrl(cover) : undefined;
}

export function parseContent(html: string, contentId: string): Content {
  const $ = load(html);

  const authors = $("p.staff a[itemprop='author']")
    .toArray()
    .map((el) => $(el).text().trim())
    .filter(Boolean);
  const genres = $("div.genres a[itemprop='genre']")
    .toArray()
    .map((el) => $(el).text().trim())
    .filter(Boolean);
  const cover = $("img[itemprop='image']").attr("src");
  const rating = ratingForGenres(genres);

  return {
    title: $("span.title[itemprop='name']").text().trim() || titleFromPath(contentId),
    cover: cover ? absoluteUrl(cover) : "",
    webUrl: `${BASE_URL}${contentId}`,
    contentRating: rating,
    status:
      $("span.scanstatus").text().trim() === "Yes"
        ? PublicationStatus.COMPLETED
        : PublicationStatus.ONGOING,
    contentType: ContentType.MANGA,
    recommendedPanelMode: ReadingMode.PAGED_MANGA,
    additionalInfo: [
      ...(nonEmpty(authors)
        ? [
            additionalInfo.staff.section({
              id: "staff",
              title: "Authors",
              hasMore: false,
              items: authors.map((name) =>
                additionalInfo.staff.item({
                  id: name.toLowerCase(),
                  title: name,
                  subtitle: "Author",
                }),
              ),
            }),
          ]
        : []),
      ...(nonEmpty(genres)
        ? [
            additionalInfo.tags.section({
              id: "genres",
              title: "Genres",
              items: genres.map((genre) =>
                additionalInfo.tags.item({
                  id: genre.toLowerCase(),
                  title: genre,
                  contentRating: ratingForGenres([genre]),
                }),
              ),
            }),
          ]
        : []),
    ],
  };
}

function ratingForGenres(genres: string[]): ContentRating {
  const lower = genres.map((genre) => genre.toLowerCase());
  if (lower.some((genre) => MATURE_GENRES.includes(genre))) return ContentRating.EXPLICIT;
  if (lower.some((genre) => SUGGESTIVE_GENRES.includes(genre))) return ContentRating.SUGGESTIVE;
  return ContentRating.SAFE;
}

/** Each file in the series folder is one chapter, newest first. */
export function parseChapters(html: string): Chapter[] {
  const $ = load(html);
  const seriesTitle = $("span.title[itemprop='name']").text().trim();

  const chapters = $(CHAPTER_SELECTOR)
    .toArray()
    .flatMap((el): Chapter[] => {
      const row = $(el).parent().parent();
      const id = toPath($(el).attr("href") ?? "");
      if (!id.startsWith("/reader/")) return [];

      const fileName = row.find("td:first-child a").text().trim();
      const title = fileName.replace(FILE_EXTENSION, "") || undefined;
      const { number, volume } = parseChapterNumbers(fileName, seriesTitle);
      const date = parseDate(row.find("td:nth-child(3)").text().trim()) ?? new Date(0);

      return [
        {
          chapterId: id,
          index: 0,
          number,
          volume,
          title,
          language: DefinedLanguages.ENGLISH,
          date,
          webUrl: `${BASE_URL}${id}`,
        },
      ];
    })
    .reverse();

  chapters.forEach((chapter, index) => {
    chapter.index = index;
  });
  return chapters;
}

/**
 * Reads `v01`/`vol 1` and `c001`/`ch. 1` markers from a file name. A chapter
 * range like `c001-008` counts as its last chapter; volume-only files are
 * numbered by volume.
 */
export function parseChapterNumbers(
  fileName: string,
  seriesTitle: string,
): { number: number; volume?: number } {
  let name = fileName.replace(FILE_EXTENSION, "");
  if (seriesTitle) {
    name = name.split(seriesTitle).join(" ");
  }
  name = name.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ");

  const volumeMatch = name.match(/(?:^|[\s_])v(?:ol(?:ume)?)?\.?\s*(\d+(?:\.\d+)?)/i);
  const volume = volumeMatch ? Number(volumeMatch[1]) : undefined;

  const chapterMatch = name.match(
    /(?:^|[\s_])c(?:h(?:apter)?)?\.?\s*(\d+(?:\.\d+)?)(?:\s*-\s*c?(\d+(?:\.\d+)?))?/i,
  );
  if (chapterMatch) {
    return { number: Number(chapterMatch[2] ?? chapterMatch[1]), volume };
  }

  if (volume !== undefined) {
    return { number: volume, volume };
  }

  const bare = name.match(/(?:^|\s)(\d+(?:\.\d+)?)(?:\s|$)/);
  return { number: bare ? Number(bare[1]) : -1, volume };
}

/** Dates are `YYYY-MM-DD HH:mm` in local time, or relative (`5 minutes ago`) for recent files. */
export function parseDate(text: string): Date | undefined {
  if (text.endsWith("ago")) {
    const [amountText, unit = ""] = text.split(/\s+/);
    const amount = Number.parseInt(amountText ?? "", 10);
    if (Number.isNaN(amount)) return undefined;

    const date = new Date();
    if (unit.startsWith("sec")) date.setSeconds(date.getSeconds() - amount);
    else if (unit.startsWith("min")) date.setMinutes(date.getMinutes() - amount);
    else if (unit.startsWith("hour")) date.setHours(date.getHours() - amount);
    else if (unit.startsWith("day")) date.setDate(date.getDate() - amount);
    return date;
  }

  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?/);
  if (!match) return undefined;
  const [, year, month, day, hour = "0", minute = "0"] = match;
  return new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  );
}

export function parsePages(html: string): ChapterPage[] {
  const reader = load(html)("div#reader");
  const path = reader.attr("data-path");
  const filesJson = reader.attr("data-files");
  if (!path || !filesJson) {
    throw new Error("Invalid chapter data. Refresh the chapter list and try again.");
  }

  const files: unknown[] = JSON.parse(filesJson);
  return files
    .map((file) => (typeof file === "string" ? file : ""))
    .filter(Boolean)
    .map((file) => ({
      url: `${BASE_URL}/reader/image?path=${encodeURIComponent(path)}&file=${encodeURIComponent(file)}`,
    }));
}
