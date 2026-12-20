import { Injectable, computed, signal } from '@angular/core';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

import type { Book } from '../models/book.model';
import {
  ScreenshotWatch,
  screenshotWatchAvailable,
  type ScreenshotAccess,
  type ScreenshotCandidate,
  type ScreenshotCopyResult,
} from '../native/screenshot-watch.plugin';
import {
  LEGACY_SCREENSHOT_STORAGE_KEY,
  SCREENSHOTS_BOOK_ID,
  SCREENSHOT_STORAGE_KEY,
  dropItem,
  isTakenInApp,
  mergeItems,
  parseManifest,
  type ForegroundSpan,
  type ScreenshotItem,
  type ScreenshotManifest,
} from './screenshot-index';

export type ScreenshotPermission = 'unknown' | 'granted' | 'limited' | 'denied';

/**
 * Keeps a copy of screenshots taken while Emaki is in the foreground.
 *
 * Two sources feed it, both from the native plugin: the live observer while
 * the app is alive, and a MediaStore sweep whenever the app returns to the
 * foreground (in case the observer missed a shot). Both can report the same
 * shot, so entries are deduplicated by MediaStore id. Each candidate is kept
 * only if its capture time falls inside a native foreground window; shots
 * taken in other apps are ignored.
 *
 * The copies live in app-private storage, so deleting the gallery original
 * does not remove them; deleting from this shelf does not touch the gallery.
 */
@Injectable({ providedIn: 'root' })
export class ScreenshotShelfService {
  /** Android only — the plugin does not exist elsewhere. */
  public readonly available = screenshotWatchAvailable();

  private readonly _items = signal<readonly ScreenshotItem[]>([]);
  public readonly items = this._items.asReadonly();

  private readonly _permission = signal<ScreenshotPermission>('unknown');
  public readonly permission = this._permission.asReadonly();

  private readonly _refreshing = signal(false);

  /** Bumped when a shot is kept, so the app can confirm it with a toast. */
  private readonly _lastCapture = signal<number | null>(null);
  public readonly lastCapture = this._lastCapture.asReadonly();

  private manifest: ScreenshotManifest = { items: [], lastSweepAt: 0 };
  private watching = false;
  private wired = false;
  /** Copies run one at a time, in capture order. */
  private queue: Promise<void> = Promise.resolve();

  /** The whole shelf as one book: the reader can page through every shot. */
  public readonly book = computed<Book>(() => {
    const items = this._items();
    return {
      id: SCREENSHOTS_BOOK_ID,
      title: 'Screenshots',
      coverUrl: items.length === 0 ? undefined : this.urlFor(items[0]),
      pages: items.map((item, index) => ({
        index,
        url: this.urlFor(item),
        label: item.name,
      })),
      source: { type: 'folder', uri: 'emaki/screenshots' },
    };
  });

  constructor() {
    if (!this.available) return;
    this.manifest = loadManifest();
    this._items.set(this.manifest.items);
    void this.bootstrap();
  }

  /** Full-size image URL for the reader. */
  public urlFor(item: ScreenshotItem): string {
    return this.available ? Capacitor.convertFileSrc(item.path) : item.path;
  }

  /** Small image URL for the grid; never the 4K original. */
  public thumbUrlFor(item: ScreenshotItem): string {
    return this.available ? Capacitor.convertFileSrc(item.thumbPath) : item.thumbPath;
  }

  /** Sweep for shots taken since the last successful sweep. */
  public async refresh(): Promise<void> {
    if (!this.available || this._refreshing()) return;
    this._refreshing.set(true);
    try {
      const access = await ScreenshotWatch.checkAccess();
      this.applyAccess(access);
      if (!access.granted) return;

      await this.beginWatching();
      const { items } = await ScreenshotWatch.sweep({ since: this.manifest.lastSweepAt });
      this.enqueue(items);
      await this.queue;
      // Advance only after the copies landed; if the app dies mid-queue the
      // next sweep starts from the old timestamp and retries them.
      this.manifest = { ...this.manifest, lastSweepAt: Date.now() };
      this.persist();
    } catch (error) {
      console.warn('[screenshots] sweep failed', error);
    } finally {
      this._refreshing.set(false);
    }
  }

  /** Ask for gallery access from the page that explains why it is needed. */
  public async requestPermission(): Promise<void> {
    if (!this.available) return;
    try {
      const access = await ScreenshotWatch.requestAccess();
      this.applyAccess(access);
      if (!access.granted) return;
      await this.beginWatching();
      await this.refresh();
    } catch (error) {
      console.warn('[screenshots] permission request failed', error);
      this._permission.set('denied');
    }
  }

  /** Deep link to the system settings page for a permanent denial. */
  public async openSettings(): Promise<void> {
    if (!this.available) return;
    try {
      await ScreenshotWatch.openSettings();
    } catch (error) {
      console.warn('[screenshots] could not open settings', error);
    }
  }

