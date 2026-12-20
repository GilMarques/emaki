import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { IonButton, IonContent, IonIcon } from '@ionic/angular/standalone';

import { buildHxHChapterOneSample } from '../../core/debug/sample-books';
import type { Page } from '../../core/models/book.model';
import { transitionForMode, type FilterSettings } from '../../core/models/settings.model';
import { BookFlipService } from '../../core/services/book-flip.service';
import { BookstoreService } from '../../core/services/bookstore.service';
import { FilePageService } from '../../core/services/file-page.service';
import { KeepAwakeService } from '../../core/services/keep-awake.service';
import { MagnifierStateService } from '../../core/services/magnifier-state.service';
import { ShelfService } from '../../core/services/shelf.service';
import { ScanEnhancementService } from '../../core/services/scan-enhancement.service';
import { SettingsService } from '../../core/services/settings.service';
import { CoverComponent } from '../../shared/cover.component';
import { BookSpreadComponent } from './book-spread.component';
import { MagnifierComponent, placedPageRect } from './magnifier.component';
import { PageThumbComponent } from './page-thumb.component';
import { PageThumbnailService } from './page-thumbnail.service';

type GestureAxis = 'horizontal' | 'vertical';

interface PanExtents {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly overflowX: number;
  readonly overflowY: number;
}

/**
 * v1 Viewer: headerless, full-bleed book spread with a small, transparent,
 * centered-top floating button that opens a tabbed quick-actions modal.
 *
 * Pointer routing on `.stage`:
 *  - Vertical drag pans when the page is taller than the viewport.
 *  - Horizontal drag pans until the page edge, then relays to page-flip.
 *  - Quick tap still relays a corner flip when wheel zoom is at 1×.
 *  - Hold 300ms opens the magnifier loupe.
 */
@Component({
  selector: 'ov-viewer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonContent, IonButton, IonIcon, BookSpreadComponent, MagnifierComponent, CoverComponent, PageThumbComponent],
  templateUrl: './viewer.page.html',
  styleUrls: ['./viewer.page.scss'],
  host: {
    '[attr.dir]': 'direction()',
  },
})
export class ViewerPage {
  private readonly bookstore = inject(BookstoreService);
  private readonly settings = inject(SettingsService);
  private readonly magnifierState = inject(MagnifierStateService);
    private readonly flip = inject(BookFlipService);
    private readonly shelf = inject(ShelfService);
    private readonly scan = inject(ScanEnhancementService);
    private readonly filePages = inject(FilePageService);
    private readonly thumbs = inject(PageThumbnailService);
    private readonly keepAwake = inject(KeepAwakeService);

  /** Open book, or null. Bound to the spread component. */
  public readonly openBook = computed(() => this.bookstore.state().book);

  /** CSS `filter` string applied to the spread wrapper. */
  public readonly canvasFilter = computed(() => buildFilterString(this.settings.settings().filters));

  /** CSS `image-rendering` for the spread — driven by image-smooth setting. */
  public readonly imageRendering = computed(() => {
    const method = this.settings.settings().filters.imageSmooth.method;
    return method === 'nearest-neighbor' ? 'pixelated' : 'auto';
  });

  /** Reading direction bound to the host `[dir]` attribute. */
  public readonly direction = computed<'ltr' | 'rtl'>(() => this.settings.settings().display.readingDirection);

  /** Page curl in page mode, a slide in either scroll mode. */
  private readonly pageTransition = computed(() =>
    transitionForMode(this.settings.settings().display.viewerMode),
  );

  /** Page curl is the only effect that hands the gesture to page-flip. */
  private readonly usesCurl = computed(() => this.pageTransition() === 'page-curl');

  /** Scroll modes slide with the finger along one axis. Page mode curls. */
  private readonly slideAxis = computed<'horizontal' | 'vertical' | null>(() => {
    const transition = this.pageTransition();
    if (transition === 'slide-vertical') return 'vertical';
    if (transition === 'slide-horizontal' || transition === 'stacked') return 'horizontal';
    return null;
  });

  /** Letterbox around the page, sampled from the page margin. */
  public readonly viewerBackground = this.flip.surroundColor;

  /**
   * While a page is moving, the service paints the letterbox from that
   * motion: the curl's fold, or how far a vertical/horizontal slide has
   * traveled. A CSS fade on top of that would finish after the page settled.
   */
  public readonly surroundTracksFlip = computed(() => {
    const state = this.flip.flipState();
    return (
      state === 'user_fold' ||
      state === 'fold_corner' ||
      state === 'flipping' ||
      this.flip.surroundLive()
    );
  });

  /** Progress string for the future bottom-sheet. */
  public readonly progress = computed(() => {
    const s = this.bookstore.state();
    if (s.book === null) return '';
    return `${s.currentIndex + 1} / ${s.book.pages.length}`;
  });

  // ──────────── Pages menu (bottom tap → page grid) ────────────

  /** Whether the pages menu (title + page thumbnails) is open. */
  public readonly pagesOpen = signal(false);
  private readonly pagesScroll = viewChild<ElementRef<HTMLElement>>('pagesScroll');
  /** Mouse/pen drag of the thumbnail strip. Touch uses native pan-x. */
  private pagesDrag: {
    pointerId: number;
    startX: number;
    scrollLeft: number;
    moved: boolean;
    samples: { t: number; x: number }[];
  } | null = null;
  /** A drag must not also activate the thumbnail that was pressed. */
  private suppressThumbClick = false;
  private pagesFlingFrame = 0;

  /** All pages of the open book, in order. */
  public readonly pages = computed<readonly Page[]>(() => this.openBook()?.pages ?? []);

  /** Index of the page currently on screen. */
  public readonly currentIndex = computed(() => {
    const s = this.bookstore.state();
    return s.book === null ? 0 : s.currentIndex;
  });

  /** Read progress as a 0–100 percentage for the menu's progress bar. */
  public readonly progressPercent = computed(() => {
    const total = this.pages().length;
    if (total === 0) return 0;
    return ((this.currentIndex() + 1) / total) * 100;
  });

  // ──────────── Magnifier state ────────────

  /** Reference to the stage element (.stage) for rect queries. */
  private readonly stageRef = viewChild<ElementRef<HTMLDivElement>>('stage');

  /** Live loupe-visible flag for the template. */
  public readonly magnifierActive = this.magnifierState.active;

  /** Pointer X/Y in viewport coords. */
  public readonly pointerX = signal(0);
  public readonly pointerY = signal(0);

  /** Snapshot of the stage's viewport-relative rect. Updated on activation. */
  private readonly _hostRect = signal<DOMRect | null>(null);
  public readonly hostRect = this._hostRect.asReadonly();

  /** Pan offset applied to `<ov-book-spread>` when the page exceeds the stage. */
  private readonly panOffsetX = signal(0);
  private readonly panOffsetY = signal(0);

  // ──────────── Book-boundary slide transition ────────────

  /** Horizontal offset (px) of the slide layer while crossing into the next/prev book. */
  private readonly _bookTransitionX = signal(0);
  public readonly bookTransitionX = this._bookTransitionX.asReadonly();

  /** True while the slide layer is animating (CSS transition on transform). */
  private readonly _slideAnimating = signal(false);
  public readonly slideAnimating = this._slideAnimating.asReadonly();

