import { inject } from '@angular/core';
import { Router, Routes } from '@angular/router';

import { SettingsService } from './core/services/settings.service';

/** App routes. Pages are top-level; navigation is driven by the side menu
 *  (see app.component.html). The Viewer is an overlay on top. */
export const APP_ROUTES: Routes = [
  {
    path: '',
    redirectTo: 'library',
    pathMatch: 'full',
  },
  {
    path: 'library',
    loadComponent: () =>
      import('./features/bookshelf/bookshelf.page').then((m) => m.BookshelfPage),
  },
  {
    path: 'history',
    loadComponent: () =>
      import('./features/history/history.page').then((m) => m.HistoryPage),
  },
  {
    path: 'screenshots',
    loadComponent: () =>
      import('./features/screenshots/screenshots.page').then((m) => m.ScreenshotsPage),
  },
  {
    path: 'provider',
    pathMatch: 'full',
    redirectTo: () => {
      const id = inject(SettingsService).browseProviderId();
      return inject(Router).createUrlTree(['/provider', id]);
    },
  },
  {
    path: 'provider/:providerId',
    loadComponent: () =>
      import('./features/provider/browse/browse.page').then((m) => m.ProviderBrowsePage),
  },
  {
    path: 'provider/:providerId/manga/:mangaId',
    loadComponent: () =>
      import('./features/provider/chapters/chapters.page').then((m) => m.ProviderChaptersPage),
  },
  {
    path: 'sync',
    loadComponent: () =>
      import('./features/sync/sync.page').then((m) => m.SyncPage),
  },
  {
    path: 'settings',
    loadComponent: () =>
      import('./features/settings/settings.page').then((m) => m.SettingsPage),
  },
  {
    path: 'logs',
    loadComponent: () => import('./features/logs/logs.page').then((m) => m.LogsPage),
  },
];
