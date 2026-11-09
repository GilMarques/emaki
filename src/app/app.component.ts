import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  viewChild,
} from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import {
  IonApp,
  IonContent,
  IonFooter,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonMenu,
  IonMenuToggle,
  IonModal,
  IonRouterOutlet,
  IonSpinner,
  IonSplitPane,
  IonTitle,
  IonToast,
  IonToolbar,
  MenuController,
} from '@ionic/angular/standalone';

import type { TaskProgress } from './core/tasks/task-manager.model';
import { TaskManagerService } from './core/tasks/task-manager.service';
import { LogService } from './core/services/log.service';
import { SettingsService } from './core/services/settings.service';
import { BookFlipService } from './core/services/book-flip.service';
import { BookstoreService } from './core/services/bookstore.service';
import { MagnifierStateService } from './core/services/magnifier-state.service';
import { MenuStateService } from './core/services/menu-state.service';
import { MegaAccountService } from './core/sync/mega-account.service';
import { ScreenshotShelfService } from './core/services/screenshot-shelf.service';
import { ViewerPage } from './features/viewer/viewer.page';

@Component({
  selector: 'app-root',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
imports: [
    RouterLink,
    RouterLinkActive,
    IonApp,
    IonContent,
    IonFooter,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonMenu,
    IonMenuToggle,
    IonModal,
    IonRouterOutlet,
    IonSpinner,
    IonSplitPane,
    IonTitle,
    IonToast,
    IonToolbar,
    ViewerPage,
  ],
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
})
export class AppComponent {
  private readonly settings = inject(SettingsService);

  /** Catalogue Browse opens: the provider chosen in Settings, MangaDex by default. */
  public readonly browseProviderId = this.settings.browseProviderId;
  private readonly bookstore = inject(BookstoreService);
  private readonly tasks = inject(TaskManagerService);
  private readonly account = inject(MegaAccountService);
  private readonly menuController = inject(MenuController);

  /** Docked sidebar state (shared with every page's menu button). */
  public readonly menu = inject(MenuStateService);

  /**
   * Keeping screenshots starts at launch: the native observer and the resume
   * sweep both live here, not on the Screenshots page.
   */
  public readonly screenshots = inject(ScreenshotShelfService);
  public readonly screenshotsAvailable = this.screenshots.available;
  public readonly lastScreenshot = this.screenshots.lastCapture;

  /** Health of the MEGA connection, shown as the dot beside Sync. */
  public readonly syncHealth = this.account.health;

  /** Tooltip for the Sync shortcut: what the dot is actually saying. */
  public readonly syncTitle = computed(() => {
    switch (this.syncHealth()) {
      case 'ok':
        return 'Sync — MEGA is reachable';
      case 'error':
        return 'Sync — MEGA did not answer';
      case 'unknown':
        return 'Sync — not checked yet';
      default:
        return 'Sync — not signed in';
    }
  });

  /** Background jobs in the side menu — downloads and enhancements mixed,
   *  newest first, at most five. */
  public readonly backgroundTasks = computed(() => this.tasks.tasks().slice(0, 5));

  /** Menu icon for a task: sparkles for upscaling, the download glyph otherwise. */
  public taskIcon(task: TaskProgress): string {
    return task.kind === 'upscale' ? 'sparkles' : 'download-outline';
  }

  /** Dismiss the "screenshot kept" toast. */
  public dismissScreenshotToast(): void {
    this.screenshots.dismissCapture();
  }

  /** Compact status line under a task's title. */
  public taskDetail(task: TaskProgress): string {
    const count = `${task.total} page${task.total === 1 ? '' : 's'}`;
    const verb = task.kind === 'upscale' ? 'enhanced' : 'downloaded';
    switch (task.status) {
      case 'queued':
        return 'Queued';
      case 'processing':
        return `${task.done} / ${count} ${verb}`;
      case 'done':
        return `${count} ${verb}`;
      case 'error':
        return task.error ?? (task.kind === 'upscale' ? 'Enhancement failed' : 'Download failed');
      case 'cancelled':
        return 'Cancelled';
    }
  }

