/**
 * The screenshot shelf's persisted index.
 *
 * Kept free of Capacitor and Angular so the merge and foreground rules can be
 * unit-tested: the interesting behaviour is deduplication (the live observer
 * and the resume sweep both report the same shot), ordering, and keeping only
 * shots captured while Emaki was in the foreground.
 */

/** The app's copy of one screenshot, as stored in the index. */
export interface ScreenshotItem {
  /** Stable id, the MediaStore row id as a string. */
  readonly id: string;
  readonly mediaId: number;
  /** Original gallery file name. */
  readonly name: string;
  /** Absolute path of the copy under app storage. */
  readonly path: string;
  /** Absolute path of the grid thumbnail. */
  readonly thumbPath: string;
  /** When the shot was taken, epoch millis. Newest first in the shelf. */
  readonly takenAt: number;
  readonly size: number;
}

export interface ScreenshotManifest {
  readonly items: readonly ScreenshotItem[];
  /**
   * Epoch millis of the last successful sweep. The first run sets it to
   * "now", so screenshots from before the feature existed are not imported.
   */
  readonly lastSweepAt: number;
}

/** A period when Emaki was open and visible, in epoch millis. */
export interface ForegroundSpan {
  readonly start: number;
  readonly end: number;
}

export const SCREENSHOT_STORAGE_KEY = 'emaki:screenshots:v2';
/** v1 kept every gallery screenshot; v2 clears it once and only keeps in-app shots. */
export const LEGACY_SCREENSHOT_STORAGE_KEY = 'emaki:screenshots:v1';

/** DATE_ADDED is stored in whole seconds, so its fallback timestamp can round
 *  down by almost a second below when Emaki actually entered the foreground. */
const FOREGROUND_START_TOLERANCE_MS = 1_000;

/** True when the shot's capture time falls inside Emaki's foreground window. */
export function isTakenInApp(
  takenAt: number,
  spans: readonly ForegroundSpan[],
): boolean {
  return spans.some(
    (span) =>
      takenAt >= span.start - FOREGROUND_START_TOLERANCE_MS &&
      takenAt <= span.end,
  );
}

/** Synthetic book id used to open the shots in the reader. */
export const SCREENSHOTS_BOOK_ID = '__screenshots__';

/** Read the manifest, falling back to a clean baseline on missing/bad data. */
export function parseManifest(raw: string | null, now: number): ScreenshotManifest {
  if (raw === null || raw.trim().length === 0) return emptyManifest(now);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyManifest(now);
  }
  if (typeof parsed !== 'object' || parsed === null) return emptyManifest(now);
  const record = parsed as { items?: unknown; lastSweepAt?: unknown };
  const items = Array.isArray(record.items)
    ? record.items.map(toItem).filter((item): item is ScreenshotItem => item !== null)
    : [];
  const lastSweepAt =
    typeof record.lastSweepAt === 'number' && Number.isFinite(record.lastSweepAt)
      ? record.lastSweepAt
      : now;
  return { items: sortNewestFirst(items), lastSweepAt };
}

/** Merge copies into the index: one entry per MediaStore id, newest first. */
export function mergeItems(
  current: readonly ScreenshotItem[],
  incoming: readonly ScreenshotItem[],
): ScreenshotItem[] {
  const byId = new Map<string, ScreenshotItem>();
  for (const item of current) byId.set(item.id, item);
  // Incoming wins: a re-copy of the same shot has the newer file paths.
  for (const item of incoming) byId.set(item.id, item);
  return sortNewestFirst([...byId.values()]);
}

/** Drop one entry (the delete action deleted its files too). */
export function dropItem(
  items: readonly ScreenshotItem[],
  id: string,
): ScreenshotItem[] {
  return items.filter((item) => item.id !== id);
}

function emptyManifest(now: number): ScreenshotManifest {
  return { items: [], lastSweepAt: now };
}

function sortNewestFirst(items: readonly ScreenshotItem[]): ScreenshotItem[] {
  return [...items].sort((a, b) => b.takenAt - a.takenAt || b.id.localeCompare(a.id));
}

/** Drop rows that no longer look like an index entry. */
function toItem(value: unknown): ScreenshotItem | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Partial<Record<keyof ScreenshotItem, unknown>>;
  if (typeof row.id !== 'string' || row.id.length === 0) return null;
  if (typeof row.path !== 'string' || row.path.length === 0) return null;
  if (typeof row.takenAt !== 'number' || !Number.isFinite(row.takenAt)) return null;
  return {
    id: row.id,
    mediaId: typeof row.mediaId === 'number' ? row.mediaId : Number(row.id) || 0,
    name: typeof row.name === 'string' ? row.name : 'Screenshot',
    path: row.path,
    thumbPath: typeof row.thumbPath === 'string' && row.thumbPath.length > 0
      ? row.thumbPath
      : row.path,
    takenAt: row.takenAt,
    size: typeof row.size === 'number' && Number.isFinite(row.size) ? row.size : 0,
  };
}
