import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

/** A screenshot row as reported by Android's MediaStore. */
export interface ScreenshotCandidate {
  /** MediaStore row id; stable for the life of the file. */
  readonly mediaId: number;
  /** `content://media/external/images/media/<id>` — readable while granted. */
  readonly uri: string;
  /** Gallery file name, e.g. `Screenshot_2024-05-01-12-00-00-123_com.app.png`. */
  readonly name: string;
  readonly mime: string;
  /** Folder the shot lives in (`Pictures/Screenshots/`, `DCIM/Screenshots/`, …). */
  readonly folder: string;
  readonly size: number;
  /** When the shot was taken, epoch millis (DATE_TAKEN, else DATE_ADDED). */
  readonly takenAt: number;
}

/** Where the app's copy landed, plus the rendered thumbnail. */
export interface ScreenshotCopyResult {
  /** Absolute path under app storage: `…/files/emaki/screenshots/<file>`. */
  readonly path: string;
  readonly fileName: string;
  /** Absolute path of the grid thumbnail (falls back to `path`). */
  readonly thumbPath: string;
  readonly thumbFileName: string;
  readonly size: number;
  readonly takenAt: number;
}

export interface ScreenshotAccess {
  readonly granted: boolean;
  /** Android 14+: the user shared only some photos, which cannot include a new shot. */
  readonly partial: boolean;
  /** Android API level, so JS can explain what the grant means. */
  readonly sdkInt: number;
}

/**
 * Shape of the `ScreenshotWatch` native plugin (see native/screenshot-watch).
 * Native-only: `registerPlugin` is the supported way to reach it, and the
 * proxy dispatches by plugin + method name.
 */
interface ScreenshotWatchPlugin {
  checkAccess(): Promise<ScreenshotAccess>;
  requestAccess(): Promise<ScreenshotAccess>;
  openSettings(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  sweep(args: { since: number }): Promise<{ items: ScreenshotCandidate[] }>;
  /** Periods when Emaki was visible; an open period ends at call time. */
  getForegroundSpans(): Promise<{
    spans: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  }>;
  copyToApp(args: {
    uri: string;
    mediaId: number;
    name: string;
    mime: string;
    takenAt: number;
  }): Promise<ScreenshotCopyResult>;
  remove(args: { path: string; thumbPath?: string }): Promise<void>;
  clearAll(): Promise<void>;
  addListener(
    eventName: 'screenshot',
    listener: (item: ScreenshotCandidate) => void,
  ): Promise<PluginListenerHandle>;
}

/** Typed proxy for the native plugin. Only call it on Android. */
export const ScreenshotWatch = registerPlugin<ScreenshotWatchPlugin>('ScreenshotWatch');

/**
 * Screenshot capture is Android-specific: iOS has no equivalent MediaStore
 * and the web build cannot see the gallery.
 */
export function screenshotWatchAvailable(): boolean {
  return Capacitor.getPlatform() === 'android';
}
