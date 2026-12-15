// Uppdatera en delad setlista från en ny SongList-fil i stället för att lägga till en ny.
//
// Båda sidor kommer ihåg en kontrollsumma av varje låt och av setlistans ordning när setlistan
// senast skickades eller togs emot. Då syns vem som har ändrat vad sedan dess:
// - bara avsändaren: avsändarens version gäller
// - bara jag: min version behålls
// - båda: användaren väljer, för varje sådan låt (och för ordningen)
// Namnet frågas om när det skiljer sig. En fil som är äldre än den senast mottagna ger en varning.

import { hasAnnotations, type Annotations } from '../lib/annotations';
import { newId, songFiles, type Setlist, type SetlistItem, type Song } from '../lib/model';
import { isCue } from '../lib/setlist';
import { useStore } from '../store/useStore';
import {
  buildSharedSetlist,
  existingSongs,
  orderChecksum,
  shareKeys,
  songChecksum,
  withoutOwn,
  type SharedSetlist,
} from './setlistShare';

/** Vad som händer med en låt: ny, avsändarens version, min version, likadana, eller ändrad hos båda */
export type SongChange = 'new' | 'theirs' | 'mine' | 'same' | 'conflict';
export type Side = 'mine' | 'theirs';

export interface UpdatePlan {
  target: Setlist;
  songs: { key: string; title: string; localId?: string; change: SongChange }[];
  /** Setlistans ordning (med tonarter, mellanpunkter, datum och anteckning) */
  order: 'same' | 'theirs' | 'mine' | 'conflict';
  /** Namnen, när de skiljer sig */
  name?: { mine: string; theirs: string };
  /** Filen skickades före den senast mottagna */
  older: boolean;
  /** Låtar i setlistan här som inte finns i filen (försvinner ur setlistan om avsändarens ordning gäller) */
  removed: number;
}

export interface UpdateChoices {
  /** Låtar som ändrats hos båda: nyckel → vilken version som gäller */
  songs: Record<string, Side>;
  order: Side;
  name: Side;
}

