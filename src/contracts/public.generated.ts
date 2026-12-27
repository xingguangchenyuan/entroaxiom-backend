/** Generated shared HTTP contract. Run npm run contracts:sync to update the frontend copies. */
export type ContentType = "essays" | "notes" | "files" | "shelf";
export type FavoriteType = "essay" | "note" | "shelf" | "file";
export type ShelfKind = "book" | "film" | "music";
export type FileKind = "image" | "pdf" | "archive" | "doc" | "other";

export interface Envelope<T> {
  success: boolean;
  data: T | null;
  error: { code: string; message: string; details?: unknown } | null;
}

export interface WireContent {
  id: string;
  title: string;
  summary: string | null;
  category: string | null;
  tags: string[] | null;
  date: string | null;
  updated: string | null;
  body?: string;
  mood?: string | null;
  place?: string | null;
  publishedAt?: string | null;
  publishedRevision?: number | null;
}

export interface WireFile {
  id: string;
  name: string;
  ext: string;
  kind: FileKind;
  size: number;
  updatedAt: string | null;
  src: string | null;
  publicSrc?: string | null;
  publicUrl?: string | null;
  visible?: boolean;
  visibility?: "public" | "private";
  mime?: string | null;
  status?: "ready" | "processing" | "failed";
  description: string | null;
}

export interface WireShelf {
  id: string;
  kind: ShelfKind;
  title: string;
  creator: string | null;
  year: number | null;
  rating: number | null;
  status: "done" | "doing" | "want";
  date: string | null;
  tags: string[] | null;
  quote: string | null;
  review: string | null;
  cover: string | null;
  coverUrl?: string | null;
  link: string | null;
}

export interface WireGuest {
  id: string;
  name: string;
  site: string | null;
  body: string;
  sigil: string | null;
  createdAt: string;
  reply: { body: string; createdAt: string } | null;
}

export interface IndexEntry {
  kind: ContentType;
  id: string;
  title: string;
  summary: string;
  tags: string[];
  date: string | null;
  category?: string | null;
  shelfKind?: ShelfKind;
  rating?: number | null;
  ext?: string;
  size?: number;
  fileKind?: FileKind;
  to?: string;
}

export interface FavoriteSummary {
  title: string;
  date: string | null;
}
export interface FavoriteRef {
  type: FavoriteType;
  id: string;
  createdAt: string | null;
  summary?: FavoriteSummary | null;
}
export interface PublicStat {
  count: number;
  latest: string | null;
  bytes?: number;
}
export interface HomeData {
  stats: Partial<Record<ContentType, PublicStat>>;
  latest: Partial<Record<ContentType, IndexEntry[]>>;
  failed: ContentType[];
  totalBytes: number;
  tagCount: number;
}
export interface ContentIndex {
  entries: IndexEntry[];
  failed: ContentType[];
}
export interface ContentVersion {
  version: string;
}

export interface ArchiveJobStatus<Result = unknown> {
  jobId: string;
  kind: "preview" | "commit" | "export";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  expiresAt: string;
  result: Result | null;
  error: {
    code: string;
    message: string;
    status: number;
    details: unknown;
  } | null;
}
export interface PagedHeader {
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

export const PUBLIC_API = {
  home: "/api/public/home",
  contentIndex: "/api/public/content-index",
  contentVersion: "/api/public/content-version",
  essays: "/api/public/essays",
  notes: "/api/public/notes",
  files: "/api/public/files",
  shelf: "/api/public/shelf",
  guestbook: "/api/public/guestbook",
  favoriteCounts: "/api/public/favorites/counts",
  memberFavorites: "/api/public/favorites"
} as const;

export const ADMIN_API = {
  articles: "/articles",
  shelf: "/shelf",
  files: "/files",
  imports: "/imports",
  archiveJobs: "/archive-jobs",
  guestbook: "/guestbook"
} as const;
