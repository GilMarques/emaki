import { Injectable, inject, signal } from '@angular/core';

import { ConnectorRequestService } from '../../core/connectors/connector-request.service';

/** Longest edge of a pages-menu thumbnail, in pixels. The strip is a large
 *  share of the screen, so this stays well above the old 72px cells without
 *  decoding a full page. */
export const THUMB_MAX_EDGE = 480;

const CONCURRENCY = 2;
const CACHE_LIMIT = 48;

/**
 * Downscaled JPEG for the pages menu.
 *
 * The strip must not decode a chapter of full pages. Each request reads one
 * source at a time (two at once), draws it down to `THUMB_MAX_EDGE`, and
 * keeps only that JPEG. The full bitmap is released before the next page
 * starts. Call `release()` when the menu closes or the book changes.
 */
@Injectable({ providedIn: 'root' })
export class PageThumbnailService {
  private readonly requests = inject(ConnectorRequestService);

  private readonly cache = new Map<string, string>();
  private readonly failed = new Set<string>();
  private readonly inflight = new Map<string, Promise<void>>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private generation = 0;

  /** Bumped when a thumbnail is stored, fails, or the cache is cleared. */
  public readonly revision = signal(0);

  /** Object URL of the thumbnail, once it has been built. */
  public urlFor(sourceUrl: string): string | null {
    return this.cache.get(sourceUrl) ?? null;
  }

  public hasFailed(sourceUrl: string): boolean {
    return this.failed.has(sourceUrl);
  }

  /** Queue a thumbnail. Cached, failed, and in-flight URLs are left alone. */
  public request(sourceUrl: string): void {
    if (this.cache.has(sourceUrl) || this.failed.has(sourceUrl) || this.inflight.has(sourceUrl)) return;
    const generation = this.generation;
    const job = this.schedule(() => this.build(sourceUrl, generation));
    this.inflight.set(sourceUrl, job);
    void job.finally(() => {
      if (this.inflight.get(sourceUrl) === job) this.inflight.delete(sourceUrl);
    });
  }

  /** Drop every thumbnail. In-flight work from the previous generation is discarded. */
  public release(): void {
    this.generation += 1;
    this.failed.clear();
    for (const url of this.cache.values()) URL.revokeObjectURL(url);
    this.cache.clear();
    this.revision.update((n) => n + 1);
  }

  private async schedule<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await work();
    } finally {
      this.releaseSlot();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < CONCURRENCY) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next !== undefined) next();
  }

  private async build(sourceUrl: string, generation: number): Promise<void> {
    try {
      const blob = await this.loadBlob(sourceUrl);
      if (generation !== this.generation) return;
      const thumb = await downscale(blob);
      if (generation !== this.generation) {
        URL.revokeObjectURL(thumb);
        return;
      }
      this.remember(sourceUrl, thumb);
    } catch {
      if (generation !== this.generation) return;
      this.failed.add(sourceUrl);
      this.revision.update((n) => n + 1);
    }
  }

  private remember(sourceUrl: string, objectUrl: string): void {
    const existing = this.cache.get(sourceUrl);
    if (existing !== undefined) {
      URL.revokeObjectURL(objectUrl);
      return;
    }
    this.cache.set(sourceUrl, objectUrl);
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      const url = this.cache.get(oldest);
      this.cache.delete(oldest);
      if (url !== undefined) URL.revokeObjectURL(url);
    }
    this.revision.update((n) => n + 1);
  }

  private async loadBlob(sourceUrl: string): Promise<Blob> {
    if (/^https?:/i.test(sourceUrl)) return this.requests.fetchImage(sourceUrl);
    const response = await fetch(sourceUrl);
    if (!response.ok) throw new Error(`thumbnail fetch failed (${response.status})`);
    return response.blob();
  }
}

/** Fit `width`×`height` inside a square of `maxEdge`, never scaling up. */
export function thumbSize(
  width: number,
  height: number,
  maxEdge = THUMB_MAX_EDGE,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 1, height: 1 };
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function downscale(blob: Blob): Promise<string> {
  const bitmap = await decodeThumb(blob);
  try {
    const size = thumbSize(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('thumbnail canvas unavailable');
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);
    const out = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error('thumbnail encode failed'))),
        'image/jpeg',
        0.72,
      );
    });
    return URL.createObjectURL(out);
  } finally {
    bitmap.close();
  }
}

async function decodeThumb(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob, {
      resizeWidth: THUMB_MAX_EDGE,
      resizeQuality: 'low',
    });
  } catch {
    return createImageBitmap(blob);
  }
}
