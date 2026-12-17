// Datamodell för låtar, setlistor och kategorier.

import type { Annotations } from './annotations';
import type { Instrument } from './chordShapes';
import type { Notation } from './chords';

/** Gemensamt för allt som synkas mellan enheter. */
export interface SyncRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** Satt om posten är raderad (behålls som "gravsten" så att raderingen synkas) */
  deletedAt?: number;
}

export interface Song extends SyncRecord {
  title: string;
  /** Alternativ titel ({subtitle}) */
  subtitle?: string;
  artist: string;
  key?: string;
  capo?: number;
  tempo?: string;
  /** ChordPro-källtext – den sanna källan för text, ackord och metadata */
  content: string;
  tags: string[];
  categoryId?: string;
  /** Visningstransponering i halvtoner */
  transpose: number;
  /** Hastighet för automatisk scroll (1–10) */
  scrollSpeed?: number;
  /**
   * Egen textstorlek för låten (gäller överallt, även i setlistor); annars inställningens.
   * Gäller bara på enheten: följer inte med i synken eller när en setlista delas.
   */
  fontSize?: number;
  /** Post-it-lappar och handritade anteckningar */
  annotations?: Annotations;
  /** Låten visas som en bifogad fil (t.ex. noter) i stället för text och ackord */
  attachment?: SongAttachment;
  /** Fler filer efter den första (t.ex. sida 2 av noterna), visas i tur och ordning */
  extraAttachments?: SongAttachment[];
  /** Filerna visas skarpare (vitt papper, svarta noter), t.ex. för ett grått foto */
  enhance?: boolean;
  /** Den skarpare sidan visas ljus även i mörkt läge och scenläget (annars mörk med ljusa noter) */
  noInvert?: boolean;
  /** Undertiteln som man svarat att den inte är artisten (appen frågar inte igen för den) */
  subtitleNotArtist?: string;
}

/** Alla låtens filer i ordning. */
export function songFiles(s: Pick<Song, 'attachment' | 'extraAttachments'>): SongAttachment[] {
  return s.attachment ? [s.attachment, ...(s.extraAttachments ?? [])] : [];
}

/** Fälten för en låt med de här filerna. */
export function filesFields(files: SongAttachment[]): Pick<Song, 'attachment' | 'extraAttachments'> {
  return { attachment: files[0], extraAttachments: files.length > 1 ? files.slice(1) : undefined };
}

/** En PDF eller bild som sparas med låten. */
export interface SongAttachment {
  name: string;
  mime: string;
  /** Filens innehåll som data-URL (base64). Tom i iCloud-säkerhetskopior, se file. */
  dataUrl: string;
  kind: 'pdf' | 'image';
  /**
   * Bara i säkerhetskopior i iCloud: filen ligger i Säkerhetskopior/Filer med detta namn
   * (efter innehållet), så att samma notblad bara sparas en gång.
   */
  file?: string;
}

export interface SetlistItem {
  /** Unikt inom setlistan, så att samma låt kan förekomma flera gånger */
  id: string;
  /** Tom för mellanpunkter */
  songId: string;
  /** Mellanpunkt i stället för en låt, t.ex. "Tal": texten som visas på skärmen */
  cue?: string;
  /** Transponering som bara gäller i den här setlistan (annars låtens egen) */
  transpose?: number;
  /** Kapo som bara gäller i den här setlistan, 0 = utan kapo (annars låtens {capo}) */
  capo?: number;
  /** Anteckningar som bara gäller i den här setlistan (visas ovanpå låtens egna) */
  ownAnnotations?: Annotations;
  /** Låtens anteckningar som de var när låten senast visades i setlistan (historik) */
  annotations?: Annotations;
  /** När kopian av anteckningarna sparades (ms) */
  playedAt?: number;
}

/**
 * En setlista som delats som SongList-fil: kopplingen som gör att en ny fil från samma
 * setlista uppdaterar den i stället för att bli en ny. Finns hos både avsändare och mottagare.
 */
