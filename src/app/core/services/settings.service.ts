import { Injectable, computed, effect, inject, signal } from '@angular/core';

import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import {
  DEFAULT_PROVIDER_ID,
  DEFAULT_SETTINGS,
  FILTER_BOUNDS,
  MAGNIFIER_BOUNDS,
  type AppSettings,
  type DisplaySettings,
  type FilterMethod,
  type FilterSettings,
  type FilterToggle,
  type FilterSlider,
  type ImageSmoothMethod,
  type InterfaceTheme,
  type PageLayout,
  normalizePageLayout,
  normalizeZoom,
  type ReadingDirection,
  type ScreenOrientation,
  type ViewerMode,
  type ZoomMode,
} from '../models/settings.model';

const STORAGE_KEY = 'openviewer:settings:v2';

/**
 * Central settings store. Single source of truth for Display + Filters.
 *
 * Persistence: a tiny `effect()` mirrors the signal to `localStorage` on
 * every change. Hydration happens once on construction. Both are no-ops
 * during SSR or when localStorage is unavailable (private mode, Capacitor
 * WebView quirks) — we degrade silently rather than crash.
 *
 * Setters clamp numeric sliders to their declared bounds. Don't bypass
 * the setters — they are the only path that touches storage.
 */
@Injectable({ providedIn: 'root' })
export class SettingsService {
  private readonly registry = inject(ConnectorRegistryService);
  private readonly _settings = signal<AppSettings>(this.load());
  public readonly settings = this._settings.asReadonly();

  /** Provider Browse opens. A stored id that is no longer registered reads as MangaDex. */
  public readonly browseProviderId = computed(() => this.resolveProviderId(this._settings().providerId));

  constructor() {
    effect(() => {
      const next = this._settings();
      this.save(next);
    });
  }

  // ──────────────────────── Display setters ────────────────────────

