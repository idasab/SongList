import { lyricsText, parseChordPro } from './chordpro';
import { formatKey, isMinorSuffix, parseChord, parseKey, type KeyInfo, type Notation } from './chords';
import type { Song } from './model';

/** Gemener och utan diakritiska tecken, så att "sang" hittar "Sång". */
export function normalizeForSearch(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

const lyricsCache = new Map<string, { at: number; text: string }>();

function songLyrics(song: Song): string {
  const c = lyricsCache.get(song.id);
  if (c && c.at === song.updatedAt) return c.text;
  const text = normalizeForSearch(lyricsText(song.content)).replace(/\s+/g, ' ');
  lyricsCache.set(song.id, { at: song.updatedAt, text });
  return text;
}

// --- Tonart ---

export interface SongKey {
  /** Tonklass 0–11 och moll/dur, med låtens transponering inräknad */
  key: KeyInfo;
  /** Sant om tonarten gissats från första ackordet (ingen {key:} i låten) */
  guessed: boolean;
}

const keyCache = new Map<string, { at: number; key: SongKey | null }>();

/**
 * Låtens tonart som den visas: angiven tonart, annars första ackordet, plus transponering
 * (låtens egen, eller t.ex. den som gäller i en setlista).
 */
export function songKey(song: Song, transpose = song.transpose): SongKey | null {
  const base = baseKey(song);
  return base ? { key: { pc: (((base.key.pc + transpose) % 12) + 12) % 12, minor: base.key.minor }, guessed: base.guessed } : null;
}

/** Tonarten i låttexten, utan transponering. */
function baseKey(song: Song): SongKey | null {
  const c = keyCache.get(song.id);
  if (c && c.at === song.updatedAt) return c.key;
  const parsed = parseChordPro(song.content);
  let base = parseKey(parsed.meta.key, { hNotation: parsed.hNotation });
  let guessed = false;
  if (!base) {
    const first = parsed.chords.map((ch) => parseChord(ch, { hNotation: parsed.hNotation })).find(Boolean);
    if (first) {
      base = { pc: first.root, minor: isMinorSuffix(first.suffix) };
      guessed = true;
    }
  }
  const key = base ? { key: base, guessed } : null;
  keyCache.set(song.id, { at: song.updatedAt, key });
  return key;
}

/** Id för en tonart som är oberoende av stavning, t.ex. "9m" för Am och "1" för C#/Db. */
export function keyId(k: KeyInfo): string {
  return `${k.pc}${k.minor ? 'm' : ''}`;
}

export function keyIdLabel(id: string, notation: Notation): string {
  const minor = id.endsWith('m');
  return formatKey({ pc: parseInt(id, 10), minor }, 0, notation);
}

/** Tonarterna som förekommer bland låtarna, i tonskalans ordning med dur före moll. */
export function keysInLibrary(songs: Song[]): string[] {
  const ids = new Set<string>();
  for (const s of songs) {
    const k = songKey(s);
    if (k) ids.add(keyId(k.key));
  }
  return [...ids].sort((a, b) => {
    const pa = parseInt(a, 10);
    const pb = parseInt(b, 10);
    return pa - pb || Number(a.endsWith('m')) - Number(b.endsWith('m'));
  });
}

/** Filtret för låtar utan kategori */
export const NO_CATEGORY = '-';

export interface SongFilter {
  query: string;
  fullText: boolean;
  tags: string[];
  /** En kategori, eller NO_CATEGORY för låtar utan */
  categoryId?: string;
  /** Kategorierna som finns kvar: en låt med en raderad kategori räknas som utan */
  liveCategories?: Set<string>;
  /** Tonarter (någon av dem), se keyId(); tom eller saknas = alla */
  keyIds?: string[];
}

export function filterSongs(songs: Song[], f: SongFilter): Song[] {
  const terms = normalizeForSearch(f.query).split(/\s+/).filter(Boolean);
  return songs.filter((s) => {
    if (f.categoryId === NO_CATEGORY) {
      if (s.categoryId && (!f.liveCategories || f.liveCategories.has(s.categoryId))) return false;
    } else if (f.categoryId && s.categoryId !== f.categoryId) return false;
    if (f.tags.length && !f.tags.every((t) => s.tags.includes(t))) return false;
    if (f.keyIds?.length) {
      const k = songKey(s);
      if (!k || !f.keyIds.includes(keyId(k.key))) return false;
    }
    if (!terms.length) return true;
    const head = normalizeForSearch(`${s.title} ${s.subtitle ?? ''} ${s.artist}`);
    const body = f.fullText ? songLyrics(s) : '';
    return terms.every((t) => head.includes(t) || (f.fullText && body.includes(t)));
  });
}

export function sortSongs(songs: Song[], by: 'title' | 'artist' | 'updated'): Song[] {
  const coll = new Intl.Collator('sv', { sensitivity: 'base', numeric: true });
  const list = [...songs];
  if (by === 'updated') list.sort((a, b) => b.updatedAt - a.updatedAt);
  else if (by === 'artist')
    list.sort((a, b) => coll.compare(a.artist || '￿', b.artist || '￿') || coll.compare(a.title, b.title));
  else list.sort((a, b) => coll.compare(a.title, b.title));
  return list;
}

/** Gruppen för låtar utan artist vid sortering på artist */
export const NO_ARTIST_GROUP = 'Utan artist';

/**
 * Bokstaven en titel eller artist grupperas under, i samma ordning som den svenska sorteringen:
 * É räknas som E, Ü som Y, Æ som Ä och Ø som Ö. Siffror och tecken hamnar under #.
 */
export function groupLetter(text: string): string {
  // Första tecknet först, sedan versal (ß blir annars "SS")
  const ch = text.trim().normalize('NFC').charAt(0).toLocaleUpperCase('sv').charAt(0);
  if (/[A-ZÅÄÖ]/.test(ch)) return ch;
  const special: Record<string, string> = { Ü: 'Y', Æ: 'Ä', Ø: 'Ö' };
  if (special[ch]) return special[ch];
  const base = ch.normalize('NFD').charAt(0);
  return /[A-Z]/.test(base) ? base : '#';
}