export interface SetlistShare {
  /** Samma hos alla som delar setlistan */
  id: string;
  /**
   * Låtarna: nyckeln som låten har i filen → låtens id här, och en kontrollsumma av låtens
   * innehåll när den senast skickades eller togs emot (för att se vem som har ändrat den).
   */
  songs: Record<string, { songId: string; base: string }>;
  /** Kontrollsumma av setlistans ordning när den senast skickades eller togs emot */
  base?: string;
  /** När den senast mottagna filen skickades (ms) */
  receivedAt?: number;
}

export interface Setlist extends SyncRecord {
  name: string;
  /** Delad som SongList-fil */
  share?: SetlistShare;
  /** Mapp som setlistan ligger i */
  folderId?: string;
  date?: string;
  notes?: string;
  items: SetlistItem[];
}

export interface Category extends SyncRecord {
  name: string;
}

/** Mapp för att organisera setlistor */
export interface SetlistFolder extends SyncRecord {
  name: string;
}

export type Theme = 'system' | 'light' | 'dark';

/** Appens accentfärg; nyanserna för varje läge finns i styles.css (data-accent) */
export type AccentColor = 'green' | 'blue' | 'purple' | 'pink' | 'orange' | 'yellow' | 'gray';

/** Färgerna att välja bland, med färgen som visas i väljaren */
export const ACCENT_COLORS: { value: AccentColor; label: string; swatch: string }[] = [
  { value: 'green', label: 'Grön', swatch: '#458268' },
  { value: 'blue', label: 'Blå', swatch: '#2f6fb3' },
  { value: 'purple', label: 'Lila', swatch: '#7056a8' },
  { value: 'pink', label: 'Rosa', swatch: '#b0456e' },
  { value: 'orange', label: 'Orange', swatch: '#b5551f' },
  { value: 'yellow', label: 'Gul', swatch: '#f2c230' },
  { value: 'gray', label: 'Grå', swatch: '#464b53' },
];

/** Textstorlek i appen (inte låtarnas text, som har en egen storlek) */
export type TextSize = 'small' | 'normal' | 'large' | 'larger';

export const TEXT_SIZES: { value: TextSize; label: string; scale: number }[] = [
  { value: 'small', label: 'Mindre', scale: 0.9 },
  { value: 'normal', label: 'Normal', scale: 1 },
  { value: 'large', label: 'Större', scale: 1.12 },
  { value: 'larger', label: 'Störst', scale: 1.25 },
];

export interface Settings {
  instrument: Instrument;
  notation: Notation;
  theme: Theme;
  /** Accentfärg (förval: grön) */
  accent?: AccentColor;
  /** Textstorlek i appen (förval: normal) */
  textSize?: TextSize;
  /** Textstorlek i låtarna */
  fontSize: number;
  showDiagrams: boolean;
  showAnnotations: boolean;
  autoSync: boolean;
  autoBackup: boolean;
  lastSyncAt?: number;
  lastBackupAt?: number;
  librarySort: 'title' | 'artist' | 'updated';
  /** Förenklade ackord i låtvyn (Cmaj7 → C, G/B → G); låtarna ändras inte */
  simplifyChords?: boolean;
  /** Två spalter på en bred skärm i liggande läge, när låten då får plats (förval: på) */
  twoColumns?: boolean;
  /** PDF:er och bilder bläddras sida för sida i sidled (förval) i stället för att scrollas */
  filePaging?: boolean;
  /** Förslag på att slå ihop sidor av samma noter som man tackat nej till (låtarnas id) */
  dismissedMerges?: string[];
  /** Om en tonartsändring i en setlista bara gäller där (förval) eller för låten överallt */
  transposeScope?: 'setlist' | 'global';
  /** Senast använda e-postadresser för export (sparas bara på enheten) */
  recentEmails?: string[];
  /** API-nyckel till Claude för att läsa noter från foton (sparas bara på enheten) */
  anthropicApiKey?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  instrument: 'guitar',
  notation: 'international',
  theme: 'system',
  fontSize: 20,
  showDiagrams: false,
  showAnnotations: true,
  autoSync: true,
  autoBackup: true,
  librarySort: 'title',
};

