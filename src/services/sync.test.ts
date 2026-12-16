import { describe, expect, it, vi } from 'vitest';

const writes: string[] = [];
/** Synkfilen från en annan enhet, om det finns någon */
let remote = '';
let release: (() => void) | null = null;

vi.mock('@capacitor/app', () => ({ App: { addListener: async () => ({ remove: async () => undefined }) } }));
vi.mock('../native/songlistNative', () => ({
  hasNativePlugin: () => true,
  SongListNative: {
    iCloudStatus: async () => ({ available: true, signedIn: true }),
    listFiles: async () => ({ files: remote ? [{ name: 'annan.json' }] : [] }),
    readFile: async () => ({ data: remote || '{}' }),
    deleteFile: async () => undefined,
    writeFile: async ({ data }: { data: string }) => {
      writes.push(data);
      // Den första skrivningen hålls kvar, som en långsam synk
      if (writes.length === 1) await new Promise<void>((r) => (release = r));
    },
  },
}));
vi.mock('../store/db', () => {
  const noop = async () => undefined;
  const table = { all: async () => [], put: noop, putMany: noop, clear: noop };
  return {
    requestPersistentStorage: noop,
    db: { songs: table, setlists: table, categories: table, folders: table, saveSettings: noop, getSettings: noop, getDeviceId: async () => 't', isFirstRun: async () => false },
  };
});

const { useStore } = await import('../store/useStore');
const { syncNow } = await import('./sync');

describe('synk', () => {
  it('kör en gång till om en synk begärs medan en annan pågår', async () => {
    useStore.setState({ deviceId: 't', songs: {}, setlists: {}, categories: {}, folders: {} });
    const first = syncNow();
    await vi.waitFor(() => expect(release).not.toBeNull());
    // En ändring medan den första synken skriver
    await useStore.getState().saveSong({ content: '{title: Ny under synken}' });
    const second = syncNow();
    release!();
    await Promise.all([first, second]);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain('Ny under synken');
    expect(writes[0]).not.toContain('Ny under synken');
  });
});

describe('exempellåten', () => {
  it('tas bort efter synk om det redan finns en orörd kopia från en annan enhet', async () => {
    const { SAMPLE_SONG } = await import('../store/sample');
    const base = { artist: '', tags: ['exempel'], transpose: 0, createdAt: 1 };
    useStore.setState({
      songs: {
        'songlist-exempel': { ...base, id: 'songlist-exempel', title: 'Välkommen', content: SAMPLE_SONG, updatedAt: 1 },
        gammal: { ...base, id: 'gammal', title: 'Välkommen', content: SAMPLE_SONG, updatedAt: 500 },
      },
    });
    writes.push('tidigare'); // den låtsade iCloud håller bara kvar allra första skrivningen
    await syncNow();
    expect(useStore.getState().songs['songlist-exempel'].deletedAt).toBeDefined();
    expect(useStore.getState().songs.gammal.deletedAt).toBeUndefined();
  });
});

describe('textstorleken', () => {
  it('är egen för varje enhet, medan resten av låten synkas', async () => {
    const base = { artist: '', tags: [], transpose: 0, createdAt: 1 };
    useStore.setState({
      songs: {
        a: { ...base, id: 'a', title: 'A', content: '{title: A}', fontSize: 30, updatedAt: 10 },
        b: { ...base, id: 'b', title: 'B', content: '{title: B}', updatedAt: 10 },
      },
    });
    remote = JSON.stringify({
      format: 'songlist-sync', version: 1, createdAt: 1, deviceId: 'annan', setlists: [], categories: [], folders: [],
      songs: ['a', 'b', 'ny'].map((id) => ({ ...base, id, title: `${id} ändrad`, content: `{title: ${id} ändrad}`, fontSize: 16, updatedAt: 20 })),
    });
    writes.push('tidigare');
    await syncNow();
    remote = '';
    const { songs } = useStore.getState();
    expect(songs.a).toMatchObject({ title: 'a ändrad', fontSize: 30 });
    expect(songs.b.title).toBe('b ändrad');
    expect(songs.b.fontSize).toBeUndefined();
    expect(songs.ny.fontSize).toBeUndefined();
  });

  it('räknas inte som en ändring av låten', async () => {
    const before = useStore.getState();
    await before.updateSongPrefs('a', { fontSize: 24 });
    const after = useStore.getState();
    expect(after.songs.a).toMatchObject({ fontSize: 24, updatedAt: before.songs.a.updatedAt });
    expect(after.revision).toBe(before.revision);
    await after.updateSongPrefs('a', { transpose: 2 });
    expect(useStore.getState().songs.a.updatedAt).toBeGreaterThan(before.songs.a.updatedAt);
    expect(useStore.getState().revision).toBe(before.revision + 1);
  });
});