/** Setlistan här som filen är en ny version av, om det finns någon. */
export function findSharedTarget(shared: SharedSetlist, setlists: Record<string, Setlist>): Setlist | undefined {
  const id = shared.setlist.shareId;
  if (!id) return undefined;
  return Object.values(setlists)
    .filter((s) => !s.deletedAt && (s.share?.id === id || s.id === id))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

const decide = (incoming: string, local: string, base: string | undefined) =>
  incoming === local ? 'same' : base === undefined ? 'conflict' : incoming === base ? 'mine' : local === base ? 'theirs' : 'conflict';

/** Låtarna i filen → låtarna här (via kopplingen, samma id eller likadant innehåll). */
function localSongs(shared: SharedSetlist, target: Setlist, library: Record<string, Song>): Map<string, string> {
  const known = existingSongs(shared, library);
  const ids = new Map<string, string>();
  for (const s of shared.songs) {
    const linked = target.share?.songs[s.id]?.songId;
    const id = linked && library[linked] && !library[linked].deletedAt ? linked : known.get(s.id);
    if (id) ids.set(s.id, id);
  }
  return ids;
}

export function planSharedUpdate(shared: SharedSetlist, target: Setlist, library: Record<string, Song>): UpdatePlan {
  const ids = localSongs(shared, target, library);
  const songs = shared.songs.map((s) => {
    const localId = ids.get(s.id);
    if (!localId) return { key: s.id, title: s.title, change: 'new' as const };
    const link = target.share?.songs[s.id];
    const base = link?.songId === localId ? link.base : undefined;
    return { key: s.id, title: s.title, localId, change: decide(songChecksum(s), songChecksum(library[localId]), base) as SongChange };
  });
  // Min ordning i filens nycklar: låtarna som hör ihop med filens får samma nyckel
  const keys = new Map([...ids].map(([key, id]) => [id, key]));
  const linked = shareKeys(target);
  const mine = buildSharedSetlist(target, library, false, (id) => keys.get(id) ?? linked(id), 0);
  const incomingKeys = new Set(shared.songs.map((s) => s.id));
  const sentAt = shared.setlist.sentAt;
  const receivedAt = target.share?.receivedAt;
  return {
    target,
    songs,
    order: decide(orderChecksum(shared), orderChecksum(mine), target.share?.base),
    name: shared.setlist.name !== target.name ? { mine: target.name, theirs: shared.setlist.name } : undefined,
    older: !!sentAt && !!receivedAt && sentAt < receivedAt,
    removed: mine.setlist.items.filter((it) => it.cue === undefined && !incomingKeys.has(it.songId)).length,
  };
}

/** Låtar och ordning där valet spelar roll, med förval avsändarens version. */
export function defaultChoices(plan: UpdatePlan): UpdateChoices {
  return {
    songs: Object.fromEntries(plan.songs.filter((s) => s.change === 'conflict').map((s) => [s.key, 'theirs' as Side])),
    order: 'theirs',
    name: 'theirs',
  };
}

/**
 * Avsändarens anteckningar på en låt i setlistan, ihop med mina egna i setlistan: samma
 * anteckning (samma id) blir avsändarens version, och de som låten redan har hoppas över.
 */
function mergeIncoming(own: Annotations | undefined, incoming: Annotations | undefined, song: Annotations | undefined): Annotations | undefined {
  const add = withoutOwn(incoming, song).ownAnnotations;
  if (!add) return own;
  const ids = new Set([...add.strokes, ...add.notes].map((x) => x.id));
  const merged = {
    strokes: [...(own?.strokes ?? []).filter((x) => !ids.has(x.id)), ...add.strokes],
    notes: [...(own?.notes ?? []).filter((x) => !ids.has(x.id)), ...add.notes],
  };
  return hasAnnotations(merged) ? merged : undefined;
}

/** Tar första punkten i listan som passar (och tar bort den ur listan). */
function take<T>(list: T[], match: (x: T) => boolean): T | undefined {
  const i = list.findIndex(match);
  return i < 0 ? undefined : list.splice(i, 1)[0];
}

export async function applySharedUpdate(shared: SharedSetlist, plan: UpdatePlan, choices: UpdateChoices): Promise<Setlist> {
  const st = useStore.getState();
  const target = plan.target;
  const byKey = new Map(shared.songs.map((s) => [s.id, s]));
  const ids = new Map<string, string>();
  const links = { ...target.share?.songs };
  for (const p of plan.songs) {
    const s = byKey.get(p.key)!;
    let id = p.localId;
    if (!id) {
      const saved = await st.saveSong({ content: s.content, tags: s.tags, files: songFiles(s) });
      if (s.transpose) await st.updateSongPrefs(saved.id, { transpose: s.transpose });
      id = saved.id;
    } else if (p.change === 'theirs' || (p.change === 'conflict' && choices.songs[p.key] !== 'mine')) {
      await st.saveSong({ id, content: s.content, files: songFiles(s) });
    }
    ids.set(p.key, id);
    // Det senast utbytta innehållet är filens, även när jag behåller min version
    links[p.key] = { songId: id, base: songChecksum(s) };
  }

  const songs = useStore.getState().songs;
  const theirsOrder = plan.order !== 'mine' && !(plan.order === 'conflict' && choices.order === 'mine');
  let items: SetlistItem[];
  if (theirsOrder) {
    // Avsändarens ordning; mina punkter återanvänds (med egna anteckningar och historik)
    const pool = [...target.items];
    items = shared.setlist.items
      .filter((it) => it.cue !== undefined || ids.has(it.songId))
      .map((it) => {
        if (it.cue !== undefined) {
          const prev = take(pool, (x) => isCue(x) && x.cue === it.cue);
          return { id: prev?.id ?? newId(), songId: '', cue: it.cue };
        }
        const songId = ids.get(it.songId)!;
        const prev = take(pool, (x) => !isCue(x) && x.songId === songId);
        const wanted = it.transpose ?? byKey.get(it.songId)?.transpose ?? 0;
        return {
          ...prev,
          id: prev?.id ?? newId(),
          songId,
          transpose: wanted === (songs[songId]?.transpose ?? 0) ? undefined : wanted,
          capo: it.capo,
          ownAnnotations: mergeIncoming(prev?.ownAnnotations, it.annotations, songs[songId]?.annotations),
        };
      });
  } else {
    // Min ordning; avsändarens anteckningar läggs ändå på låtarna
    const pool = shared.setlist.items.filter((it) => it.cue === undefined && it.annotations);
    items = target.items.map((x) => {
      if (isCue(x)) return x;
      const key = [...ids].find(([, id]) => id === x.songId)?.[0];
      const it = key ? take(pool, (y) => y.songId === key) : undefined;
      return it ? { ...x, ownAnnotations: mergeIncoming(x.ownAnnotations, it.annotations, songs[x.songId]?.annotations) } : x;
    });
  }

  const sentAt = shared.setlist.sentAt;
  const receivedAt = target.share?.receivedAt;
  return st.saveSetlist({
    ...target,
    name: plan.name && choices.name === 'mine' ? target.name : shared.setlist.name,
    date: theirsOrder ? shared.setlist.date : target.date,
    notes: theirsOrder ? shared.setlist.notes : target.notes,
    items,
    share: {
      id: shared.setlist.shareId!,
      songs: links,
      base: orderChecksum(shared),
      receivedAt: sentAt && receivedAt ? Math.max(sentAt, receivedAt) : (sentAt ?? receivedAt),
    },
  });
}

/**
 * Kommer ihåg vad som skickades, så att svaret från mottagaren kan jämföras med det. Anropas när
 * setlistan exporteras som SongList-fil.
 */
export async function rememberSent(setlistId: string): Promise<void> {
  const st = useStore.getState();
  const setlist = st.setlists[setlistId];
  if (!setlist || setlist.deletedAt) return;
  const keyOf = shareKeys(setlist);
  const shared = buildSharedSetlist(setlist, st.songs, false, keyOf, 0);
  const songs = { ...setlist.share?.songs };
  for (const it of setlist.items) {
    const song = st.songs[it.songId];
    if (isCue(it) || !song || song.deletedAt) continue;
    songs[keyOf(it.songId)] = { songId: it.songId, base: songChecksum(song) };
  }
  await st.saveSetlist({
    ...setlist,
    share: { id: setlist.share?.id ?? setlist.id, songs, base: orderChecksum(shared), receivedAt: setlist.share?.receivedAt },
  });
}
