import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonSpinner,
  IonText,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';

import type { Chapter } from '../../../core/connectors/connector.model';
import { ProviderBrowseService } from '../../../core/connectors/provider-browse.service';
import { DownloadService } from '../../../core/services/download.service';

const CHAPTER_SORTS = ['newest', 'oldest'] as const;
type ChapterSort = (typeof CHAPTER_SORTS)[number];

const CHAPTER_SORT_LABEL: Record<ChapterSort, string> = {
  newest: 'Newest first',
  oldest: 'Oldest first',
};

const CHAPTER_SORT_ICON: Record<ChapterSort, string> = {
  newest: 'assets/icons/sort-newest.svg',
  oldest: 'assets/icons/sort-oldest.svg',
};

/**
 * Chapter list for a selected manga. Tapping a chapter adds it to the
 * download queue; a header button queues every chapter at once. Rendered
 * newest-first (providers usually return oldest-first, so we reverse).
 */
@Component({
  selector: 'ov-provider-chapters',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonSpinner,
    IonText,
    IonTitle,
    IonToolbar,
  ],
  templateUrl: './chapters.page.html',
  styleUrls: ['./chapters.page.scss'],
})
export class ProviderChaptersPage {
  private readonly route = inject(ActivatedRoute);
  private readonly browse = inject(ProviderBrowseService);
  private readonly downloads = inject(DownloadService);

  /** True while the "download all" header action is running. */
  public readonly downloadingAll = signal(false);

  public readonly provider = computed(() => this.browse.provider());
  public readonly manga = computed(() => {
    const providerId = this.route.snapshot.paramMap.get('providerId');
    const mangaId = this.route.snapshot.paramMap.get('mangaId');
    return providerId && mangaId ? this.browse.mangaFor(providerId, mangaId) : undefined;
  });

  public readonly loading = signal(true);
  public readonly error = signal<string | null>(null);
  public readonly chapters = signal<readonly Chapter[]>([]);
  /** Newest is the provider list reversed. Oldest keeps the provider's order. */
  public readonly sort = signal<ChapterSort>('newest');
  /** `null` shows every language. */
  public readonly language = signal<string | null>(null);

  /** Languages actually present on this manga, when a chapter names one. */
  public readonly languages = computed(() => {
    const found = new Set<string>();
    for (const chapter of this.chapters()) {
      const language = chapter.language?.trim();
      if (language) found.add(language);
    }
    return [...found].sort();
  });

  /** Current mode, shown on the header button. */
  public readonly sortIcon = computed(() => CHAPTER_SORT_ICON[this.sort()]);

  public readonly sortLabel = computed(() => {
    const language = this.language();
    const order = CHAPTER_SORT_LABEL[this.sort()];
    return language === null ? order : `${order} · ${language.toUpperCase()}`;
  });

  public readonly filtersActive = computed(() => this.sort() !== 'newest' || this.language() !== null);

  /** Chapters matching the language filter, still in provider order. */
  private readonly filteredChapters = computed(() => {
    const language = this.language();
    const chapters = this.chapters();
    if (language === null) return chapters;
    return chapters.filter((chapter) => chapter.language === language);
  });

  /** Filtered chapters in the selected order. */
  public readonly sortedChapters = computed(() => {
    const list = [...this.filteredChapters()];
    if (this.sort() === 'newest') list.reverse();
    return list;
  });

  /** True when every visible chapter is already downloaded (or queued). */
  public readonly allDownloaded = computed(() => {
    const providerId = this.provider()?.id;
    const chapters = this.filteredChapters();
    if (!providerId || chapters.length === 0) return false;
    return chapters.every((c) => this.downloads.isDownloaded(providerId, c.id));
  });

  constructor() {
    void this.load();
  }

  public isDownloaded(chapter: Chapter): boolean {
    const providerId = this.provider()?.id;
    return providerId !== undefined && this.downloads.isDownloaded(providerId, chapter.id);
  }

  /** True while the chapter is queued or being downloaded. */
  public isActive(chapter: Chapter): boolean {
    const providerId = this.provider()?.id;
    return providerId !== undefined && this.downloads.active().has(`${providerId}:${chapter.id}`);
  }

  /** Queue a single chapter for download. */
  public enqueueChapter(chapter: Chapter): void {
    const provider = this.provider();
    const manga = this.manga();
    if (!provider || !manga) return;
    this.downloads.enqueue(provider, chapter, manga.title, `${manga.title} — ${chapter.title}`);
  }

  /**
   * Step through the modes that used to live in the dialog: newest, then
   * oldest. When more than one language is present, each language (after
   * "all") gets the same pair before wrapping back.
   */
  public cycleSort(): void {
    const languages = this.languages();
    const slots: (string | null)[] = languages.length > 1 ? [null, ...languages] : [null];
    const sortIndex = CHAPTER_SORTS.indexOf(this.sort());
    const slotIndex = Math.max(0, slots.indexOf(this.language()));
    const step = slotIndex * CHAPTER_SORTS.length + sortIndex + 1;
    const wrapped = step % (slots.length * CHAPTER_SORTS.length);
    this.language.set(slots[Math.floor(wrapped / CHAPTER_SORTS.length)] ?? null);
    this.sort.set(CHAPTER_SORTS[wrapped % CHAPTER_SORTS.length] ?? 'newest');
  }

  /** Queue every visible chapter for download. */
  public async downloadAll(): Promise<void> {
    const provider = this.provider();
    const manga = this.manga();
    if (!provider || !manga) return;
    this.downloadingAll.set(true);
    try {
      this.downloads.enqueueMany(
        provider,
        this.filteredChapters(),
        manga.title,
        (c) => `${manga.title} — ${c.title}`,
      );
    } finally {
      this.downloadingAll.set(false);
    }
  }

  private async load(): Promise<void> {
    const provider = this.provider();
    const manga = this.manga();
    if (!provider || !manga) {
      this.error.set('This manga is no longer available.');
      this.loading.set(false);
      return;
    }
    try {
      const chapters = await provider.getChapters(manga);
      this.chapters.set(chapters);
      // Re-queue any chapters that were still downloading when the app last closed.
      await this.downloads.restorePending(provider, chapters, manga.title, (c) => `${manga.title} — ${c.title}`);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Failed to load chapters');
    } finally {
      this.loading.set(false);
    }
  }
}