  /** Drives the reader overlay — true whenever a book is open. */
  public readonly isReaderOpen = computed(() => this.bookstore.state().book !== null);

  /** Loupe is up. The reader sheet must not drag while it is. */
  public readonly magnifierActive = inject(MagnifierStateService).active;

  private readonly flip = inject(BookFlipService);

  /**
   * The reader sheet host. `#readerSheet` is the IonModal component, which has
   * no gesture — the gesture lives on the host element.
   */
  private readonly readerSheet = viewChild('readerSheet', { read: ElementRef });

  /**
   * The sidebar's sync shortcut, on the drawer layout.
   *
   * Docked, the split pane leaves the menu in place. Below `md` the menu is a
   * drawer, so navigating should close it.
   */
  public closeDrawer(): void {
    if (!this.menu.docked()) void this.menuController.close('start');
  }

  /**
   * The sheet has finished animating out. Only now stop the renderer and
   * clear the open book — doing it while the sheet is still sliding away made
   * the viewer swap to "No book open" mid-animation.
   */
  public onReaderDismissed(): void {
    this.bookstore.closeBook();
  }

  /**
   * Film-grain overlay opacity. Grain is a texture layer, not a CSS filter —
   * mapping it onto `brightness()` would only darken the app. 0 = off; at 100
   * the noise sheet runs at 90% so the specks stay clearly visible.
   */
  public readonly grainOpacity = computed(() => {
    const grain = this.settings.settings().filters.grain;
    if (!grain.enabled) return 0;
    return (Math.min(100, Math.max(0, grain.value)) / 100) * 0.9;
  });

  constructor() {
    // Start the debug log (session marker + file sink) at launch rather than
    // when the log viewer is first opened.
    inject(LogService);

    // Keep the sidebar's health dot meaningful before Sync is ever opened.
    if (this.account.signedIn()) void this.account.probe();

    // Apply theme at the document level so every page inherits it.
    effect(() => {
      applyTheme(this.settings.settings().display.interfaceTheme);
    });

    // The sheet gesture is already listening by the time a page turn or the
    // loupe starts (that press is the drag). pointer-events does not cancel
    // that listener; turning the gesture off does, and snaps a partial drag
    // back to the open breakpoint. It stays off until the page has settled.
    //
    // The lock is read before the gesture. The modal creates the gesture when
    // it presents, so the first run often finds none — returning first would
    // drop the subscription, and the viewer's enable(false) would never be
    // undone after the first page.
    effect((onCleanup) => {
      const locked = this.magnifierActive() || this.flip.pageTurning();
      const modal = this.readerSheet()?.nativeElement as ReaderSheetElement | undefined;
      const gesture = modal?.gesture;
      if (gesture === undefined || typeof gesture.enable !== 'function') return;
      gesture.enable(!locked);
      if (!locked) return;
      // Aborting a sheet drag that this press already started snaps the sheet
      // back open and turns the gesture on again when that snap finishes.
      // Put the lock back if the leaf is still moving.
      const timer = window.setTimeout(() => gesture.enable?.(false), 600);
      onCleanup(() => window.clearTimeout(timer));
    });
  }
}

/** ion-modal instance fields the sheet gesture hangs off. Not a public input. */
interface ReaderSheetElement extends HTMLElement {
  gesture?: { enable?: (enabled?: boolean) => void };
}

/**
 * Apply a theme via two classes on <html>:
 *  - ov-theme-light / ov-theme-dark → our own hook for app-wide overrides
 *  - ion-palette-dark               → Ionic's dark-mode palette trigger
 *
 * 'auto' falls through to Ionic's prefers-color-scheme media query.
 */
function applyTheme(theme: 'auto' | 'light' | 'dark'): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.remove('ov-theme-light', 'ov-theme-dark', 'ion-palette-dark');
  if (theme === 'light') root.classList.add('ov-theme-light');
  else if (theme === 'dark') {
    root.classList.add('ov-theme-dark', 'ion-palette-dark');
  }
}

