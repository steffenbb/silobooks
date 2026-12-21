export interface BookCard {
  id: string;
  title: string;
  subtitle?: string | null;
  author: string | null;
  narrator?: string | null;
  series?: string | null;
  genres?: string[];
  year?: string | null;
  publisher?: string | null;
  language?: string | null;
  duration: number | null;
  addedAt?: number | null;
  removed?: boolean;
  danishTitle?: string | null;
  workKey?: string | null;
  seriesName?: string | null;
  seriesSeq?: number | null;
  /** How many versions of this book exist (search and browse results). */
  versions?: number;
  /** The formats the work comes in (audiobook, e-book). */
  formats?: ('audio' | 'ebook')[];
  /** 0 for unknown books; higher is more popular. */
  popularity?: number;
  /** Audible listener ratings. */
  rating?: Rating | null;
  /** Audiobook, or an e-book from Silo's e-book library. */
  format?: 'audio' | 'ebook';
}

export interface EbookFile {
  fileId: string;
  name: string;
  format: string;
  size: number;
}

export interface EbookPlace {
  fileId: string | null;
  location: string | null;
  progress: number;
  updatedAt: number;
}

/** The newest place in any version of a work. */
export interface WorkPlace {
  id: string;
  format: 'audio' | 'ebook';
  fraction: number;
  updatedAt: number;
  finished: boolean;
}

export interface EbookInfo {
  book: BookCard & { description: string | null; publisher: string | null };
  files: EbookFile[];
  place: EbookPlace | null;
  /** Set when the reader's Silo key may not fetch e-book files. */
  blocked?: 'silo-login' | null;
}

export const isEbook = (id: string) => id.startsWith('eb-');

export interface Rating {
  count: number;
  average: number | null;
}

export interface AbsItem {
  id: string;
  isMissing?: boolean;
  addedAt?: number;
  media: {
    duration: number;
    chapters?: { id?: number; start: number; end: number; title: string }[];
    coverPath?: string | null;
    numChapters?: number;
    audioFiles?: { ino: string; duration: number; mimeType?: string; metadata: { size: number; filename: string; ext: string } }[];
    metadata: {
      title: string;
      subtitle?: string | null;
      authorName?: string;
      authors?: { id: string; name: string }[];
      narratorName?: string;
      narrators?: string[];
      seriesName?: string;
      series?: { id: string; name: string; sequence?: string | null }[];
      genres?: string[];
      publishedYear?: string | null;
      publisher?: string | null;
      description?: string | null;
      isbn?: string | null;
      asin?: string | null;
      language?: string | null;
    };
  };
  userMediaProgress?: Progress | null;
}

export interface Progress {
  id?: string;
  libraryItemId: string;
  currentTime: number;
  duration: number;
  progress: number;
  isFinished: boolean;
  lastUpdate: number;
  hideFromContinueListening?: boolean;
  startedAt?: number;
  finishedAt?: number | null;
}

export interface Meta {
  book: (BookCard & { description: string | null; publisher: string | null }) | null;
  enrichment: {
    status: string;
    asin: string | null;
    isbn: string | null;
    confidence: number | null;
    chapters: { start: number; end: number; title: string }[];
    chaptersAccurate: boolean;
  } | null;
  danish: { title: string; publisher: string | null; year: string | null; abstract: string | null; subjects: string[]; source: string } | null;
}

export interface FreeBook {
  id: string;
  source: 'librivox' | 'lydbog' | 'ai';
  title: string;
  author: string | null;
  reader: string | null;
  description: string | null;
  coverUrl: string | null;
  pageUrl: string;
  license: string;
  duration: number | null;
  trackCount: number;
  year?: number | null;
  subjects?: string[];
  authorBio?: string | null;
  authorUrl?: string | null;
  tracks?: { title: string; url: string; duration: number | null }[];
}

export interface Shelf {
  id: string;
  label: string;
  type: string;
  entities: AbsItem[];
}
