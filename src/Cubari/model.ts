export const BASE_URL = "https://cubari.moe";

export const SEARCH_FALLBACK_MSG =
  "Paste a Cubari, Imgur, Reddit, ImgChest, Catbox, or GitHub raw/gist URL.";

export const VOLUME_UNSPECIFIED = new Set(["Uncategorized", "null", ""]);

export const STATUS_REGEX = /^Status:\s*(.+)$/m;

export type HistoryEntry = {
  title: string;
  url: string;
  pinned: boolean;
  artist?: string | null;
  author?: string | null;
  description?: string | null;
  coverUrl?: string | null;
  cover?: string | null;
};

export type SeriesDto = {
  title: string;
  artist?: string | null;
  author?: string | null;
  description?: string | null;
  coverUrl?: string | null;
  cover?: string | null;
  groups: Record<string, string>;
  chapters: Record<string, ChapterDto>;
};

export type ChapterDto = {
  volume: string | number | null;
  title?: string | null;
  groups: Record<string, unknown>;
  release_date?: Record<string, number | string> | null;
};

export enum ListID {
  Pinned = "pinned",
  History = "history",
}