  public setReadingDirection(value: ReadingDirection): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, readingDirection: value } }));
  }

  public setScreenOrientation(value: ScreenOrientation): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, screenOrientation: value } }));
  }

  public setPageLayout(value: PageLayout): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, pageLayout: value } }));
  }

  public setInterfaceTheme(value: InterfaceTheme): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, interfaceTheme: value } }));
  }

  public setViewerMode(value: ViewerMode): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, viewerMode: value } }));
  }

  public setZoom(value: ZoomMode): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, zoom: value } }));
  }

  public setMagnifierZoom(value: number): void {
    const clamped = Math.min(
      MAGNIFIER_BOUNDS.max,
      Math.max(MAGNIFIER_BOUNDS.min, value),
    );
    this._settings.update((s) => ({ ...s, display: { ...s.display, magnifierZoom: clamped } }));
  }

  public setKeepAwake(value: boolean): void {
    this._settings.update((s) => ({ ...s, display: { ...s.display, keepAwake: value } }));
  }

  public setProvider(id: string): void {
    const resolved = this.resolveProviderId(id);
    if (resolved !== id) return;
    this._settings.update((s) => ({ ...s, providerId: resolved }));
  }

  // ──────────────────────── Filter setters ────────────────────────

  public setFilter<K extends Exclude<keyof FilterSettings, 'imageSmooth' | 'grayscale'>>(
    key: K,
    enabled: boolean,
    value: number,
  ): void {
    // Image-smooth (method) and grayscale (toggle-only) aren't sliders.
    const bounds = FILTER_BOUNDS[key];
    if (bounds === undefined) return;
    const clamped = Math.min(bounds.max, Math.max(bounds.min, value));
    const next: FilterSlider = { enabled, value: clamped };
    this._settings.update((s) => ({
      ...s,
      filters: { ...s.filters, [key]: next },
    }));
  }

  /** Grayscale is a toggle-only filter — no value, just on/off. */
  public setGrayscale(enabled: boolean): void {
    this._settings.update((s) => ({
      ...s,
      filters: { ...s.filters, grayscale: { enabled } },
    }));
  }

  /** Image smooth takes a discrete sampling method, not a number. */
  public setImageSmoothMethod(method: ImageSmoothMethod): void {
    this._settings.update((s) => ({
      ...s,
      filters: { ...s.filters, imageSmooth: { method } },
    }));
  }

  // ──────────────────────── Reset ────────────────────────

  public resetToDefaults(): void {
    this._settings.set(DEFAULT_SETTINGS);
  }

  // ──────────────────────── Persistence ────────────────────────

  private load(): AppSettings {
    if (typeof localStorage === 'undefined') return DEFAULT_SETTINGS;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return DEFAULT_SETTINGS;
      const parsed = JSON.parse(raw) as unknown;
      return this.validate(parsed);
    } catch {
      // Corrupt or unreadable. Fall back to defaults — don't crash the app.
      return DEFAULT_SETTINGS;
    }
  }

  private save(s: AppSettings): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      // Quota exceeded or storage disabled. Silent: settings live in memory.
    }
  }

  /**
   * Defensive shape check on parsed JSON. If the stored object is missing
   * keys or has wrong types, fall back to defaults for those keys rather
   * than rejecting the whole payload. Tolerant of older versions.
   */
  private validate(input: unknown): AppSettings {
    const fallback = DEFAULT_SETTINGS;
    if (typeof input !== 'object' || input === null) return fallback;
    const i = input as {
      display?: Record<string, unknown>;
      filters?: Record<string, unknown>;
      providerId?: unknown;
    };

    const d = (i.display ?? {}) as Record<string, unknown>;
    const display: DisplaySettings = {
      readingDirection: this.pickEnum(d['readingDirection'], ['ltr', 'rtl'], fallback.display.readingDirection),
      screenOrientation: this.pickEnum(
        d['screenOrientation'] === 'default' ? 'auto' : d['screenOrientation'],
        ['auto', 'portrait', 'landscape', 'portrait-inverted', 'landscape-inverted'],
        fallback.display.screenOrientation,
      ),
      pageLayout: normalizePageLayout(d['pageLayout']) ?? fallback.display.pageLayout,
      interfaceTheme: this.pickEnum(d['interfaceTheme'], ['auto', 'light', 'dark'], fallback.display.interfaceTheme),
      viewerMode: this.pickEnum(d['viewerMode'], ['paged', 'vertical-scroll', 'horizontal-scroll', 'stacked'], fallback.display.viewerMode),
      zoom: normalizeZoom(d['zoom']) ?? fallback.display.zoom,
      magnifierZoom: this.pickNumber(d['magnifierZoom'], MAGNIFIER_BOUNDS.min, MAGNIFIER_BOUNDS.max, fallback.display.magnifierZoom),
      keepAwake: typeof d['keepAwake'] === 'boolean' ? d['keepAwake'] : fallback.display.keepAwake,
    };

    const f = (i.filters ?? {}) as Record<string, unknown>;
    const filters: FilterSettings = {
      brightness: this.pickFilter(f['brightness'], fallback.filters.brightness, FILTER_BOUNDS.brightness),
      blueLight: this.pickFilter(f['blueLight'], fallback.filters.blueLight, FILTER_BOUNDS.blueLight),
      contrast: this.pickFilter(f['contrast'], fallback.filters.contrast, FILTER_BOUNDS.contrast),
      grayscale: this.pickToggle(f['grayscale'], fallback.filters.grayscale),
      sepia: this.pickFilter(f['sepia'], fallback.filters.sepia, FILTER_BOUNDS.sepia),
      grain: this.pickFilter(f['grain'], fallback.filters.grain, FILTER_BOUNDS.grain),
      imageSmooth: this.pickFilterMethod(f['imageSmooth'], fallback.filters.imageSmooth),
    };

    return { display, filters, providerId: this.resolveProviderId(i.providerId) };
  }

  /** A registered provider id, or MangaDex when the stored value is missing or unknown. */
  private resolveProviderId(raw: unknown): string {
    if (typeof raw === 'string') {
      const found = this.registry.byId(raw);
      if (found !== undefined) return found.id;
    }
    return DEFAULT_PROVIDER_ID;
  }

  private pickEnum<T extends string>(
    raw: unknown,
    allowed: readonly T[],
    fallback: T,
  ): T {
    return typeof raw === 'string' && (allowed as readonly string[]).includes(raw)
      ? (raw as T)
      : fallback;
  }

  private pickNumber(raw: unknown, min: number, max: number, fallback: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, raw));
  }

  private pickFilter(
    raw: unknown,
    fallback: FilterSlider,
    bounds: { min: number; max: number },
  ): FilterSlider {
    if (typeof raw !== 'object' || raw === null) return fallback;
    const r = raw as { enabled?: unknown; value?: unknown };
    return {
      enabled: typeof r.enabled === 'boolean' ? r.enabled : fallback.enabled,
      value: typeof r.value === 'number'
        ? Math.min(bounds.max, Math.max(bounds.min, r.value))
        : fallback.value,
    };
  }

  private pickFilterMethod(raw: unknown, fallback: FilterMethod): FilterMethod {
    if (typeof raw !== 'object' || raw === null) return fallback;
    const r = raw as { method?: unknown };
    const method = this.pickEnum(
      r.method,
      ['none', 'nearest-neighbor'],
      fallback.method,
    );
    return { method };
  }

  private pickToggle(raw: unknown, fallback: FilterToggle): FilterToggle {
    if (typeof raw !== 'object' || raw === null) return fallback;
    const r = raw as { enabled?: unknown };
    return { enabled: typeof r.enabled === 'boolean' ? r.enabled : fallback.enabled };
  }
}