  /** Delete the app's copy. The gallery original stays where it is. */
  public async remove(item: ScreenshotItem): Promise<void> {
    if (!this.available) return;
    try {
      await ScreenshotWatch.remove({ path: item.path, thumbPath: item.thumbPath });
    } catch (error) {
      console.warn(`[screenshots] could not delete ${item.name}`, error);
      return;
    }
    this.manifest = { ...this.manifest, items: dropItem(this.manifest.items, item.id) };
    this._items.set(this.manifest.items);
    this.persist();
  }

  public dismissCapture(): void {
    this._lastCapture.set(null);
  }

  /** Map the native grant (full, Android-14 partial, or none) to the page state. */
  private applyAccess(access: ScreenshotAccess): void {
    this._permission.set(
      access.granted ? 'granted' : access.partial ? 'limited' : 'denied',
    );
  }

  // ─────────────────────────────── Internals ───────────────────────────────

  private async bootstrap(): Promise<void> {
    await this.purgeLegacyShelf();
    this.wireListeners();
    try {
      const access = await ScreenshotWatch.checkAccess();
      this.applyAccess(access);
      if (!access.granted) return;
      await this.beginWatching();
      await this.refresh();
    } catch (error) {
      console.warn('[screenshots] could not start watching', error);
    }
  }

  /**
   * v1 kept every phone screenshot, so its copies cannot be told apart from
   * in-app shots. Clear those files and the old manifest once; v2 starts empty.
   */
  private async purgeLegacyShelf(): Promise<void> {
    try {
      if (localStorage.getItem(LEGACY_SCREENSHOT_STORAGE_KEY) === null) return;
      await ScreenshotWatch.clearAll();
      localStorage.removeItem(LEGACY_SCREENSHOT_STORAGE_KEY);
    } catch (error) {
      console.warn('[screenshots] could not clear the legacy shelf', error);
    }
  }

  private wireListeners(): void {
    if (this.wired) return;
    this.wired = true;

    ScreenshotWatch.addListener('screenshot', (item) => {
      this.enqueue([item]);
    }).catch((error) => console.warn('[screenshots] listener failed', error));

    // On resume, re-check the gallery in case the observer missed an in-app
    // shot while the process was paused. Foreground filtering drops shots from
    // other apps.
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) void this.refresh();
    }).catch((error) => console.warn('[screenshots] resume hook failed', error));
  }

  private async beginWatching(): Promise<void> {
    if (this.watching) return;
    await ScreenshotWatch.start();
    this.watching = true;
  }

  /** Append copies to the serial queue; both sources funnel through here. */
  private enqueue(candidates: readonly ScreenshotCandidate[]): void {
    if (candidates.length === 0) return;
    this.queue = this.queue
      .then(async () => {
        const spans = await this.foregroundSpans();
        for (const candidate of candidates) {
          if (!isTakenInApp(candidate.takenAt, spans)) continue;
          await this.keep(candidate);
        }
      })
      .catch((error) => console.warn('[screenshots] copy queue failed', error));
  }

  private async foregroundSpans(): Promise<readonly ForegroundSpan[]> {
    const { spans } = await ScreenshotWatch.getForegroundSpans();
    return spans;
  }

  private async keep(candidate: ScreenshotCandidate): Promise<void> {
    const id = String(candidate.mediaId);
    if (this._items().some((item) => item.id === id)) return;
    try {
      const copy = await this.copy(candidate);
      const item: ScreenshotItem = {
        id,
        mediaId: candidate.mediaId,
        name: candidate.name,
        path: copy.path,
        thumbPath: copy.thumbPath,
        takenAt: copy.takenAt || candidate.takenAt,
        size: copy.size,
      };
      this.manifest = { ...this.manifest, items: mergeItems(this.manifest.items, [item]) };
      this._items.set(this.manifest.items);
      this.persist();
      this._lastCapture.set(Date.now());
    } catch (error) {
      // The copy already retried once; a shot that still cannot be read is
      // skipped instead of pinning the sweep timestamp behind it forever.
      console.warn(`[screenshots] could not keep ${candidate.name}`, error);
    }
  }

  /**
   * Copy the shot, retrying once. Right after the system takes a screenshot,
   * its MediaStore row is "pending" and reading it fails; a moment later it
   * is readable.
   */
  private async copy(candidate: ScreenshotCandidate): Promise<ScreenshotCopyResult> {
    const args = {
      uri: candidate.uri,
      mediaId: candidate.mediaId,
      name: candidate.name,
      mime: candidate.mime,
      takenAt: candidate.takenAt,
    };
    try {
      return await ScreenshotWatch.copyToApp(args);
    } catch {
      await delay(800);
      return ScreenshotWatch.copyToApp(args);
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(SCREENSHOT_STORAGE_KEY, JSON.stringify(this.manifest));
    } catch {
      // Private mode or a full quota — the session still works.
    }
  }
}

function loadManifest(): ScreenshotManifest {
  try {
    return parseManifest(localStorage.getItem(SCREENSHOT_STORAGE_KEY), Date.now());
  } catch {
    return parseManifest(null, Date.now());
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
