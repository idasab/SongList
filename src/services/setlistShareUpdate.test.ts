import { describe, expect, it, vi } from 'vitest';
import type { Setlist, Song } from '../lib/model';

vi.mock('@capacitor/app', () => ({ App: { addListener: async () => ({ remove: async () => undefined }), getLaunchUrl: async () => undefined } }));
vi.mock('../store/db', () => {
  const noop = async () => undefined;
  const table = { all: async () => [], put: noop, putMany: noop, clear: noop };
  return {
    requestPersistentStorage: noop,
    db: { songs: table, setlists: table, categories: table, folders: table, saveSettings: noop, getSettings: noop, getDeviceId: async () => 't', isFirstRun: async () => false },
  };
});

const { useStore } = await import('../store/useStore');
const { buildSharedSetlist, importSharedSetlist, parseSharedSetlist } = await import('./setlistShare');
const { applySharedUpdate, defaultChoices, findSharedTarget, planSharedUpdate, rememberSent } = await import('./setlistShareUpdate');

type Lib = { songs: Record<string, Song>; setlists: Record<string, Setlist> };
/** Två användare med var sitt bibliotek: växlar vilket som är appens */
const users: Record<'anna' | 'bo', Lib> = { anna: { songs: {}, setlists: {} }, bo: { songs: {}, setlists: {} } };
let current: 'anna' | 'bo' = 'anna';
function as(user: 'anna' | 'bo') {
  users[current] = { songs: useStore.getState().songs, setlists: useStore.getState().setlists };
  current = user;
  useStore.setState(users[user]);
}
const st = () => useStore.getState();
const lyric = (title: string, line: string) => `{title: ${title}}\n[C]${line}`;

/** Skickar setlistan som SongList-fil, som i exporten */
async function send(setlistId: string, sentAt: number) {
  await rememberSent(setlistId);
  return parseSharedSetlist(JSON.stringify(buildSharedSetlist(st().setlists[setlistId], st().songs, false, undefined, sentAt)))!;
}

async function receive(file: ReturnType<typeof parseSharedSetlist> & object, choices?: Parameters<typeof applySharedUpdate>[2]) {
  const target = findSharedTarget(file, st().setlists)!;
  const plan = planSharedUpdate(file, target, st().songs);
  const sl = await applySharedUpdate(file, plan, choices ?? defaultChoices(plan));
  return { plan, sl };
}

const titles = (sl: Setlist) => sl.items.map((it) => (it.cue !== undefined ? `(${it.cue})` : st().songs[it.songId].title));
const live = () => Object.values(st().songs).filter((s) => !s.deletedAt);