export interface LibraryData {
  songs: Song[];
  setlists: Setlist[];
  categories: Category[];
  folders: SetlistFolder[];
}

export interface BackupFile extends LibraryData {
  format: 'songlist-backup' | 'songlist-sync';
  version: 1;
  createdAt: number;
  deviceId?: string;
}

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Validerar att en inläst fil ser ut som en SongList-backup. */
export function isBackupFile(data: unknown): data is BackupFile {
  if (!data || typeof data !== 'object') return false;
  const d = data as Partial<BackupFile>;
  // Äldre säkerhetskopior saknar mappar
  if (d.folders === undefined) d.folders = [];
  return (
    Array.isArray(d.folders) &&
    (d.format === 'songlist-backup' || d.format === 'songlist-sync') &&
    Array.isArray(d.songs) &&
    Array.isArray(d.setlists) &&
    Array.isArray(d.categories)
  );
}

const isRecord = (r: unknown): r is SyncRecord =>
  !!r && typeof r === 'object' && typeof (r as SyncRecord).id === 'string' && typeof (r as SyncRecord).updatedAt === 'number';

function validAnnotations(a: Annotations | undefined): Annotations | undefined {
  return a && Array.isArray(a.strokes) && Array.isArray(a.notes) ? a : undefined;
}

function validShare(s: SetlistShare | undefined): SetlistShare | undefined {
  return s && typeof s === 'object' && typeof s.id === 'string' && s.songs && typeof s.songs === 'object' ? s : undefined;
}

// En bifogad fil behålls så länge innehållet (eller en hänvisning till det) finns
function validAttachment(a: SongAttachment | undefined): SongAttachment | undefined {
  return a && (typeof a.dataUrl === 'string' || typeof a.file === 'string')
    ? { ...a, dataUrl: typeof a.dataUrl === 'string' ? a.dataUrl : '', name: typeof a.name === 'string' && a.name ? a.name : 'fil' }
    : undefined;
}

/**
 * Fyller i saknade fält i poster från synk eller säkerhetskopior (t.ex. från en äldre version
 * eller en skadad fil), så att appen inte kraschar på dem. Poster utan id eller tidsstämpel
 * hoppas över.
 */
export function sanitizeLibrary<T extends LibraryData>(data: T): T {
  return {
    ...data,
    songs: data.songs.filter(isRecord).map((s) => ({
      ...s,
      title: typeof s.title === 'string' ? s.title : 'Namnlös',
      artist: typeof s.artist === 'string' ? s.artist : '',
      content: typeof s.content === 'string' ? s.content : '',
      tags: Array.isArray(s.tags) ? s.tags.filter((t) => typeof t === 'string') : [],
      transpose: typeof s.transpose === 'number' ? s.transpose : 0,
      createdAt: typeof s.createdAt === 'number' ? s.createdAt : s.updatedAt,
      ...filesFields(
        [s.attachment, ...(Array.isArray(s.extraAttachments) ? s.extraAttachments : [])]
          .map((a) => (a && typeof a === 'object' ? validAttachment(a) : undefined))
          .filter((a): a is SongAttachment => !!a),
      ),
    })),
    setlists: data.setlists.filter(isRecord).map((sl) => ({
      ...sl,
      name: typeof sl.name === 'string' ? sl.name : 'Setlista',
      items: Array.isArray(sl.items)
        ? sl.items
            .filter((it) => it && typeof it.id === 'string')
            .map((it) => ({
              ...it,
              transpose: typeof it.transpose === 'number' ? it.transpose : undefined,
              capo: Number.isInteger(it.capo) && it.capo! >= 0 && it.capo! <= 11 ? it.capo : undefined,
              annotations: validAnnotations(it.annotations),
              ownAnnotations: validAnnotations(it.ownAnnotations),
            }))
        : [],
      share: validShare(sl.share),
    })),
    categories: data.categories.filter(isRecord).map((c) => ({ ...c, name: typeof c.name === 'string' ? c.name : '' })),
    folders: data.folders.filter(isRecord).map((f) => ({ ...f, name: typeof f.name === 'string' ? f.name : '' })),
  };
}
