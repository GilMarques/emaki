import {
  dropItem,
  isTakenInApp,
  mergeItems,
  parseManifest,
  type ForegroundSpan,
  type ScreenshotItem,
} from './screenshot-index';

function item(id: string, takenAt: number, overrides: Partial<ScreenshotItem> = {}): ScreenshotItem {
  return {
    id,
    mediaId: Number(id),
    name: `Screenshot_${id}.png`,
    path: `/data/files/emaki/screenshots/screenshot-${id}.png`,
    thumbPath: `/data/files/emaki/screenshots/thumbs/screenshot-${id}.jpg`,
    takenAt,
    size: 1024,
    ...overrides,
  };
}

describe('parseManifest', () => {
  it('starts with an empty list baselined at now when nothing was stored', () => {
    expect(parseManifest(null, 1_700_000_000_000)).toEqual({
      items: [],
      lastSweepAt: 1_700_000_000_000,
    });
  });

  it('does not import screenshots from before the first run on bad JSON', () => {
    expect(parseManifest('{not json', 42).lastSweepAt).toBe(42);
  });

  it('drops rows without a path and keeps the newest first', () => {
    const raw = JSON.stringify({
      lastSweepAt: 10,
      items: [
        item('1', 1_000),
        { id: '2', takenAt: 2_000 },
        item('3', 3_000),
      ],
    });

    const manifest = parseManifest(raw, 0);

    expect(manifest.items.map((i) => i.id)).toEqual(['3', '1']);
    expect(manifest.lastSweepAt).toBe(10);
  });
});

describe('mergeItems', () => {
  it('keeps one entry per shot when the observer and the sweep both report it', () => {
    const merged = mergeItems([item('1', 1_000)], [item('1', 1_000)]);

    expect(merged).toHaveSize(1);
  });

  it('lets the newer copy win and orders by capture time', () => {
    const merged = mergeItems(
      [item('1', 1_000, { path: '/old.png' }), item('2', 5_000)],
      [item('1', 1_000, { path: '/new.png' }), item('3', 9_000)],
    );

    expect(merged.map((i) => i.id)).toEqual(['3', '2', '1']);
    expect(merged.find((i) => i.id === '1')?.path).toBe('/new.png');
  });
});

describe('isTakenInApp', () => {
  const spans: readonly ForegroundSpan[] = [
    { start: 10_000, end: 20_000 },
    { start: 50_000, end: 60_000 },
  ];

  it('keeps a screenshot captured while Emaki was in the foreground', () => {
    expect(isTakenInApp(15_000, spans)).toBeTrue();
  });

  it('drops a screenshot captured in another app between foreground spans', () => {
    expect(isTakenInApp(35_000, spans)).toBeFalse();
  });

  it('drops a screenshot captured after Emaki left the foreground', () => {
    expect(isTakenInApp(20_001, spans)).toBeFalse();
  });

  it('allows DATE_ADDED second rounding just before a span starts', () => {
    expect(isTakenInApp(9_500, spans)).toBeTrue();
    expect(isTakenInApp(8_999, spans)).toBeFalse();
  });
});

describe('dropItem', () => {
  it('removes only the requested shot', () => {
    const kept = dropItem([item('1', 1_000), item('2', 2_000)], '1');

    expect(kept.map((i) => i.id)).toEqual(['2']);
  });
});