  /** Gates all stage input while a book transition is running. */
  private readonly _transitioning = signal(false);

  /** Active book-transition direction during a drag, or null. */
  private readonly _transitionDir = signal<'next' | 'prev' | null>(null);
  /** True while a boundary drag is being finger-followed. */
  private bookDragActive = false;

  /** Transform for the slide layer (translateX only — pan/zoom stays on the spread). */
  public readonly slideTransform = computed(() => `translateX(${this._bookTransitionX()}px)`);

  /**
   * Stage-relative rect (px) where the target book's page is rendered during
   * a boundary drag. Matches the current page's rect so the reveal lines up
   * exactly with where the mounted book will appear.
   */
  public readonly previewRect = computed(() => {
    const stage = this.hostRect();
    const img = this.pageImageRect();
    if (stage === null || img === null) return null;
    return {
      left: img.left - stage.left,
      top: img.top - stage.top,
      width: img.width,
      height: img.height,
    };
  });

  /** Transform for the preview layer: it slides in from the opposite edge,
   *  tracking the finger (translateX = slide - sign·width). */
  public readonly previewTransform = computed(() => {
    const dir = this._transitionDir();
    const slide = this._bookTransitionX();
    const width = this.hostRect()?.width ?? window.innerWidth;
    if (dir === null) return 'translateX(0px)';
    const sign = this.bookCommitSign(dir);
    return `translateX(${slide - sign * width}px)`;
  });

  /** URL of the target book's resume page, shown as the transition preview. */
  public readonly boundaryPreviewUrl = computed<string | null>(() => {
    const dir = this._transitionDir();
    const state = this.bookstore.state();
    if (dir === null || state.book === null) return null;
    const id =
      dir === 'next' ? this.shelf.nextBookId(state.book.id) : this.shelf.prevBookId(state.book.id);
    if (id === null) return null;
    const book = this.shelf.byId(id);
    if (book === undefined || book.pages.length === 0) return null;
    const idx = clamp(this.shelf.progressFor(id), 0, book.pages.length - 1);
    return book.pages[idx].url ?? book.pages[0].url;
  });

  public readonly panTransform = computed(() => {
    const s = this.bookstore.zoom();
    return `translate(${this.panOffsetX()}px, ${this.panOffsetY()}px) scale(${s})`;
  });

  /** Book-wide rendered page size — read from the mounted page-flip instance
   *  (set at mount from the book's fit), NOT the current page, so pan and
   *  magnifier geometry stay stable across page turns. */
  private readonly renderedPageSize = computed(() => this.flip.bookPageSize());
  /** Rendered page size at the current wheel-zoom scale (bookstore.zoom). */
  private readonly effectivePageSize = computed<{ width: number; height: number } | null>(() => {
    const base = this.renderedPageSize();
    if (base === null) return null;
    const s = this.bookstore.zoom();
    return { width: base.width * s, height: base.height * s };
  });

  private readonly panExtents = computed<PanExtents>(() => {
    const stage = this.hostRect();
    if (stage === null) {
      return { minX: 0, maxX: 0, minY: 0, maxY: 0, overflowX: 0, overflowY: 0 };
    }

    const scale = this.bookstore.zoom();
    // No pan until a book is mounted. The spread fills the stage; the page
    // bitmap is letterboxed inside it and is not the transformed box.
    if (this.renderedPageSize() === null) {
      return { minX: 0, maxX: 0, minY: 0, maxY: 0, overflowX: 0, overflowY: 0 };
    }

    // The transform scales the whole stage-sized spread from its top-left,
    // letterbox included. Pan limits have to be that box, not the page bitmap:
    // a fitted page is shorter or narrower than the stage, and clamping to the
    // page forces the cursor-anchor offset back to 0, so the page grows from
    // the corner instead of the pointer.
    const effW = stage.width * scale;
    const effH = stage.height * scale;

    const minX = effW >= stage.width ? -(effW - stage.width) : 0;
    const maxX = effW >= stage.width ? 0 : stage.width - effW;
    const minY = effH >= stage.height ? -(effH - stage.height) : 0;
    const maxY = effH >= stage.height ? 0 : stage.height - effH;

    return {
      minX,
      maxX,
      minY,
      maxY,
      overflowX: Math.max(0, effW - stage.width),
      overflowY: Math.max(0, effH - stage.height),
    };
  });

  /**
   * Viewport rect where the current page image is drawn. The leaf is centered
   * in the canvas, then the wheel zoom scales that box from the spread's
   * top-left — the pointer maps through this rect onto the source image.
   */
  public readonly pageImageRect = computed<DOMRect | null>(() => {
    const stage = this.hostRect();
    const frame = this.flip.pageFrame();
    if (stage === null || frame === null) return null;
    return placedPageRect(stage, this.panOffsetX(), this.panOffsetY(), frame, this.bookstore.zoom());
  });

  /** Viewport size. */
  private readonly _viewportWidth = signal(0);
  private readonly _viewportHeight = signal(0);
  public readonly viewportWidth = this._viewportWidth.asReadonly();
  public readonly viewportHeight = this._viewportHeight.asReadonly();

  /** URL of the current page image (enhanced derivative when ready, else original). */
  public readonly currentPageUrl = computed<string | null>(() => {
    const page = this.bookstore.currentPage();
    return page === null ? null : this.scan.displayUrlFor(page);
  });

  /** True when the open book has enhanced pages to compare against. */
  public readonly canToggleEnhanced = computed(() => {
    // The revision moves whenever a page completes, so the button appears as
    // soon as there is something to flip to.
    this.scan.revision();
    return this.scan.hasEnhancedPages(this.openBook()?.id ?? null);
  });

  /** True while the reader shows the original scans instead of the enhanced ones. */
  public readonly showOriginal = this.scan.showOriginal;

  /** Flip between the enhanced scans and the originals. */
  public toggleEnhanced(): void {
    this.scan.toggleOriginal();
  }

  /** Magnification factor (live from Preferences). */
  public readonly magnifierZoom = computed(() => this.settings.settings().display.magnifierZoom);

  /** Natural pixel size of the current page image. */
  public readonly naturalSize = signal<{ width: number; height: number } | null>(null);