describe('uppdatera en delad setlista', () => {
  it('skickas fram och tillbaka utan nya setlistor eller dubbletter', async () => {
    as('anna');
    useStore.setState({ songs: {}, setlists: {} });
    const x = await st().saveSong({ content: lyric('X', 'Första') });
    const y = await st().saveSong({ content: lyric('Y', 'Andra') });
    const annas = await st().saveSetlist({ name: 'Spelning', items: [{ id: '1', songId: x.id }, { id: '2', songId: '', cue: 'Tal' }, { id: '3', songId: y.id }] });
    const first = await send(annas.id, 100);

    as('bo');
    useStore.setState({ songs: {}, setlists: {} });
    expect(findSharedTarget(first, st().setlists)).toBeUndefined();
    const bos = await importSharedSetlist(first);
    expect(bos.share?.id).toBe(annas.id);
    // Bo lägger till en egen lapp i setlistan
    const note = { id: 'bo', anchor: { line: 1, dx: 1, dy: 0 }, w: 4, h: 2, rotation: 0, text: 'Bo', fontSize: 1, color: 'blue' as const };
    await st().saveSetlist({ ...st().setlists[bos.id], items: st().setlists[bos.id].items.map((it, i) => (i === 0 ? { ...it, ownAnnotations: { strokes: [], notes: [note] } } : it)) });

    // Anna ändrar X och skickar igen: Bos X uppdateras
    as('anna');
    await st().saveSong({ id: x.id, content: lyric('X', 'Första, ändrad') });
    const second = await send(annas.id, 200);
    as('bo');
    const r2 = await receive(second);
    expect(r2.plan.songs.map((s) => s.change)).toEqual(['theirs', 'same']);
    expect(r2.plan.order).toBe('same');
    expect(r2.sl.id).toBe(bos.id);
    expect(Object.values(st().setlists).filter((s) => !s.deletedAt)).toHaveLength(1);
    expect(live()).toHaveLength(2);
    expect(live().find((s) => s.title === 'X')!.content).toContain('ändrad');
    // Bos egen lapp finns kvar
    expect(r2.sl.items[0].ownAnnotations?.notes.map((n) => n.id)).toEqual(['bo']);

    // Bo ändrar Y, lägger till en låt Z och byter ordning, och skickar tillbaka
    const bosY = live().find((s) => s.title === 'Y')!;
    await st().saveSong({ id: bosY.id, content: lyric('Y', 'Andra, från Bo') });
    const z = await st().saveSong({ content: lyric('Z', 'Ny') });
    const cur = st().setlists[bos.id];
    await st().saveSetlist({ ...cur, items: [cur.items[2], cur.items[0], { id: 'z', songId: z.id }] });
    const reply = await send(bos.id, 300);
    expect(reply.setlist.shareId).toBe(annas.id);

    as('anna');
    const r3 = await receive(reply);
    expect(r3.sl.id).toBe(annas.id);
    expect(r3.plan.songs.map((s) => [s.title, s.change])).toEqual([
      ['Y', 'theirs'],
      ['X', 'same'],
      ['Z', 'new'],
    ]);
    expect(r3.plan.order).toBe('theirs');
    expect(r3.plan.removed).toBe(0);
    expect(titles(r3.sl)).toEqual(['Y', 'X', 'Z']);
    expect(st().songs[y.id].content).toContain('från Bo');
    expect(live()).toHaveLength(3);

    // Samma fil igen: inget att ändra; en äldre fil ger en varning
    const again = planSharedUpdate(reply, st().setlists[annas.id], st().songs);
    expect(again.songs.every((s) => s.change === 'same')).toBe(true);
    expect(again.order).toBe('same');
    expect(again.older).toBe(false);
    expect(planSharedUpdate(second, st().setlists[annas.id], st().songs).older).toBe(true);
  });

  it('frågar när båda har ändrat samma låt, ordningen eller namnet', async () => {
    as('anna');
    useStore.setState({ songs: {}, setlists: {} });
    const x = await st().saveSong({ content: lyric('X', 'Original') });
    const y = await st().saveSong({ content: lyric('Y', 'Original') });
    const annas = await st().saveSetlist({ name: 'Repetition', items: [{ id: '1', songId: x.id }, { id: '2', songId: y.id }] });
    const first = await send(annas.id, 100);
    as('bo');
    useStore.setState({ songs: {}, setlists: {} });
    const bos = await importSharedSetlist(first);

    // Båda ändrar X och ordningen; Bo byter namn; bara Bo ändrar Y
    const bosX = Object.values(st().songs).find((s) => s.title === 'X')!;
    const bosY = Object.values(st().songs).find((s) => s.title === 'Y')!;
    await st().saveSong({ id: bosX.id, content: lyric('X', 'Bos version') });
    await st().saveSong({ id: bosY.id, content: lyric('Y', 'Bos version') });
    await st().saveSetlist({ ...st().setlists[bos.id], name: 'Rep med Bo', items: [...st().setlists[bos.id].items].reverse() });
    as('anna');
    await st().saveSong({ id: x.id, content: lyric('X', 'Annas version') });
    await st().saveSetlist({ ...st().setlists[annas.id], items: [{ id: '1', songId: x.id }, { id: '2', songId: y.id, transpose: 2 }] });
    const second = await send(annas.id, 200);

    as('bo');
    const target = findSharedTarget(second, st().setlists)!;
    const plan = planSharedUpdate(second, target, st().songs);
    expect(plan.songs.map((s) => [s.title, s.change])).toEqual([
      ['X', 'conflict'],
      ['Y', 'mine'],
    ]);
    expect(plan.order).toBe('conflict');
    expect(plan.name).toEqual({ mine: 'Rep med Bo', theirs: 'Repetition' });

    // Bo behåller sin X, sin ordning och sitt namn
    const kept = await applySharedUpdate(second, plan, { songs: { [plan.songs[0].key]: 'mine' }, order: 'mine', name: 'mine' });
    expect(st().songs[bosX.id].content).toContain('Bos version');
    expect(st().songs[bosY.id].content).toContain('Bos version');
    expect(kept.name).toBe('Rep med Bo');
    expect(titles(kept)).toEqual(['Y', 'X']);

    // Anna skickar samma sak igen: nu har bara Bo ändrat, så inget frågas och Bos behålls
    as('anna');
    const third = await send(annas.id, 300);
    as('bo');
    const plan3 = planSharedUpdate(third, st().setlists[bos.id], st().songs);
    expect(plan3.songs.map((s) => s.change)).toEqual(['mine', 'mine']);
    expect(plan3.order).toBe('mine');

    // Med avsändarens val i stället: X, ordningen och namnet blir Annas
    const plan4 = planSharedUpdate(third, st().setlists[bos.id], st().songs);
    const taken = await applySharedUpdate(third, { ...plan4, songs: plan4.songs.map((s) => ({ ...s, change: 'conflict' as const })), order: 'conflict' }, {
      songs: Object.fromEntries(plan4.songs.map((s) => [s.key, 'theirs' as const])),
      order: 'theirs',
      name: 'theirs',
    });
    expect(st().songs[bosX.id].content).toContain('Annas version');
    expect(taken.name).toBe('Repetition');
    expect(titles(taken)).toEqual(['X', 'Y']);
    expect(taken.items[1].transpose).toBe(2);
  });

  it('låtar som tagits bort ur setlistan finns kvar i biblioteket', async () => {
    as('anna');
    useStore.setState({ songs: {}, setlists: {} });
    const x = await st().saveSong({ content: lyric('X', 'a') });
    const y = await st().saveSong({ content: lyric('Y', 'b') });
    const annas = await st().saveSetlist({ name: 'S', items: [{ id: '1', songId: x.id }, { id: '2', songId: y.id }] });
    const first = await send(annas.id, 100);
    as('bo');
    useStore.setState({ songs: {}, setlists: {} });
    const bos = await importSharedSetlist(first);
    as('anna');
    await st().saveSetlist({ ...st().setlists[annas.id], items: [{ id: '1', songId: x.id }] });
    const second = await send(annas.id, 200);
    as('bo');
    const { plan, sl } = await receive(second);
    expect(plan.removed).toBe(1);
    expect(sl.id).toBe(bos.id);
    expect(titles(sl)).toEqual(['X']);
    expect(live()).toHaveLength(2);
  });

  it('filer utan delnings-id (äldre versioner) läggs till som förut', async () => {
    as('anna');
    useStore.setState({ songs: {}, setlists: {} });
    const x = await st().saveSong({ content: lyric('X', 'a') });
    const annas = await st().saveSetlist({ name: 'S', items: [{ id: '1', songId: x.id }] });
    const file = buildSharedSetlist(annas, st().songs);
    delete file.setlist.shareId;
    const old = parseSharedSetlist(JSON.stringify(file))!;
    expect(findSharedTarget(old, st().setlists)).toBeUndefined();
    const added = await importSharedSetlist(old);
    expect(added.share).toBeUndefined();
  });
});
