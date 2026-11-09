import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';

import type { ScreenshotItem } from '../../core/services/screenshot-index';
import { BookstoreService } from '../../core/services/bookstore.service';
import { ScreenshotShelfService } from '../../core/services/screenshot-shelf.service';
import { CoverComponent } from '../../shared/cover.component';
import { MenuButtonComponent } from '../../shared/menu-button.component';

/**
 * The Screenshots shelf: every shot Emaki kept, newest first.
 *
 * Tapping a tile opens the whole shelf in the reader at that shot, so swiping
 * moves between screenshots. Deleting removes only Emaki's copy — the file in
 * the phone's gallery is left alone.
 */
@Component({
  selector: 'ov-screenshots',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonSpinner,
    IonTitle,
    IonToolbar,
    CoverComponent,
    MenuButtonComponent,
  ],
  templateUrl: './screenshots.page.html',
  styleUrls: ['./screenshots.page.scss'],
})
export class ScreenshotsPage {
  private readonly screenshots = inject(ScreenshotShelfService);
  private readonly bookstore = inject(BookstoreService);

  /** False on web/desktop, where there is no gallery to read. */
  public readonly available = this.screenshots.available;
  public readonly items = this.screenshots.items;
  public readonly permission = this.screenshots.permission;
  public readonly refreshing = this.screenshots.refreshing;

  constructor() {
    // A sweep on entry is what turns a shot taken while the app was closed
    // into a tile; the resume hook only runs when the app was already alive.
    void this.screenshots.refresh();
  }

  /** Grid image: the small thumbnail, never the full-resolution shot. */
  public thumb(item: ScreenshotItem): string {
    return this.screenshots.thumbUrlFor(item);
  }

  /** Open the shelf in the reader at this shot. */
  public open(item: ScreenshotItem): void {
    const index = this.items().findIndex((entry) => entry.id === item.id);
    if (index < 0) return;
    // History skips this synthetic book: it is not on the shelf, so a row
    // could only ever read "Not in library".
    this.bookstore.openBook(this.screenshots.book(), index);
  }

  public async remove(item: ScreenshotItem): Promise<void> {
    await this.screenshots.remove(item);
  }

  public async refresh(): Promise<void> {
    await this.screenshots.refresh();
  }

  public async allow(): Promise<void> {
    await this.screenshots.requestPermission();
  }

  public async openSettings(): Promise<void> {
    await this.screenshots.openSettings();
  }
}