  constructor() {
    if (this.bookstore.state().book === null) {
      const first = this.shelf.books()[0];
      if (first !== undefined) this.bookstore.openById(first.id);
      else this.bookstore.openBook(buildHxHChapterOneSample());
    }

    effect(() => {
      const url = this.currentPageUrl();
      this.naturalSize.set(null);
      if (url === null) return;
      const img = new Image();
      img.onload = () => {
        if (this.currentPageUrl() !== url) return;
        this.naturalSize.set({ width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => {
        if (this.currentPageUrl() !== url) return;
        this.naturalSize.set(null);
      };
      img.src = url;
    });
    // Recenter only when the display geometry changes. Page-flip owns page
    // turns; reacting to its current-index signal here causes a full Angular
    // update at the end of every animation.
    effect(() => {
      this.settings.settings().display.zoom;
      this.settings.settings().display.pageLayout;
      untracked(() => {
        if (this.panOffsetX() !== 0 || this.panOffsetY() !== 0) {
          this.resetPan();
        }
        this.stopMomentum();
      });
    });

    // When an enhanced derivative completes (or its blob URL becomes ready),
    // refresh the mounted page-flip at a safe (idle) moment so the improved page
    // shows without navigating. Also watch FilePageService.revision() so the
    // late-arriving blob URL for a freshly-enhanced page is picked up.
    effect(() => {
      this.scan.revision();
      this.filePages.revision();
      untracked(() => this.flip.refreshImages());
    });

    // Keep the screen on while reading when the setting is enabled.
    effect(() => {
      const keep = this.settings.settings().display.keepAwake && this.openBook() !== null;
      if (keep) this.keepAwake.enable();
      else this.keepAwake.disable();
    });

    // Thumbnails belong to the open book. A different book must not keep the
    // previous chapter's JPEGs, and must not show them under the new pages.
    let thumbBookId: string | null = null;
    effect(() => {
      const id = this.openBook()?.id ?? null;
      if (id === thumbBookId) return;
      thumbBookId = id;
      this.thumbs.release();
    });

    // A vertical wheel has no horizontal scroll on this strip. Map it onto
    // scrollLeft. The listener is non-passive so the page behind does not move.
    effect((onCleanup) => {
      const el = this.pagesScroll()?.nativeElement;
      if (el === undefined) return;
      const onWheel = (event: WheelEvent): void => {
        if (el.scrollWidth <= el.clientWidth + 1) return;
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        if (delta === 0) return;
        el.scrollLeft += delta;
        event.preventDefault();
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      onCleanup(() => el.removeEventListener('wheel', onWheel));
    });
  }

  /** Open the pages menu (title + thumbnails). */
  public openPagesMenu(): void {
    this.pagesOpen.set(true);
  }

  /** Close the pages menu and drop the thumbnail cache. */
  public closePagesMenu(): void {
    this.stopPagesFling();
    this.pagesOpen.set(false);
    this.thumbs.release();
  }

  /** Jump to a page from the pages menu. */
  public goToPage(index: number): void {
    this.closePagesMenu();
    this.bookstore.goTo(index);
    this.flip.turnToPage(index);
  }

  /** Mouse and pen drag the thumbnail strip. Touch keeps the browser's pan. */
  public onPagesPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    const el = event.currentTarget;
    if (!(el instanceof HTMLElement)) return;
    this.stopPagesFling();
    this.pagesDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      scrollLeft: el.scrollLeft,
      moved: false,
      samples: [{ t: event.timeStamp, x: event.clientX }],
    };
  }

  public onPagesPointerMove(event: PointerEvent): void {
    const drag = this.pagesDrag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const el = event.currentTarget;
    if (!(el instanceof HTMLElement)) return;
    const dx = event.clientX - drag.startX;
    drag.samples.push({ t: event.timeStamp, x: event.clientX });
    if (drag.samples.length > 8) drag.samples.shift();
    if (!drag.moved) {
      if (Math.abs(dx) < 6) return;
      drag.moved = true;
      el.classList.add('is-dragging');
      // Capture only once it is a drag. Capturing on press retargets the
      // click to this strip, so a thumbnail tap never reaches its button.
      el.setPointerCapture(event.pointerId);
    }
    el.scrollLeft = drag.scrollLeft - dx;
  }

  public onPagesPointerUp(event: PointerEvent): void {
    const drag = this.pagesDrag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const el = event.currentTarget;
    if (el instanceof HTMLElement) {
      el.classList.remove('is-dragging');
      if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
    }
    this.pagesDrag = null;
    if (!(el instanceof HTMLElement)) return;
    // Pointer capture is not held for a tap, but a drag's click can still land
    // on the thumbnail. Swallow that click, then forget the flag.
    this.suppressThumbClick = true;
    setTimeout(() => {
      this.suppressThumbClick = false;
    }, 0);
    if (drag.moved) {
      this.flingPages(el, pagesReleaseVelocity(drag.samples));
      return;
    }
    const thumb = event.target instanceof Element ? event.target.closest('.page-thumb') : null;
    const index = Number(thumb?.getAttribute('data-index'));
    if (Number.isInteger(index)) this.goToPage(index);
  }

  public onPageThumbClick(index: number, event: Event): void {
    if (this.suppressThumbClick) {
      this.suppressThumbClick = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    this.goToPage(index);
  }

  /** Coast the strip after a drag. `velocity` is scroll px per millisecond. */
  private flingPages(el: HTMLElement, velocity: number): void {
    this.stopPagesFling();
    if (Math.abs(velocity) < 0.05) return;
    let last = performance.now();
    const step = (now: number): void => {
      const dt = Math.min(34, now - last);
      last = now;
      el.scrollLeft += velocity * dt;
      velocity *= Math.exp(-dt / 280);
      const max = el.scrollWidth - el.clientWidth;
      const stopped = Math.abs(velocity) < 0.02;
      const atEnd = (velocity < 0 && el.scrollLeft <= 0) || (velocity > 0 && el.scrollLeft >= max - 0.5);
      if (stopped || atEnd) {
        this.pagesFlingFrame = 0;
        return;
      }
      this.pagesFlingFrame = requestAnimationFrame(step);
    };
    this.pagesFlingFrame = requestAnimationFrame(step);
  }

  private stopPagesFling(): void {
    if (this.pagesFlingFrame === 0) return;
    cancelAnimationFrame(this.pagesFlingFrame);
    this.pagesFlingFrame = 0;
  }

  // ──────────── Book-boundary slide transition ────────────

  /** Drag direction toward the next book, or null when not at a boundary. */
  private bookBoundaryDirection(dx: number): 'next' | 'prev' | null {
    const rtl = this.direction() === 'rtl';
    if (rtl ? dx > 0 : dx < 0) return this.bookstore.hasNext() ? null : 'next';
    if (rtl ? dx < 0 : dx > 0) return this.bookstore.hasPrev() ? null : 'prev';
    return null;
  }

  /** Tap zone under a quick tap: which book boundary it points at. */
  private bookTapZone(clientX: number): 'next' | 'prev' | null {
    const stage = this.hostRect();
    if (stage === null) return null;
    const x = clientX - stage.left;
    const third = stage.width / 3;
    const rtl = this.direction() === 'rtl';
    if (x < third) return rtl ? 'next' : 'prev';
    if (x > 2 * third) return rtl ? 'prev' : 'next';
    return null;
  }

  /** Viewport-x sign the slide commits toward: -1 = left, +1 = right. */
  private bookCommitSign(dir: 'next' | 'prev'): 1 | -1 {
    const rtl = this.direction() === 'rtl';
    return dir === 'next' === !rtl ? -1 : 1;
  }

  /** Start a finger-followed boundary drag. */
  private beginBookTransition(dir: 'next' | 'prev'): void {
    this.clearHoldTimer();
    this.gestureAxis = null;
    this._transitionDir.set(dir);
    this.bookDragActive = true;
    this._transitioning.set(true);
    this._bookTransitionX.set(0);
  }

  /** Track the slide with the pointer during a boundary drag. The slide only
   *  moves toward the commit side (LTR next → left, prev → right), so the
   *  drag feels like pushing the current book off-screen. */
  private followBookDrag(event: PointerEvent): void {
    const dir = this._transitionDir();
    if (dir === null) return;
    const width = this.hostRect()?.width ?? window.innerWidth;
    const dx = event.clientX - this.holdStartX;
    const sign = this.bookCommitSign(dir);
    this._bookTransitionX.set(sign < 0 ? clamp(dx, -width, 0) : clamp(dx, 0, width));
    this.recordPanSample(event.clientX, event.clientY);
  }

  /** True when a boundary drag should commit to the transition. */
  private shouldCommitBookTransition(dir: 'next' | 'prev', slide: number, width: number): boolean {
    const sign = this.bookCommitSign(dir);
    const velocity = this.computePanVelocity('horizontal');
    const fling = Math.abs(velocity) > 1.5 && Math.sign(velocity) === sign;
    const dist = Math.abs(slide) > width * ViewerPage.BOOK_SWIPE_RATIO && Math.sign(slide) === sign;
    return dist || fling;
  }

  /** Run the full slide transition into the next/prev book. */
  private async commitBookTransition(dir: 'next' | 'prev'): Promise<void> {
    const state = this.bookstore.state();
    if (state.book === null) {
      this.cancelBookTransition();
      return;
    }
    const hasTarget =
      dir === 'next'
        ? this.shelf.nextBookId(state.book.id) !== null
        : this.shelf.prevBookId(state.book.id) !== null;
    if (!hasTarget) {
      this.cancelBookTransition();
      return;
    }

    this.bookDragActive = false;
    this._transitioning.set(true);
    const width = this.hostRect()?.width ?? window.innerWidth;
    const target = this.bookCommitSign(dir) * width;

    // Finish the push: the current book glides off-screen, fully revealing
    // the preview (target book's resume page) behind it.
    this._slideAnimating.set(true);
    this._bookTransitionX.set(target);
    await sleep(ViewerPage.BOOK_TRANSITION_MS);

    // Swap the book and wait for the flip instance to remount at the same
    // resume page the preview shows.
    if (dir === 'next') this.bookstore.openNext();
    else this.bookstore.openPrev();
    this.resetPan();
    await this.waitForFlipMount();

    // Snap back to rest with no transition: the mounted book renders exactly
    // where the preview did, so the hand-off is seamless. Clear the preview.
    this._slideAnimating.set(false);
    this._bookTransitionX.set(0);
    this._transitionDir.set(null);
    this._transitioning.set(false);
  }

  /** Snap the slide back to rest (no commit). */
  private cancelBookTransition(): void {
    this.bookDragActive = false;
    this._slideAnimating.set(true);
    this._bookTransitionX.set(0);
    setTimeout(() => {
      this._slideAnimating.set(false);
      this._transitioning.set(false);
      this._transitionDir.set(null);
    }, ViewerPage.BOOK_TRANSITION_MS);
  }

  /** Resolve once the flip instance is mounted (new book ready), or timeout. */
  private waitForFlipMount(timeoutMs = 3000): Promise<void> {
    return new Promise((resolve) => {
      const start = performance.now();
      const tick = (): void => {
        if (this.flip.mounted()) {
          resolve();
          return;
        }
        if (performance.now() - start > timeoutMs) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };
      tick();
    });
  }

  /** Scroll zooms the page around the cursor. No modifier key. */
  @HostListener('wheel', ['$event'])
  public onWheel(event: WheelEvent): void {
    event.preventDefault();

    const stage = this.stageRef()?.nativeElement;
    if (stage === undefined) return;
    const rect = stage.getBoundingClientRect();
    // Pan limits read this rect. It used to be captured only on pointerdown,
    // so a wheel before any click clamped the anchor offset to 0.
    this._hostRect.set(rect);
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    this.applyZoomAround(this.bookstore.zoom() * factor, event.clientX - rect.left, event.clientY - rect.top);
  }

  /**
   * Smallest zoom that still shows the whole page. The mounted fit is 1.
   * A page already larger than the stage may zoom out until it just fits,
   * and no further — past that the page floats in empty space.
   */
  private minVisibleZoom(): number {
    const stage = this.hostRect();
    const page = this.renderedPageSize();
    if (stage === null || page === null || page.width <= 0 || page.height <= 0) return 1;
    const fit = Math.min(stage.width / page.width, stage.height / page.height);
    return Math.min(1, fit);
  }

  /**
   * Zoom to an absolute factor around a stage-anchored point (CSS px, origin
   * at the stage's top-left). The spread point under the anchor stays put
   * while it scales, then the pan offset is clamped to the scaled stage.
   */
  private applyZoomAround(target: number, anchorX: number, anchorY: number): void {
    const oldZoom = this.bookstore.zoom();
    if (oldZoom <= 0) return;
    const minZoom = this.minVisibleZoom();
    const clamped = Math.min(4, Math.max(minZoom, target));
    const factor = clamped / oldZoom;
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.bookstore.setZoom(factor, minZoom);
    const newZoom = this.bookstore.zoom();
    if (newZoom === oldZoom) return; // already at a bound

    const k = newZoom / oldZoom;
    const nx = anchorX - (anchorX - this.panOffsetX()) * k;
    const ny = anchorY - (anchorY - this.panOffsetY()) * k;
    const { minX, maxX, minY, maxY } = this.panExtents();
    this.panOffsetX.set(clamp(nx, minX, maxX));
    this.panOffsetY.set(clamp(ny, minY, maxY));
  }

  // ──────────── Magnifier + page-flip pointer relay ────────────

  private static readonly HOLD_MS = 300;
  /** Height of the tap zone at the bottom of the screen that opens the pages menu. */
  private static readonly PAGES_MENU_ZONE = 72;
  /**
   * Downward drags that start in this strip belong to the reader sheet, so
   * vertical mode can still be closed from the top of the screen.
   */
  private static readonly SHEET_DISMISS_PX = 72;
  /** Horizontal slide-out duration for the book-boundary transition (ms). */
  private static readonly BOOK_TRANSITION_MS = 300;
  /** Fraction of the viewport a boundary swipe must cover to commit. */
  private static readonly BOOK_SWIPE_RATIO = 0.25;
  /** Horizontal slop before a drag leaves the hold window (vertical uses axis lock only). */
  private static readonly HORIZONTAL_SLOP_PX = 8;
  /** Per-frame velocity decay while coasting after a pan release (~60fps frame). */
  private static readonly MOMENTUM_DECAY = 0.93;
  /** Coast stops below this px/ms velocity. */
  private static readonly MOMENTUM_STOP_VELOCITY = 0.03;
  /** Fling velocity cap at release (px/ms). */
  private static readonly MOMENTUM_MAX_VELOCITY = 3;

  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdStartX = 0;
  private holdStartY = 0;
  private panBaseX = 0;
  private panBaseY = 0;
  private gestureAxis: GestureAxis | null = null;
  /** Stage pointers currently down — two of them mean a pinch. */
  private readonly pointers = new Map<number, { x: number; y: number }>();
  /** Pinch baseline: finger distance and zoom when the second finger landed. */
  private pinch: {
    distance: number;
    zoom: number;
    anchorX: number;
    anchorY: number;
  } | null = null;
  /** True from the first pinch until every finger is up, so the leftover
   *  finger can't end up tapping, curling or loupe-ing. */
  private pinchConsumed = false;
  /** Recent pointer samples during a pan — used to derive release velocity. */
  private panSamples: Array<{ x: number; y: number; t: number }> = [];
  private momentumAxis: GestureAxis | null = null;
  private momentumVelocity = 0;
  private momentumRaf: number | null = null;
  /** True while a vertical or horizontal page slide is following the finger. */
  private pageDragActive = false;
  /** Pointer position on the slide axis where that drag began. */
  private pageSlideOrigin = 0;
  /** This press started in the sheet's dismiss strip. The viewer stays out of it. */
  private sheetDismissing = false;

  public onStagePointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    // Vertical mode uses a downward drag for the previous page. A drag that
    // starts at the top of the screen is the sheet dismiss instead, so leave
    // the pointer to ion-modal and don't capture it.
    if (this.slideAxis() === 'vertical' && this.isSheetDismissZone(event.clientY)) {
      this.sheetDismissing = true;
      return;
    }
    const stage = this.stageRef()?.nativeElement;
    if (stage === undefined) return;
    // Ignore input while a turn animation is running.
    if (this.flip.flipState() === 'flipping') return;
    // Ignore input while a slide turn is running.
    if (this.flip.turning()) return;
    // Ignore input while a book-boundary slide is running.
    if (this._transitioning()) return;

    // A second finger means a pinch, not a second single-pointer gesture.
    const alreadyDown = this.pointers.size;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (alreadyDown >= 1) {
      this.beginPinch();
      return;
    }

    this.stopMomentum();
    this.magnifierState.setHolding(true);
    this.gestureAxis = null;

    const rect = stage.getBoundingClientRect();
    this._hostRect.set(rect);
    this._viewportWidth.set(window.innerWidth);
    this._viewportHeight.set(window.innerHeight);
    this.pointerX.set(event.clientX);
    this.pointerY.set(event.clientY);
    this.holdStartX = event.clientX;
    this.holdStartY = event.clientY;
    this.clearHoldTimer();
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.magnifierState.setActive(true);
    }, ViewerPage.HOLD_MS);

    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // Best-effort — some browsers reject capture.
    }
  }

  public onStagePointerMove(event: PointerEvent): void {
    if (this.sheetDismissing) return;
    if (this.pinch !== null) {
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.updatePinch();
      return;
    }
    if (this.pinchConsumed) return; // leftover finger of a finished pinch

    const dx = event.clientX - this.holdStartX;
    const dy = event.clientY - this.holdStartY;

    if (this.bookDragActive && this._transitionDir() !== null) {
      this.followBookDrag(event);
      return;
    }

    if (this.pageDragActive) {
      this.followPageSlide(event);
      return;
    }

    if (this.magnifierState.relayFlip()) {
      this.flip.relayPointerMove(this.clampToPageX(event.clientX), event.clientY);
      return;
    }

    if (this.magnifierState.relayPan()) {
      this.applyPanFromDrag(dx, dy);
      this.recordPanSample(event.clientX, event.clientY);
      if (this.handoffPanToTurn(dx, dy, event)) return;
      return;
    }

    if (this.magnifierState.active()) {
      this.pointerX.set(event.clientX);
      this.pointerY.set(event.clientY);
      return;
    }

    if (this.holdTimer !== null) {
      this.tryBeginDragRelay(dx, dy, event);
    }
  }

  public onStagePointerUp(event: PointerEvent): void {
    if (this.sheetDismissing) {
      this.sheetDismissing = false;
      this.pointers.delete(event.pointerId);
      return;
    }
    this.pointers.delete(event.pointerId);
    if (this.pinch !== null || this.pinchConsumed) {
      // The pinch owns this gesture: keep the zoom it reached and let the
      // leftover finger do nothing (no tap, no curl, no loupe).
      this.pinch = null;
      this.clearHoldTimer();
      this.gestureAxis = null;
      this.magnifierState.endGesture();
      if (this.pointers.size === 0) this.pinchConsumed = false;
      return;
    }

    const wasPan = this.magnifierState.relayPan();
    const axis = this.gestureAxis;

    if (this.bookDragActive && this._transitionDir() !== null) {
      const dir = this._transitionDir() as 'next' | 'prev';
      const width = this.hostRect()?.width ?? window.innerWidth;
      const slide = this._bookTransitionX();
      this.bookDragActive = false;
      if (this.shouldCommitBookTransition(dir, slide, width)) {
        void this.commitBookTransition(dir);
      } else {
        this.cancelBookTransition();
      }
      this.clearHoldTimer();
      this.gestureAxis = null;
      this.magnifierState.endGesture();
      return;
    }

    if (this.pageDragActive) {
      this.pageDragActive = false;
      this.clearHoldTimer();
      this.gestureAxis = null;
      this.magnifierState.endGesture();
      if (event.type === 'pointercancel') this.flip.cancelUserSlide();
      else this.flip.endUserSlide();
      return;
    }

    if (this.magnifierState.relayFlip()) {
      // Release finishes the turn unless the last movement pulled the page
      // back. Stopping counts as the drag that got it there. A pull back
      // has to pass a small tolerance before it cancels.
      this.flip.relayPointerUp(this.clampToPageX(event.clientX), event.clientY);
    } else if (!this.magnifierState.active() && !wasPan && this.isQuickTap(event)) {
      if (this.isBottomZoneTap(event.clientY)) {
        this.openPagesMenu();
      } else if (this.bookTapZone(event.clientX) === 'next' && !this.bookstore.hasNext()) {
        void this.commitBookTransition('next');
      } else if (this.bookTapZone(event.clientX) === 'prev' && !this.bookstore.hasPrev()) {
        void this.commitBookTransition('prev');
      } else if (this.usesCurl() && this.bookstore.cornersVisible()) {
        this.flip.relayTap(event.clientX, event.clientY);
      } else {
        this.zoomTapFlip(event.clientX);
      }
    }

    this.clearHoldTimer();
    this.gestureAxis = null;
    this.magnifierState.endGesture();

    // Fling: keep gliding with the release velocity, decaying each frame.
    if (wasPan && axis !== null) {
      this.startMomentum(axis);
    }
  }

  /**
   * Switch to a two-finger pinch: cancel the hold/loupe and any curl in
   * flight, then record the baseline (finger distance + current zoom).
   */
  private beginPinch(): void {
    this.clearHoldTimer();
    if (this.magnifierState.relayFlip()) {
      // End the in-flight fold so the pinch isn't fighting the curl.
      const first = [...this.pointers.values()][0];
      if (first !== undefined) {
        this.flip.relayPointerUp(this.clampToPageX(first.x), first.y);
      }
    }
    this.abortPageSlide();
    this.magnifierState.endGesture();
    this.gestureAxis = null;
    this.pinchConsumed = true;

    const points = [...this.pointers.values()];
    if (points.length < 2) return;
    const [a, b] = points;
    const rect = this.stageRef()?.nativeElement.getBoundingClientRect();
    this.pinch = {
      distance: Math.hypot(a.x - b.x, a.y - b.y),
      zoom: this.bookstore.zoom(),
      // Anchor the zoom on the midpoint between the fingers, in stage px.
      anchorX: (a.x + b.x) / 2 - (rect?.left ?? 0),
      anchorY: (a.y + b.y) / 2 - (rect?.top ?? 0),
    };
  }

  /** Map the current finger distance onto the zoom, anchored where the pinch
   *  started, so the page scales under the fingers instead of drifting. */
  private updatePinch(): void {
    const pinch = this.pinch;
    if (pinch === null) return;
    const points = [...this.pointers.values()];
    if (points.length < 2) return;
    const [a, b] = points;
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinch.distance <= 0 || distance <= 0) return;
    this.applyZoomAround(pinch.zoom * (distance / pinch.distance), pinch.anchorX, pinch.anchorY);
  }

  /** True when pointer release is still within the hold slop (no pan / drag). */
  private isQuickTap(event: PointerEvent): boolean {    const dx = event.clientX - this.holdStartX;
    const dy = event.clientY - this.holdStartY;
    return (
      dx * dx + dy * dy <=
      ViewerPage.HORIZONTAL_SLOP_PX * ViewerPage.HORIZONTAL_SLOP_PX
    );
  }

  /** True when a tap lands in the bottom strip that opens the pages menu. */
  private isBottomZoneTap(clientY: number): boolean {
    return clientY >= window.innerHeight - ViewerPage.PAGES_MENU_ZONE;
  }

  /** Top strip of the screen, under the status bar, where a pull closes the reader. */
  private isSheetDismissZone(clientY: number): boolean {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--ion-safe-area-top');
    const safe = Number.parseFloat(raw);
    const top = Number.isFinite(safe) ? safe : 0;
    return clientY <= top + ViewerPage.SHEET_DISMISS_PX;
  }

  /**
   * Decide pan vs page turn once the user moves past slop.
   * The scroll modes follow the finger on their axis. Page mode curls.
   * The other axis still pans a zoomed page.
   */
  private tryBeginDragRelay(dx: number, dy: number, event: PointerEvent): void {
    const { overflowX, overflowY } = this.panExtents();

    if (
      Math.abs(dx) < ViewerPage.HORIZONTAL_SLOP_PX &&
      Math.abs(dy) < ViewerPage.HORIZONTAL_SLOP_PX
    ) {
      return;
    }

    if (Math.abs(dy) > Math.abs(dx)) {
      this.clearHoldTimer();
      if (this.slideAxis() === 'vertical') {
        const dir: 'next' | 'prev' = dy < 0 ? 'next' : 'prev';
        if (this.pageSlideReady(dir) && this.beginPageSlide(dir, this.holdStartY)) {
          this.followPageSlide(event);
          return;
        }
      }
      // Downward pulls at the top of the page (or on a page that fits the
      // height) belong to the modal sheet's own drag gesture, which closes
      // the reader. Leave those to Ionic; only pan when there is page above.
      const pullPastTop = dy > 0 && (overflowY <= 0 || this.panOffsetY() >= -1);
      if (!pullPastTop && overflowY > 0) {
        this.beginPanRelay('vertical');
        this.applyPanFromDrag(dx, dy);
      }
      return;
    }

    if (Math.abs(dx) < ViewerPage.HORIZONTAL_SLOP_PX) {
      return;
    }

    if (this.slideAxis() === 'horizontal') {
      const boundary = this.bookBoundaryDirection(dx);
      if (boundary !== null && this.horizontalEdgeReady(boundary)) {
        this.beginBookTransition(boundary);
        this.followBookDrag(event);
        return;
      }
      const dir = this.horizontalSlideDir(dx);
      if (this.pageSlideReady(dir) && this.beginPageSlide(dir, this.holdStartX)) {
        this.followPageSlide(event);
        return;
      }
      if (overflowX > 0) {
        this.beginPanRelay('horizontal');
        this.applyPanFromDrag(dx, dy);
      }
      return;
    }

    // Page mode. A fold past the last/first page starts a book slide (the lib
    // has no page to curl there). Otherwise the curl follows the finger.
    if (this.usesCurl()) {
      const boundary = this.bookBoundaryDirection(dx);
      if (boundary !== null && this.flipIntent(dx, event.clientX) === 'fold') {
        this.beginBookTransition(boundary);
        this.followBookDrag(event);
        return;
      }

      if (this.flipIntent(dx, event.clientX) === 'fold') {
        this.beginFlipRelay();
        this.flip.relayPointerMove(this.clampToPageX(event.clientX), event.clientY);
        return;
      }
    }

    if (overflowX > 0) {
      this.beginPanRelay('horizontal');
      this.applyPanFromDrag(dx, dy);
    }
  }

  /**
   * A pan that has reached the edge of a zoomed page hands off to the turn
   * for this mode: a curl, a finger-followed slide, or the next book.
   */
  private handoffPanToTurn(dx: number, dy: number, event: PointerEvent): boolean {
    if (this.gestureAxis === 'vertical' && this.slideAxis() === 'vertical') {
      const dir: 'next' | 'prev' = dy < 0 ? 'next' : 'prev';
      if (!this.pageSlideReady(dir) || !this.beginPageSlide(dir, event.clientY)) return false;
      this.magnifierState.setRelayPan(false);
      this.followPageSlide(event);
      return true;
    }

    if (this.gestureAxis !== 'horizontal') return false;

    if (this.slideAxis() === 'horizontal') {
      const boundary = this.bookBoundaryDirection(dx);
      if (boundary !== null && this.horizontalEdgeReady(boundary)) {
        this.magnifierState.setRelayPan(false);
        this.beginBookTransition(boundary);
        this.followBookDrag(event);
        return true;
      }
      const dir = this.horizontalSlideDir(dx);
      if (!this.pageSlideReady(dir) || !this.beginPageSlide(dir, event.clientX)) return false;
      this.magnifierState.setRelayPan(false);
      this.followPageSlide(event);
      return true;
    }

    if (!this.usesCurl() || this.flipIntent(dx, event.clientX) !== 'fold') return false;
    this.magnifierState.setRelayPan(false);
    const boundary = this.bookBoundaryDirection(dx);
    if (boundary !== null) {
      this.beginBookTransition(boundary);
      this.followBookDrag(event);
      return true;
    }
    this.beginFlipRelay(event.clientX, event.clientY);
    this.flip.relayPointerMove(this.clampToPageX(event.clientX), event.clientY);
    return true;
  }

  private shouldBeginFlipRelay(dx: number): boolean {
    const { overflowX } = this.panExtents();
    if (overflowX <= 0) {
      return Math.abs(dx) >= ViewerPage.HORIZONTAL_SLOP_PX;
    }
    if (Math.abs(dx) < ViewerPage.HORIZONTAL_SLOP_PX) return false;
    // Same rule as a slide: the turn starts only once the drag has reached
    // the far side of this page. A landscape spread uses that travel to show
    // its other half first.
    return this.horizontalEdgeReady(this.horizontalSlideDir(dx));
  }

  private atLeftEdge(): boolean {
    const { overflowX } = this.panExtents();
    if (overflowX <= 0) return true;
    return this.panOffsetX() >= -1;
  }

  private atRightEdge(): boolean {
    const { minX, overflowX } = this.panExtents();
    if (overflowX <= 0) return true;
    return this.panOffsetX() <= minX + 1;
  }

  private applyPanFromDrag(dx: number, dy: number): void {
    const { minX, maxX, minY, maxY } = this.panExtents();

    if (this.gestureAxis === 'vertical') {
      this.panOffsetY.set(clamp(this.panBaseY + dy, minY, maxY));
      return;
    }

    if (this.gestureAxis === 'horizontal') {
      this.panOffsetX.set(clamp(this.panBaseX + dx, minX, maxX));
    }
  }

  private beginPanRelay(axis: GestureAxis): void {
    this.clearHoldTimer();
    this.gestureAxis = axis;
    this.panBaseX = this.panOffsetX();
    this.panBaseY = this.panOffsetY();
    this.magnifierState.setRelayPan(true);
  }

  /** Keep a rolling window of pan positions so release velocity is smooth. */
  private recordPanSample(x: number, y: number): void {
    this.panSamples.push({ x, y, t: performance.now() });
    if (this.panSamples.length > 8) this.panSamples.shift();
  }

  /**
   * Release velocity along `axis`, px/ms. Uses the last sample against the
   * most recent one at least 40ms earlier for stability; tiny velocities
   * (<= 0.15 px/ms) count as a stop so micro-drift never glides.
   */
  private computePanVelocity(axis: GestureAxis): number {
    const samples = this.panSamples;
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    let ref = samples[0];
    for (let i = samples.length - 2; i >= 0; i--) {
      ref = samples[i];
      if (last.t - samples[i].t >= 40) break;
    }
    const dt = last.t - ref.t;
    if (dt <= 0) return 0;

    const dv = axis === 'horizontal' ? last.x - ref.x : last.y - ref.y;
    let v = dv / dt;
    if (Math.abs(v) < 0.15) return 0;
    const max = ViewerPage.MOMENTUM_MAX_VELOCITY;
    return Math.max(-max, Math.min(max, v));
  }

  /** Glide the page after a pan release, decaying velocity to a stop. */
  private startMomentum(axis: GestureAxis): void {
    this.stopMomentum();
    const velocity = this.computePanVelocity(axis);
    if (velocity === 0) return;

    this.momentumAxis = axis;
    this.momentumVelocity = velocity;
    let last = performance.now();

    const step = (now: number): void => {
      const dt = Math.min(32, now - last);
      last = now;
      this.momentumVelocity *= Math.pow(ViewerPage.MOMENTUM_DECAY, dt / 16.667);

      const { minX, maxX, minY, maxY } = this.panExtents();
      if (this.momentumAxis === 'horizontal') {
        const next = clamp(this.panOffsetX() + this.momentumVelocity * dt, minX, maxX);
        if (next <= minX || next >= maxX) this.momentumVelocity = 0;
        this.panOffsetX.set(next);
      } else {
        const next = clamp(this.panOffsetY() + this.momentumVelocity * dt, minY, maxY);
        if (next <= minY || next >= maxY) this.momentumVelocity = 0;
        this.panOffsetY.set(next);
      }

      if (Math.abs(this.momentumVelocity) < ViewerPage.MOMENTUM_STOP_VELOCITY) {
        this.momentumRaf = null;
        this.momentumAxis = null;
        return;
      }
      this.momentumRaf = requestAnimationFrame(step);
    };

    this.momentumRaf = requestAnimationFrame(step);
  }

  /** Cancel a running coast and clear velocity history. */
  private stopMomentum(): void {
    if (this.momentumRaf !== null) {
      cancelAnimationFrame(this.momentumRaf);
      this.momentumRaf = null;
    }
    this.momentumAxis = null;
    this.momentumVelocity = 0;
    this.panSamples = [];
  }

  /**
   * Start the interactive curl: hand the pointer off to page-flip's fold
   * (USER_FOLD) so the page follows the finger. Releasing commits unless the
   * last movement pulled the page back past a small tolerance.
   */
  private beginFlipRelay(x?: number, y?: number): void {
    if (!this.usesCurl()) return;
    this.clearHoldTimer();
    this.gestureAxis = null;
    this.magnifierState.setRelayFlip(true);
    const px = x ?? this.holdStartX;
    const py = y ?? this.holdStartY;
    if (this.bookstore.cornersVisible()) {
      this.flip.relayPointerDown(px, py);
      this.holdReaderSheet();
      return;
    }
    // Zoomed: anchor the fold on the page edge nearest the pull so the curl
    // renders attached to the page even when the pointer starts on the grey.
    const e = this.pageEdges();
    if (e === null) {
      this.flip.relayPointerDown(px, py);
      this.holdReaderSheet();
      return;
    }
    const rtl = this.direction() === 'rtl';
    const center = (e.left + e.right) / 2;
    const pullNext = rtl ? px < center : px >= center;
    this.flip.relayPointerDown(pullNext ? e.right : e.left, py);
    this.holdReaderSheet();
  }

  /**
   * Abort a reader-sheet drag that already started on this press. The sheet
   * stays off until the page turn settles; the app effect turns it back on.
   */
  private holdReaderSheet(): void {
    const modal = this.stageRef()?.nativeElement.closest('ion-modal') as {
      gesture?: { enable?: (on: boolean) => void };
    } | null;
    modal?.gesture?.enable?.(false);
  }

  /** LTR next is a leftward drag. RTL mirrors it. */
  private horizontalSlideDir(dx: number): 'next' | 'prev' {
    const rtl = this.direction() === 'rtl';
    return (rtl ? dx > 0 : dx < 0) ? 'next' : 'prev';
  }

  /** The page can slide this way: there is a neighbor, and a zoomed page is at that edge. */
  private pageSlideReady(dir: 'next' | 'prev'): boolean {
    const axis = this.slideAxis();
    if (axis === null || this.flip.neighborPage(dir) === null) return false;
    return axis === 'vertical' ? this.verticalEdgeReady(dir) : this.horizontalEdgeReady(dir);
  }

  private horizontalEdgeReady(dir: 'next' | 'prev'): boolean {
    const { overflowX } = this.panExtents();
    if (overflowX <= 0) return true;
    const forwardIsLeft = this.direction() !== 'rtl';
    if (dir === 'next') return forwardIsLeft ? this.atRightEdge() : this.atLeftEdge();
    return forwardIsLeft ? this.atLeftEdge() : this.atRightEdge();
  }

  private verticalEdgeReady(dir: 'next' | 'prev'): boolean {
    const { overflowY } = this.panExtents();
    if (overflowY <= 0) return true;
    return dir === 'next' ? this.atBottomEdge() : this.atTopEdge();
  }

  private atTopEdge(): boolean {
    const { overflowY } = this.panExtents();
    if (overflowY <= 0) return true;
    return this.panOffsetY() >= -1;
  }

  private atBottomEdge(): boolean {
    const { minY, overflowY } = this.panExtents();
    if (overflowY <= 0) return true;
    return this.panOffsetY() <= minY + 1;
  }

  /**
   * Start a slide that tracks the finger. `origin` is the pointer coordinate
   * on that axis; a handoff from a pan passes the current point so the page
   * does not jump.
   */
  private beginPageSlide(dir: 'next' | 'prev', origin: number): boolean {
    const axis = this.slideAxis();
    if (axis === null) return false;
    const started = this.flip.beginUserSlide(dir, axis, this.direction() === 'rtl');
    if (!started) return false;
    this.clearHoldTimer();
    this.gestureAxis = null;
    this.pageDragActive = true;
    this.pageSlideOrigin = origin;
    this.holdReaderSheet();
    return true;
  }

  private followPageSlide(event: PointerEvent): void {
    const axis = this.slideAxis();
    if (axis === null) return;
    const delta = axis === 'horizontal' ? event.clientX - this.pageSlideOrigin : event.clientY - this.pageSlideOrigin;
    this.flip.moveUserSlide(delta);
  }

  /** Pinch, blur, or a cancelled pointer abandons the slide and restores the page. */
  private abortPageSlide(): void {
    if (!this.pageDragActive) return;
    this.pageDragActive = false;
    this.flip.cancelUserSlide();
  }

  /**
   * Turn one spread in `direction`. A tap still animates; a drag follows the
   * finger instead and does not come through here.
   */
  private turnPage(direction: 'next' | 'prev'): void {
    if (this.flip.turning()) return;
    const transition = this.pageTransition();

    if (transition === 'page-curl') {
      if (direction === 'next') this.flip.flipNext();
      else this.flip.flipPrev();
      return;
    }

    const target = this.flip.neighborPage(direction);
    if (target === null) return;

    this.flip.slideToPage(
      target,
      direction,
      transition === 'slide-vertical' ? 'vertical' : 'horizontal',
      this.direction() === 'rtl',
    );
  }

  /**
   * What a horizontal drag wants: always the interactive curl fold, when the
   * pull side is usable (near 1×: existing edge logic; zoomed: the page side
   * you pull from is on screen — grey surround included).
   */
  private flipIntent(dx: number, clientX: number): 'fold' | null {
    if (Math.abs(dx) < ViewerPage.HORIZONTAL_SLOP_PX) return null;
    if (this.panExtents().overflowX > 0 || this.bookstore.cornersVisible()) {
      return this.shouldBeginFlipRelay(dx) ? 'fold' : null;
    }
    return this.zoomedFoldAvailable(clientX) ? 'fold' : null;
  }

  /** Page's visible left/right edges in viewport coords. */
  private pageEdges(): { left: number; right: number } | null {
    const stage = this.hostRect();
    const eff = this.effectivePageSize();
    if (stage === null || eff === null) return null;
    const panX = this.panOffsetX();
    return { left: stage.left + panX, right: stage.left + panX + eff.width };
  }

  /** Clamp a viewport x into the page's visible bounds — drags that start or
   *  end on the grey grab the page's nearest edge instead of a point outside
   *  the book (page-flip's fold math throws for points too far outside). */
  private clampToPageX(clientX: number): number {
    const e = this.pageEdges();
    if (e === null) return clientX;
    return clamp(clientX, e.left, e.right);
  }

  /** Zoomed-out taps: the grey margins belong to the page — tapping the left
   *  or right third flips prev/next (mirrored for RTL) when that page edge is
   *  on screen. */
  private zoomTapFlip(clientX: number): void {
    const stage = this.hostRect();
    const eff = this.effectivePageSize();
    if (stage === null || eff === null) return;

    const panX = this.panOffsetX();
    const leftOn = panX >= -2 && panX <= stage.width;
    const rightOn = panX + eff.width >= 0 && panX + eff.width <= stage.width + 2;

    const x = clientX - stage.left;
    const third = stage.width / 3;
    const rtl = this.direction() === 'rtl';
    if (x < third && (rtl ? leftOn : rightOn)) {
      this.turnPage(rtl ? 'next' : 'prev');
    } else if (x > 2 * third && (rtl ? rightOn : leftOn)) {
      this.turnPage(rtl ? 'prev' : 'next');
    }
  }

  /**
   * At non-1× zoom the fold preview starts only when the side being pulled
   * is actually on screen (LTR: pull from the right half = next, needs the
   * right page edge visible; left half = prev, needs the left edge). Mirrored
   * for RTL. The grey surround counts as part of the pull zone.
   */
  private zoomedFoldAvailable(clientX: number): boolean {
    const stage = this.hostRect();
    const eff = this.effectivePageSize();
    if (stage === null || eff === null) return false;

    const panX = this.panOffsetX();
    const leftOnScreen = panX >= -2 && panX <= stage.width;
    const rightOnScreen = panX + eff.width >= 0 && panX + eff.width <= stage.width + 2;

    const rtl = this.direction() === 'rtl';
    const x = clientX - stage.left;
    const inNextHalf = rtl ? x < stage.width / 2 : x >= stage.width / 2;

    if (inNextHalf) return rtl ? leftOnScreen : rightOnScreen;
    return rtl ? rightOnScreen : leftOnScreen;
  }

  /** Reset panning; PageFlip centers the book inside its canvas at fit zoom. */
  private resetPan(): void {
    this.panOffsetX.set(0);
    this.panOffsetY.set(0);
  }

  private clearHoldTimer(): void {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  @HostListener('window:blur')
  public onWindowBlur(): void {
    this.clearHoldTimer();
    this.stopMomentum();
    this.gestureAxis = null;
    this.bookDragActive = false;
    this.sheetDismissing = false;
    this.abortPageSlide();
    this.magnifierState.endGesture();
  }

  @HostListener('document:visibilitychange')
  public onVisibilityChange(): void {
    if (document.hidden) {
      this.clearHoldTimer();
      this.stopMomentum();
      this.gestureAxis = null;
      this.bookDragActive = false;
      this.sheetDismissing = false;
      this.abortPageSlide();
      this.magnifierState.endGesture();
    }
  }
}

