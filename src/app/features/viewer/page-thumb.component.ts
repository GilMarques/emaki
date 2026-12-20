import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { IonIcon } from '@ionic/angular/standalone';

import type { Page } from '../../core/models/book.model';
import { FilePageService } from '../../core/services/file-page.service';
import { ScanEnhancementService } from '../../core/services/scan-enhancement.service';
import { PageThumbnailService } from './page-thumbnail.service';

/**
 * One cell in the pages menu. The full page is never assigned to an `<img>`:
 * a thumbnail is requested only once this cell is near the scrollport, and
 * the image shown is the small JPEG from `PageThumbnailService`.
 */
@Component({
  selector: 'ov-page-thumb',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonIcon],
  template: `
    @if (src(); as src) {
      <img [src]="src" alt="" decoding="async" draggable="false" />
    } @else if (failed()) {
      <ion-icon name="image-outline" aria-hidden="true"></ion-icon>
    }
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
    }

    img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    ion-icon {
      color: rgba(255, 255, 255, 0.55);
      font-size: 22px;
    }
  `,
})
export class PageThumbComponent implements AfterViewInit, OnDestroy {
  public readonly page = input.required<Page>();

  private readonly host = inject(ElementRef<HTMLElement>);
  private readonly thumbs = inject(PageThumbnailService);
  private readonly scan = inject(ScanEnhancementService);
  private readonly files = inject(FilePageService);

  /** True while the cell is inside the strip, plus a small lookahead. */
  private readonly visible = signal(false);
  private observer: IntersectionObserver | null = null;

  /** Loadable page URL, or null while a filesystem path is still being read. */
  private readonly displayUrl = computed(() => {
    this.files.revision();
    this.scan.revision();
    const url = this.scan.displayUrlFor(this.page());
    return this.files.needsResolve(url) ? null : url;
  });

  public readonly src = computed(() => {
    this.thumbs.revision();
    if (!this.visible()) return null;
    const url = this.displayUrl();
    return url === null ? null : this.thumbs.urlFor(url);
  });

  public readonly failed = computed(() => {
    this.thumbs.revision();
    if (!this.visible()) return false;
    const url = this.displayUrl();
    return url !== null && this.thumbs.hasFailed(url);
  });

  constructor() {
    effect(() => {
      if (!this.visible()) return;
      const url = this.displayUrl();
      if (url === null) return;
      this.thumbs.request(url);
    });
  }

  public ngAfterViewInit(): void {
    const root = this.host.nativeElement.closest('.pages-scroll');
    this.observer = new IntersectionObserver(
      (entries) => {
        this.visible.set(entries.some((entry) => entry.isIntersecting));
      },
      { root, rootMargin: '160px' },
    );
    this.observer.observe(this.host.nativeElement);
  }

  public ngOnDestroy(): void {
    this.observer?.disconnect();
  }
}
