import { TestBed } from '@angular/core/testing';

import { thumbSize, PageThumbnailService } from './page-thumbnail.service';

describe('thumbSize', () => {
  it('caps the long edge and keeps the aspect ratio', () => {
    expect(thumbSize(3200, 4800, 160)).toEqual({ width: 107, height: 160 });
    expect(thumbSize(4800, 3200, 160)).toEqual({ width: 160, height: 107 });
  });

  it('does not enlarge an image that is already small', () => {
    expect(thumbSize(80, 120, 160)).toEqual({ width: 80, height: 120 });
  });
});

describe('PageThumbnailService', () => {
  /** 1×1 PNG. */
  const pixel =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  let service: PageThumbnailService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(PageThumbnailService);
  });

  afterEach(() => {
    service.release();
  });

  it('stores a small object URL and does not decode the same source twice', async () => {
    service.request(pixel);
    service.request(pixel);
    const url = await waitFor(() => service.urlFor(pixel));
    expect(url.startsWith('blob:')).toBeTrue();

    const before = service.revision();
    service.request(pixel);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.revision()).toBe(before);
    expect(service.urlFor(pixel)).toBe(url);
  });

  it('records a failure instead of keeping the source URL', async () => {
    service.request('data:image/png;base64,not-an-image');
    await waitFor(() => (service.hasFailed('data:image/png;base64,not-an-image') ? true : null));
    expect(service.urlFor('data:image/png;base64,not-an-image')).toBeNull();
  });
});

function waitFor<T>(read: () => T | null): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      const value = read();
      if (value !== null) {
        resolve(value);
        return;
      }
      if (Date.now() - started > 2000) {
        reject(new Error('timed out waiting for a thumbnail'));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}
