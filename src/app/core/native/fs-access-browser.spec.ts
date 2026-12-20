import { FileSystemAccessBrowser } from './fs-access-browser';

interface FakeDirectoryHandle {
  readonly kind: 'directory';
  readonly name: string;
  isSameEntry(other: unknown): Promise<boolean>;
}

function fakeDir(name: string): FakeDirectoryHandle {
  const handle: FakeDirectoryHandle = {
    kind: 'directory',
    name,
    isSameEntry: (other) => Promise.resolve(other === handle),
  };
  return handle;
}

function dropTransfer(
  items: readonly { kind?: string; handle?: () => Promise<unknown> }[],
): DataTransfer {
  return {
    items: items.map((item) => ({
      kind: item.kind ?? 'file',
      getAsFileSystemHandle: item.handle,
    })),
  } as unknown as DataTransfer;
}

describe('FileSystemAccessBrowser drops', () => {
  it('adopts dropped directories and ignores files', async () => {
    const fs = new FileSystemAccessBrowser();
    const folder = fakeDir('Akira');
    const picked = await fs.addDroppedDirectories(
      dropTransfer([
        { handle: () => Promise.resolve(folder) },
        { handle: () => Promise.resolve({ kind: 'file' }) },
      ]),
    );

    expect(picked.length).toBe(1);
    expect(picked[0].name).toBe('Akira');
    expect(picked[0].path.startsWith('/')).toBe(true);
  });

  it('reuses the series id when the same folder is dropped again', async () => {
    const fs = new FileSystemAccessBrowser();
    const folder = fakeDir('Berserk');
    const first = await fs.addDroppedDirectories(
      dropTransfer([{ handle: () => Promise.resolve(folder) }]),
    );
    const second = await fs.addDroppedDirectories(
      dropTransfer([{ handle: () => Promise.resolve(folder) }]),
    );

    expect(second).toEqual(first);
  });

  it('returns nothing for a drop that carries no directory handles', async () => {
    const fs = new FileSystemAccessBrowser();
    const picked = await fs.addDroppedDirectories(dropTransfer([{ kind: 'string' }]));
    expect(picked).toEqual([]);
  });
});