/** Scroll px/ms from the last moments of a drag. Pointer moving right scrolls left. */
function pagesReleaseVelocity(samples: readonly { t: number; x: number }[]): number {
  const last = samples[samples.length - 1];
  if (last === undefined) return 0;
  let origin = samples[0];
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    if (sample === undefined) continue;
    if (last.t - sample.t >= 50) {
      origin = sample;
      break;
    }
    origin = sample;
  }
  if (origin === undefined) return 0;
  const dt = last.t - origin.t;
  if (dt < 16) return 0;
  return -(last.x - origin.x) / dt;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildFilterString(filters: FilterSettings): string {
  const parts: string[] = [];
  if (filters.brightness.enabled) parts.push(`brightness(${filters.brightness.value}%)`);
  if (filters.contrast.enabled) parts.push(`contrast(${filters.contrast.value}%)`);
  if (filters.blueLight.enabled && filters.blueLight.value > 0) {
    const s = filters.blueLight.value / 80;
    parts.push(`sepia(${s.toFixed(2)}) hue-rotate(-10deg)`);
  }
  if (filters.grayscale.enabled) {
    parts.push('grayscale(100%)');
  }
  if (filters.sepia.enabled && filters.sepia.value > 0) {
    parts.push(`sepia(${filters.sepia.value}%)`);
  }
  // Grain is not a CSS filter: it renders as a noise overlay layer above the
  // page (see AppComponent.grainOpacity), so it must not darken the image.
  return parts.length > 0 ? parts.join(' ') : 'none';
}
