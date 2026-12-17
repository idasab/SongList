// Export av en setlista: ren text, ChordPro eller PDF (med eller utan anteckningar).
//
// PDF:en byggs med riktig text (inte en skärmbild). Raderna numreras på samma sätt som i
// appens visning (data-ln), och avstånden räknas i em som i stilmallen. Därför hamnar
// post-it-lappar och handritade streck på samma rad som i appen.

import {
  capoOf,
  displayChordContext,
  isChordRow,
  spacedChordRow,
  parseChordPro,
  midWordBreaks,
  splitWords,
  songPrefersFlats,
  transposeSource,
  upsertDirective,
  type Line,
  type ParsedSong,
  type Section,
} from '../lib/chordpro';
import { formatChord, formatKey, isAnnotationChord, parseKey, type ChordContext, type Notation } from '../lib/chords';
import {
  NOTE_COLORS,
  anchorToPx,
  lineUnit,
  mergeAnnotations,
  strokeToPx,
  type Annotations,
  type InkColor,
  type LineMetrics,
} from '../lib/annotations';
import { songFiles, type Setlist, type Song, type SongAttachment } from '../lib/model';
import { ABC_STAFF_WIDTH, ABC_WIDTH_EM, renderAbcImages, transposeAbcSource } from '../lib/abc';
import { safeFileName, type FileToSave } from './files';
import { loadPdfJs } from './fileImport';
import { enhanceCanvas, enhancedImageCanvas } from '../lib/enhance';
import { pdfSafe } from '../lib/pdfText';
import { SHARE_EXTENSION, SHARE_MIME, buildSharedSetlist } from './setlistShare';
import { isCue, itemTitle, itemTranspose, liveItems, withItemCapo } from '../lib/setlist';

export type SetlistExportFormat = 'text' | 'pdf-annotated' | 'pdf-clean' | 'chordpro' | 'songlist';

export const EXPORT_FORMATS: { value: SetlistExportFormat; label: string; description: string }[] = [
  { value: 'text', label: 'Texter', description: 'Låttexterna utan ackord (.txt)' },
  { value: 'pdf-annotated', label: 'PDF med anteckningar', description: 'Ackord ovanför texten, med lappar och det du ritat' },
  { value: 'pdf-clean', label: 'PDF utan anteckningar', description: 'Ackord ovanför texten, utan lappar och ritningar' },
  { value: 'chordpro', label: 'ChordPro', description: 'Låtarna som ChordPro, med ackorden i texten (.txt)' },
  {
    value: 'songlist',
    label: 'SongList-fil',
    description: 'Setlistan med alla låtar, för någon annan med SongList. Öppnas direkt i appen (.songlist)',
  },
];

function sharedFile(setlist: Setlist, songs: Record<string, Song>, withAnnotations: boolean): Blob {
  return new Blob([JSON.stringify(buildSharedSetlist(setlist, songs, withAnnotations))], { type: SHARE_MIME });
}

interface PreparedSong {
  song: Song;
  /** Transponeringen i setlistan (setlistans egen, annars låtens) */
  transpose: number;
  /** Låtens anteckningar med setlistans egna ovanpå */
  annotations?: Annotations;
  parsed: ParsedSong;
  ctx: ChordContext;
}

function prepare(setlist: Setlist, songs: Record<string, Song>, notation: Notation): PreparedSong[] {
  return setlist.items
    .filter((it) => !isCue(it) && songs[it.songId] && !songs[it.songId].deletedAt)
    .map((it) => {
      const song = songs[it.songId];
      const transpose = itemTranspose(it, song);
      const parsed = withItemCapo(parseChordPro(song.content), it);
      // Ackorden exporteras som de visas: som grepp när låten har kapo
      const annotations = mergeAnnotations(song.annotations, it.ownAnnotations);
      return { song, transpose, annotations, parsed, ctx: displayChordContext(parsed, transpose, notation) };
    });
}

function keyLabel(p: PreparedSong): string {
  const k = parseKey(p.parsed.meta.key, { hNotation: p.parsed.hNotation });
  return k ? formatKey(k, p.transpose, p.ctx.notation) : '';
}

function infoLine(p: PreparedSong): string {
  const parts: string[] = [];
  const key = keyLabel(p);
  if (key) parts.push(`Tonart ${key}`);
  const capo = capoOf(p.parsed);
  if (capo > 0) {
    const k = parseKey(p.parsed.meta.key, { hNotation: p.parsed.hNotation });
    parts.push(`Kapo ${capo}` + (k ? ` (grepp i ${formatKey(k, p.transpose - capo, p.ctx.notation)})` : ''));
  }
  if (p.parsed.meta.tempo) parts.push(`Tempo ${p.parsed.meta.tempo}`);
  if (p.parsed.meta.time) parts.push(`Takt ${p.parsed.meta.time}`);
  return parts.join(' · ');
}

function formatDateSv(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso + 'T12:00:00');
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', year: 'numeric' });
}

function fileBase(setlist: Setlist): string {
  return safeFileName(setlist.date ? `${setlist.name} ${setlist.date}` : setlist.name);
}

// --- Text ---

/** Namnen på låtens filer. */
function fileNames(song: Song): string {
  return songFiles(song)
    .map((a) => a.name)
    .join(', ');
}

/** En låts text utan ackord. */
function songText(p: PreparedSong, number?: number): string {
  const out: string[] = [number ? `${number}. ${p.song.title}` : p.song.title];
  if (p.parsed.meta.subtitle) out.push(p.parsed.meta.subtitle);
  if (p.song.artist) out.push(p.song.artist);
  out.push('');
  if (p.song.attachment) {
    out.push(`(Bifogad fil: ${fileNames(p.song)})`);
    return tidy(out.join('\n'));
  }
  for (const sec of p.parsed.sections) {
    if (sec.label) out.push(sec.label);
    for (const line of sec.lines) {
      if (line.type === 'lyrics') {
        // Rader med bara ackord och taktsymboler är inte låttext
        if (isChordRow(line.segments)) continue;
        const text = line.segments.map((s) => s.text).join('').replace(/\s+$/, '');
        if (text.trim()) out.push(text);
      } else if (line.type === 'comment') {
        // Rubriker som "Intro" står som de är, kommentarer inom parentes
        out.push(line.style === 'label' ? line.text : `(${line.text})`);
      } else if (line.type === 'pre') {
        out.push(line.text);
      } else {
        out.push('');
      }
    }
    out.push('');
  }
  return tidy(out.join('\n'));
}

function tidy(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

type OverviewRow = { kind: 'song'; p: PreparedSong; number: number } | { kind: 'cue'; text: string };

/** Setlistans ordning: numrerade låtar och mellanpunkter (t.ex. "Tal") där de står. */
function overviewRows(setlist: Setlist, songs: Record<string, Song>, list: PreparedSong[]): OverviewRow[] {
  const rows: OverviewRow[] = [];
  let n = 0;
  for (const it of liveItems(setlist.items, songs)) {
    if (isCue(it)) rows.push({ kind: 'cue', text: itemTitle(it, songs) });
    else if (list[n]) {
      rows.push({ kind: 'song', p: list[n], number: n + 1 });
      n++;
    }
  }
  return rows;
}

/** Setlistans namn, datum, anteckningar och numrerade låtar med artist. */
function setlistOverview(setlist: Setlist, songs: Record<string, Song>, list: PreparedSong[]): string[] {
  const out: string[] = [setlist.name];
  if (setlist.date) out.push(formatDateSv(setlist.date));
  if (setlist.notes) out.push('', setlist.notes);
  out.push('');
  for (const r of overviewRows(setlist, songs, list)) {
    if (r.kind === 'cue') out.push(`   – ${r.text} –`);
    else out.push(`${r.number}. ${r.p.song.title}${r.p.song.artist ? ' – ' + r.p.song.artist : ''}`);
  }
  return out;
}

export function buildTextExport(setlist: Setlist, songs: Record<string, Song>, notation: Notation): string {
  const list = prepare(setlist, songs, notation);
  const out = setlistOverview(setlist, songs, list);
  list.forEach((p, i) => out.push('', '', '='.repeat(40), '', songText(p, i + 1)));
  return tidy(out.join('\n'));
}

// --- ChordPro ---

/** En låts ChordPro-källa med transponeringen inskriven (även i noterna). */
async function songChordPro(p: PreparedSong): Promise<string> {
  if (p.song.attachment) return `${p.song.content.trim()}\n{comment: Bifogad fil: ${fileNames(p.song)}}\n`;
  const src = p.transpose
    ? transposeSource(p.song.content, {
        transpose: p.transpose,
        // ChordPro-filen behåller ackorden som de klingar, med {capo} kvar
        preferFlats: songPrefersFlats(p.parsed, p.transpose),
        notation: p.parsed.hNotation ? 'swedish' : 'international',
      })
    : p.song.content;
  const withNotes = await transposeAbcSource(src, p.transpose);
  // Setlistans eget kapo skrivs in i filen
  const capo = capoOf(p.parsed);
  const withCapo =
    capo === capoOf(parseChordPro(p.song.content)) ? withNotes : upsertDirective(withNotes, 'capo', capo ? String(capo) : '');
  return withCapo.trim() + '\n';
}

export async function buildChordProExport(setlist: Setlist, songs: Record<string, Song>, notation: Notation): Promise<string> {
  const list = prepare(setlist, songs, notation);
  const header = [`# Setlista: ${setlist.name}`];
  if (setlist.date) header.push(`# Datum: ${setlist.date}`);
  const bodies = await Promise.all(list.map(async (p) => (await songChordPro(p)).trim()));
  return header.join('\n') + '\n\n' + bodies.join('\n\n{new_song}\n\n') + '\n';
}

// --- PDF ---

const PAGE_W = 595.28; // A4 i punkter
const PAGE_H = 841.89;
const MARGIN_X = 46;
const MARGIN_TOP = 50;
const MARGIN_BOTTOM = 56;
/** Låttextens storlek i punkter (motsvarar 1 em i appen) */
const EM = 12;

// Radhöjder i em, enligt stilmallen för låtvisningen
const M = {
  chordGap: 0.45,
  chordRow: 0.9,
  lyricRow: 1.25,
  plain: 1.4,
  label: 1.05,
  commentGap: 0.3,
  comment: 1.2,
  empty: 0.7,
  pre: 1.04,
  sectionGap: 1.7,
  /** Luft ovanför en ackordrad direkt under en rubrik */
  chordGapAfterLabel: 0.1,
  chorusIndent: 0.95,
};

const INK_PDF: Record<InkColor, string> = {
  ink: '#1b1d22',
  red: '#c62828',
  blue: '#2f6fdf',
  green: '#458268',
};

const TEXT = '#1b1d22';
const MUTED = '#6b6f78';
const ACCENT = '#68af90';

type JsPdf = import('jspdf').jsPDF;

interface PdfCtx {
  doc: JsPdf;
  /** Aktuell sida (1-baserad) och y-position */
  page: number;
  y: number;
}

const CONTENT_BOTTOM = PAGE_H - MARGIN_BOTTOM;

/** Virtuell y-koordinat: sidindex * sidhöjd + y på sidan (används för anteckningarnas ankare). */
function virtualY(c: PdfCtx, y = c.y): number {
  return (c.page - 1) * PAGE_H + y;
}

function ensureSpace(c: PdfCtx, h: number) {
  if (c.y + h > CONTENT_BOTTOM) {
    c.doc.addPage();
    c.page = c.doc.getNumberOfPages();
    c.y = MARGIN_TOP;
  }
}

function setFont(doc: JsPdf, style: 'normal' | 'bold' | 'italic', size: number, color = TEXT) {
  doc.setFont('helvetica', style);
  doc.setFontSize(size);
  doc.setTextColor(color);
}

function drawLine(
  c: PdfCtx,
  line: Line,
  x0: number,
  maxX: number,
  ctx: ChordContext,
  tops: number[],
  ln: number,
  afterLabel = false,
) {
  const chordGap = (afterLabel ? M.chordGapAfterLabel : M.chordGap) * EM;
  const doc = c.doc;
  switch (line.type) {
    case 'empty':
      ensureSpace(c, M.empty * EM);
      tops[ln] = virtualY(c);
      c.y += M.empty * EM;
      return;
    case 'comment': {
      c.y += M.commentGap * EM;
      ensureSpace(c, M.comment * EM);
      tops[ln] = virtualY(c);
      // Rubriker (Intro, Solo …) och inramade kommentarer i fetstil, övriga kommentarer kursiva
      setFont(doc, line.style === 'label' || line.style === 'box' ? 'bold' : 'italic', 0.85 * EM, MUTED);
      const rows = doc.splitTextToSize(line.text, maxX - x0) as string[];
      rows.forEach((r, i) => doc.text(r, x0, c.y + i * 0.85 * EM * 1.3, { baseline: 'top' }));
      c.y += Math.max(M.comment, rows.length * 0.85 * 1.3) * EM + M.commentGap * EM;
      return;
    }
    case 'pre': {
      ensureSpace(c, M.pre * EM);
      tops[ln] = virtualY(c);
      doc.setFont('courier', 'normal');
      doc.setFontSize(0.8 * EM);
      doc.setTextColor(TEXT);
      doc.text(line.text || ' ', x0, c.y, { baseline: 'top' });
      c.y += M.pre * EM;
      return;
    }
    case 'lyrics': {
      const hasChord = line.segments.some((s) => s.chord !== undefined);
      if (!hasChord) {
        const text = line.segments.map((s) => s.text).join('');
        setFont(doc, 'normal', EM);
        const rows = text.trim() ? (doc.splitTextToSize(text, maxX - x0) as string[]) : [' '];
        rows.forEach((r, i) => {
          ensureSpace(c, M.plain * EM);
          if (i === 0) tops[ln] = virtualY(c);
          doc.text(r, x0, c.y + 0.08 * EM, { baseline: 'top' });
          c.y += M.plain * EM;
        });
        return;
      }
      if (isChordRow(line.segments)) {
        // Ackord och taktsymboler på en rad
        c.y += chordGap;
        ensureSpace(c, M.plain * EM);
        tops[ln] = virtualY(c);
        let x = x0;
        for (const s of spacedChordRow(line.segments)) {
          if (s.chord !== undefined) {
            const annot = isAnnotationChord(s.chord, ctx.hNotation);
            const chord = formatChord(s.chord, ctx);
            setFont(doc, annot ? 'italic' : 'bold', 0.85 * EM, annot ? MUTED : TEXT);
            if (x + doc.getTextWidth(chord) > maxX && x > x0) {
              x = x0;
              c.y += M.plain * EM;
              ensureSpace(c, M.plain * EM);
            }
            doc.text(chord, x, c.y, { baseline: 'top' });
            x += doc.getTextWidth(chord);
          }
          if (s.text) {
            setFont(doc, 'normal', 0.85 * EM, MUTED);
            doc.text(s.text, x, c.y, { baseline: 'top' });
            x += doc.getTextWidth(s.text);
          }
        }
        c.y += M.plain * EM;
        return;
      }
      const lyricsEmpty = line.segments.every((s) => !s.text.trim());
      const rowH = (M.chordRow + (lyricsEmpty ? 0 : M.lyricRow)) * EM;
      const split = splitWords(line.segments);
      const breaks = midWordBreaks(split);
      const segs = split.map((s) => {
        const chord = s.chord !== undefined ? formatChord(s.chord, ctx) : '';
        setFont(doc, 'bold', 0.85 * EM);
        const cw = chord ? doc.getTextWidth(chord) + 0.35 * 0.85 * EM : 0;
        setFont(doc, 'normal', EM);
        const lw = lyricsEmpty ? 0 : doc.getTextWidth(s.text);
        return { chord, text: s.text, annot: s.chord !== undefined && isAnnotationChord(s.chord, ctx.hNotation), w: Math.max(cw, lw), lw };
      });
      c.y += chordGap;
      let first = true;
      let i = 0;
      while (i < segs.length) {
        ensureSpace(c, rowH);
        if (first) tops[ln] = virtualY(c);
        first = false;
        let x = x0;
        const start = i;
        while (i < segs.length && (i === start || x + segs[i].w <= maxX)) {
          const s = segs[i];
          if (s.chord) {
            setFont(doc, s.annot ? 'italic' : 'bold', 0.85 * EM, s.annot ? MUTED : TEXT);
            doc.text(s.chord, x, c.y, { baseline: 'top' });
          }
          if (!lyricsEmpty && s.text) {
            setFont(doc, 'normal', EM);
            doc.text(s.text, x, c.y + M.chordRow * EM + 0.05 * EM, { baseline: 'top' });
            // Bindestreck i mellanrummet när ackordet gör ordet bredare
            const dash = doc.getTextWidth('-');
            const gap = s.w - s.lw;
            if (breaks[i] && gap >= dash + 0.3 * EM) {
              doc.text('-', x + s.lw + (gap - dash) / 2, c.y + M.chordRow * EM + 0.05 * EM, { baseline: 'top' });
            }
          }
          x += s.w;
          i++;
        }
        c.y += rowH;
      }
      return;
    }
  }
}

function drawSection(c: PdfCtx, sec: Section, start: number, ctx: ChordContext, tops: number[]) {
  const doc = c.doc;
  const indent = sec.type === 'chorus' ? M.chorusIndent * EM : 0;
  const x0 = MARGIN_X + indent;
  const maxX = PAGE_W - MARGIN_X;
  const barTop = { page: c.page, y: c.y };
  let ln = start;
  if (sec.label) {
    ensureSpace(c, M.label * EM + M.plain * EM);
    tops[ln] = virtualY(c);
    setFont(doc, 'bold', 0.85 * EM, MUTED);
    doc.text(sec.label + (sec.isRepeat ? '  (upprepning)' : ''), x0, c.y, { baseline: 'top' });
    c.y += M.label * EM;
    ln++;
    if (barTop.page !== c.page) {
      barTop.page = c.page;
      barTop.y = c.y - M.label * EM;
    }
  }
  let first = true;
  for (const line of sec.lines) {
    const pageBefore = c.page;
    drawLine(c, line, x0, maxX, ctx, tops, ln++, first && !!sec.label);
    first = false;
    // Refrängens linje: rita fram till sidbytet och börja om på nästa sida
    if (indent && c.page !== pageBefore) {
      drawBar(doc, pageBefore, barTop.y, CONTENT_BOTTOM);
      barTop.page = c.page;
      barTop.y = MARGIN_TOP;
    }
  }
  if (indent) drawBar(doc, c.page, barTop.page === c.page ? barTop.y : MARGIN_TOP, c.y);
  c.y += M.sectionGap * EM;
}

/** Noterna som bilder, lika breda (i em) som på skärmen så att anteckningarna hamnar rätt */
async function drawAbcSection(c: PdfCtx, sec: Section, start: number, p: PreparedSong, tops: number[], scales: number[]) {
  const doc = c.doc;
  let ln = start;
  if (sec.label) {
    ensureSpace(c, M.label * EM + M.plain * EM);
    tops[ln] = virtualY(c);
    setFont(doc, 'bold', 0.85 * EM, MUTED);
    doc.text(sec.label, MARGIN_X, c.y, { baseline: 'top' });
    c.y += M.label * EM;
    ln++;
  }
  const abc = sec.lines.map((l) => (l.type === 'pre' ? l.text : '')).join('\n');
  const opts = { transpose: p.transpose, swedish: p.ctx.notation === 'swedish' };
  const width = Math.min(ABC_WIDTH_EM * EM, PAGE_W - 2 * MARGIN_X);
  const k = width / ABC_STAFF_WIDTH;
  const pageH = CONTENT_BOTTOM - MARGIN_TOP;
  let images = await renderAbcImages(abc, opts);
  const height = images.reduce((h, im) => h + im.h * k, 0);
  // Ryms noterna på en sida hålls de ihop; annars delas de mellan sidorna rad för rad
  if (height > pageH) images = await renderAbcImages(abc, { ...opts, perSystem: true });
  if (!images.length) return;
  ensureSpace(c, height > pageH ? images[0].h * k : height);
  const top = virtualY(c);
  for (let i = ln; i < start + (sec.label ? 1 : 0) + sec.lines.length; i++) {
    tops[i] = top;
    scales[i] = width / (ABC_WIDTH_EM * EM);
  }
  for (const im of images) {
    ensureSpace(c, im.h * k);
    // Komprimerad: annars läggs bilden in okomprimerad (flera MB per sida)
    doc.addImage(im.data, 'PNG', MARGIN_X, c.y, im.w * k, im.h * k, undefined, 'FAST');
    c.y += im.h * k;
  }
  c.y += M.sectionGap * EM;
}

function drawBar(doc: JsPdf, page: number, y1: number, y2: number) {
  if (y2 <= y1) return;
  const current = doc.getCurrentPageInfo().pageNumber;
  doc.setPage(page);
  // Refrängens linje i den valda accentfärgen (nyansen för ljust läge, eftersom sidan är vit)
  const bar = getComputedStyle(document.documentElement).getPropertyValue('--a-bar').trim();
  doc.setFillColor(bar || ACCENT);
  doc.rect(MARGIN_X, y1, 2.2, y2 - y1, 'F');
  doc.setPage(current);
}

function drawSongHeader(c: PdfCtx, p: PreparedSong, index: number | undefined, tops: number[]) {
  const doc = c.doc;
  tops[0] = virtualY(c);
  setFont(doc, 'bold', 1.5 * EM);
  const title = doc.splitTextToSize(index ? `${index}. ${p.song.title}` : p.song.title, PAGE_W - 2 * MARGIN_X) as string[];
  title.forEach((t, i) => doc.text(t, MARGIN_X, c.y + i * 1.5 * EM * 1.2, { baseline: 'top' }));
  c.y += title.length * 1.5 * EM * 1.2;
  // Långa rader radbryts i stället för att gå ut i marginalen
  const wrapped = (text: string, style: 'normal' | 'italic', size: number, before: number, rowH: number) => {
    setFont(doc, style, size, MUTED);
    const rows = doc.splitTextToSize(text, PAGE_W - 2 * MARGIN_X) as string[];
    rows.forEach((r, i) => doc.text(r, MARGIN_X, c.y + before + i * rowH, { baseline: 'top' }));
    c.y += before + rows.length * rowH;
  };
  if (p.parsed.meta.subtitle) wrapped(p.parsed.meta.subtitle, 'italic', EM, 2, 1.4 * EM);
  if (p.song.artist) wrapped(p.song.artist, 'normal', EM, 2, 1.4 * EM);
  const info = infoLine(p);
  if (info) wrapped(info, 'normal', 0.8 * EM, 0.4 * EM, 1.12 * EM);
  c.y += 1.1 * EM;
}

function drawAnnotations(doc: JsPdf, ann: Annotations, tops: number[], scales: number[]) {
  // Ankarnas x räknas från låtens vänsterkant, y från radens överkant (virtuella koordinater)
  const metrics: LineMetrics = { tops, fontPx: EM, scales };
  const toPage = (vy: number) => {
    const page = Math.floor(vy / PAGE_H) + 1;
    return { page, y: vy - (page - 1) * PAGE_H };
  };
  const current = doc.getCurrentPageInfo().pageNumber;

  for (const s of ann.strokes) {
    const px = strokeToPx(metrics, s);
    if (px.length < 2) continue;
    const anchorTop = tops[Math.min(s.anchor.line, tops.length - 1)] ?? 0;
    const { page } = toPage(anchorTop);
    const offset = (page - 1) * PAGE_H;
    doc.setPage(page);
    doc.setDrawColor(INK_PDF[s.color]);
    doc.setLineWidth(Math.max(0.4, s.width * lineUnit(metrics, s.anchor.line)));
    doc.setLineCap('round');
    doc.setLineJoin('round');
    const x0 = MARGIN_X + px[0];
    const y0 = px[1] - offset;
    if (px.length <= 2) {
      doc.line(x0, y0, x0 + 0.01, y0);
      continue;
    }
    const segs: [number, number][] = [];
    for (let i = 2; i < px.length; i += 2) segs.push([px[i] - px[i - 2], px[i + 1] - px[i - 1]]);
    doc.lines(segs, x0, y0, [1, 1], 'S', false);
  }

  for (const n of ann.notes) {
    const c = anchorToPx(metrics, n.anchor);
    const anchorTop = tops[Math.min(n.anchor.line, tops.length - 1)] ?? 0;
    const { page } = toPage(anchorTop);
    const w = n.w * EM;
    const h = n.h * EM;
    // Inom sidans textyta: appens spalt kan vara bredare än PDF:ens
    const contentW = PAGE_W - 2 * MARGIN_X;
    const cx = MARGIN_X + (contentW > w ? Math.min(Math.max(c.x, w / 2), contentW - w / 2) : contentW / 2);
    const cy = Math.min(Math.max(c.y - (page - 1) * PAGE_H, h / 2 + 12), PAGE_H - MARGIN_BOTTOM + 20 - h / 2);
    // PDF:ens y-axel pekar nedåt här, precis som på skärmen: positiv vinkel = medurs
    const a = (n.rotation * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const rot = (x: number, y: number) => ({ x: cx + x * cos - y * sin, y: cy + x * sin + y * cos });
    const corners = [rot(-w / 2, -h / 2), rot(w / 2, -h / 2), rot(w / 2, h / 2), rot(-w / 2, h / 2)];
    doc.setPage(page);
    doc.setFillColor(NOTE_COLORS[n.color]);
    doc.setDrawColor('#d8cf9a');
    doc.setLineWidth(0.5);
    doc.lines(
      corners.slice(1).map((p, i) => [p.x - corners[i].x, p.y - corners[i].y] as [number, number]),
      corners[0].x,
      corners[0].y,
      [1, 1],
      'FD',
      true,
    );
    if (n.text.trim()) {
      const size = n.fontSize * EM;
      const pad = { x: 0.55 * EM, y: 0.45 * EM };
      setFont(doc, 'normal', size, '#2a2a2a');
      const rows = (doc.splitTextToSize(n.text, Math.max(10, w - 2 * pad.x)) as string[]).slice(
        0,
        Math.max(1, Math.floor((h - 2 * pad.y) / (size * 1.25))),
      );
      rows.forEach((r, i) => {
        const o = rot(-w / 2 + pad.x, -h / 2 + pad.y + i * size * 1.25 + size * 0.85);
        doc.text(r, o.x, o.y, { angle: -n.rotation });
      });
    }
  }
  doc.setPage(current);
}

/** Kortar texten med … så att den ryms på bredden (med det typsnitt som är valt). */
function fitWidth(doc: JsPdf, text: string, maxW: number): string {
  if (doc.getTextWidth(text) <= maxW) return text;
  let t = text;
  while (t.length > 1 && doc.getTextWidth(t + '…') > maxW) t = t.slice(0, -1);
  return t.length > 1 ? t.trimEnd() + '…' : '';
}

function drawCover(c: PdfCtx, setlist: Setlist, rows: OverviewRow[]) {
  const doc = c.doc;
  setFont(doc, 'bold', 24);
  const nameRows = doc.splitTextToSize(setlist.name, PAGE_W - 2 * MARGIN_X) as string[];
  nameRows.forEach((r, i) => doc.text(r, MARGIN_X, c.y + i * 29, { baseline: 'top' }));
  c.y += 32 + (nameRows.length - 1) * 29;
  if (setlist.date) {
    setFont(doc, 'normal', 12, MUTED);
    doc.text(formatDateSv(setlist.date), MARGIN_X, c.y, { baseline: 'top' });
    c.y += 20;
  }
  if (setlist.notes) {
    setFont(doc, 'normal', 11, TEXT);
    const rows = doc.splitTextToSize(setlist.notes, PAGE_W - 2 * MARGIN_X) as string[];
    rows.forEach((r) => {
      ensureSpace(c, 15);
      doc.text(r, MARGIN_X, c.y, { baseline: 'top' });
      c.y += 15;
    });
  }
  c.y += 18;
  rows.forEach((r) => {
    ensureSpace(c, 22);
    if (r.kind === 'cue') {
      setFont(doc, 'italic', 12, MUTED);
      doc.text(fitWidth(doc, r.text, PAGE_W - 2 * MARGIN_X - 26), MARGIN_X + 26, c.y, { baseline: 'top' });
      c.y += 22;
      return;
    }
    const p = r.p;
    setFont(doc, 'bold', 12);
    doc.text(`${r.number}.`, MARGIN_X, c.y, { baseline: 'top' });
    const key = keyLabel(p);
    if (key) doc.text(key, PAGE_W - MARGIN_X, c.y, { baseline: 'top', align: 'right' });
    // Titel och artist får inte gå in i tonarten till höger: korta med … vid behov
    const room = PAGE_W - MARGIN_X - (MARGIN_X + 26) - (key ? doc.getTextWidth(key) + 12 : 0);
    const title = fitWidth(doc, p.song.title, room);
    doc.text(title, MARGIN_X + 26, c.y, { baseline: 'top' });
    const tw = doc.getTextWidth(title);
    if (p.song.artist && tw < room) {
      setFont(doc, 'normal', 12, MUTED);
      const artist = fitWidth(doc, `  ${p.song.artist}`, room - tw);
      if (artist.trim()) doc.text(artist, MARGIN_X + 26 + tw, c.y, { baseline: 'top' });
    }
    c.y += 22;
  });
}

function drawFooters(doc: JsPdf, footer: string) {
  const total = doc.getNumberOfPages();
  for (let i = 1; i <= total; i++) {
    doc.setPage(i);
    setFont(doc, 'normal', 8, MUTED);
    doc.text(footer, MARGIN_X, PAGE_H - 28);
    doc.text(`${i} / ${total}`, PAGE_W - MARGIN_X, PAGE_H - 28, { align: 'right' });
  }
}

/** Ritar in en bifogad bild eller PDF (som bilder av sidorna) i exporten. */
/** Låtens filer i tur och ordning, varje sida på en egen sida i PDF:en. */
async function drawAttachments(c: PdfCtx, files: SongAttachment[], enhance = false) {
  const images: { data: string; w: number; h: number }[] = [];
  for (const a of files) await renderAttachment(a, images, enhance);
  drawImages(c, images);
}

async function renderAttachment(a: SongAttachment, images: { data: string; w: number; h: number }[], enhance: boolean) {
  if (a.kind === 'image' && enhance) {
    // Skarpare bild, som i appen
    const canvas = await enhancedImageCanvas(a.dataUrl);
    images.push({ data: canvas.toDataURL('image/jpeg', 0.85), w: canvas.width, h: canvas.height });
  } else if (a.kind === 'image') {
    const size = await imageSize(a.dataUrl);
    images.push({ data: await toJpeg(a.dataUrl, size), w: size.w, h: size.h });
  } else {
    const pdfjs = await loadPdfJs();
    const task = pdfjs.getDocument({ data: new Uint8Array(await (await fetch(a.dataUrl)).arrayBuffer()) });
    try {
      const pdf = await task.promise;
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 1600 / base.width });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        if (enhance) enhanceCanvas(canvas);
        images.push({ data: canvas.toDataURL('image/jpeg', 0.85), w: canvas.width, h: canvas.height });
      }
    } finally {
      void task.destroy();
    }
  }
}

function drawImages(c: PdfCtx, images: { data: string; w: number; h: number }[]) {
  const maxW = PAGE_W - 2 * MARGIN_X;
  images.forEach((img, i) => {
    if (i > 0) {
      c.doc.addPage();
      c.page = c.doc.getNumberOfPages();
      c.y = MARGIN_TOP;
    }
    // Skala så att bilden ryms på resten av sidan
    const available = CONTENT_BOTTOM - c.y;
    const scale = Math.min(maxW / img.w, available / img.h);
    c.doc.addImage(img.data, 'JPEG', MARGIN_X, c.y, img.w * scale, img.h * scale);
    c.y += img.h * scale;
  });
}

function imageSize(dataUrl: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
    im.onerror = reject;
    im.src = dataUrl;
  });
}

/** jsPDF klarar JPEG och PNG; andra bildformat ritas om till JPEG. */
async function toJpeg(dataUrl: string, size: { w: number; h: number }): Promise<string> {
  if (dataUrl.startsWith('data:image/jpeg')) return dataUrl;
  const im = new Image();
  im.src = dataUrl;
  await im.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size.w;
  canvas.height = size.h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size.w, size.h);
  ctx.drawImage(im, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.9);
}

/**
 * Låter all text som ritas och mäts gå genom pdfSafe, så att tecken som PDF-typsnittet saknar
 * (t.ex. emoji) inte gör hela raden oläsbar.
 */
function safeText(doc: JsPdf) {
  const safe = (t: string | string[]) => (Array.isArray(t) ? t.map(pdfSafe) : pdfSafe(t));
  const text = doc.text.bind(doc);
  const width = doc.getTextWidth.bind(doc);
  const split = doc.splitTextToSize.bind(doc);
  doc.text = ((t: string | string[], ...rest: unknown[]) => (text as (...a: unknown[]) => JsPdf)(safe(t), ...rest)) as JsPdf['text'];
  doc.getTextWidth = (t: string) => width(pdfSafe(t));
  doc.splitTextToSize = ((t: string, ...rest: unknown[]) => (split as (...a: unknown[]) => string[])(pdfSafe(t), ...rest)) as JsPdf['splitTextToSize'];
}

async function renderPdf(
  entries: { p: PreparedSong; number?: number }[],
  opts: { title: string; footer: string; cover?: { setlist: Setlist; rows: OverviewRow[] }; withAnnotations: boolean },
): Promise<Blob> {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  safeText(doc);
  doc.setProperties({ title: pdfSafe(opts.title), creator: 'SongList' });
  const c: PdfCtx = { doc, page: 1, y: MARGIN_TOP };

  if (opts.cover) drawCover(c, opts.cover.setlist, opts.cover.rows);

  for (let idx = 0; idx < entries.length; idx++) {
    const { p, number } = entries[idx];
    if (opts.cover || idx > 0) {
      doc.addPage();
      c.page = doc.getNumberOfPages();
      c.y = MARGIN_TOP;
    }
    const tops: number[] = [];
    // Rader i en annan skala än texten (noter), se LineMetrics
    const scales: number[] = [];
    drawSongHeader(c, p, number, tops);
    if (p.song.attachment) {
      await drawAttachments(c, songFiles(p.song), p.song.enhance);
      continue;
    }
    let n = 1;
    for (const sec of p.parsed.sections) {
      if (sec.type === 'abc') await drawAbcSection(c, sec, n, p, tops, scales);
      else drawSection(c, sec, n, p.ctx, tops);
      n += (sec.label ? 1 : 0) + sec.lines.length;
    }
    for (let i = 0; i < tops.length; i++) {
      if (tops[i] === undefined) tops[i] = i ? tops[i - 1] : 0;
      scales[i] ??= 1;
    }
    if (opts.withAnnotations && p.annotations) drawAnnotations(doc, p.annotations, tops, scales);
  }

  drawFooters(doc, opts.footer);
  return doc.output('blob');
}

export async function buildPdfExport(
  setlist: Setlist,
  songs: Record<string, Song>,
  notation: Notation,
  withAnnotations: boolean,
): Promise<Blob> {
  const list = prepare(setlist, songs, notation);
  return renderPdf(
    list.map((p, i) => ({ p, number: i + 1 })),
    { title: setlist.name, footer: setlist.name, cover: { setlist, rows: overviewRows(setlist, songs, list) }, withAnnotations },
  );
}

// --- En fil per låt ---

export function isPdfFormat(format: SetlistExportFormat): boolean {
  return format === 'pdf-annotated' || format === 'pdf-clean';
}

export type ExportFile = FileToSave;

/**
 * En fil per låt (låtar som sparats som bild eller PDF blir originalfilen). Setlistans låtar
 * numreras i ordning; med numbered: false (t.ex. låtar valda i biblioteket) heter filerna som låtarna.
 */
export async function buildSongFiles(
  format: SetlistExportFormat,
  setlist: Setlist,
  songs: Record<string, Song>,
  notation: Notation,
  {
    numbered = true,
    combined = false,
    withAnnotations = false,
  }: { numbered?: boolean; combined?: boolean; /** Anteckningarna med i SongList-filen */ withAnnotations?: boolean } = {},
): Promise<ExportFile[]> {
  // En enda fil med setlistan och alla låtar
  if (format === 'songlist') {
    return [{ name: `${fileBase(setlist)}${SHARE_EXTENSION}`, mime: SHARE_MIME, blob: sharedFile(setlist, songs, withAnnotations) }];
  }
  const list = prepare(setlist, songs, notation);
  // En samlad PDF: försättsblad med låtlistan och sedan alla låtar (även bilder och PDF:er)
  if (combined && isPdfFormat(format)) {
    if (!list.length) return [];
    const blob = await buildPdfExport(setlist, songs, notation, format === 'pdf-annotated');
    return [{ name: `${fileBase(setlist)}.pdf`, mime: 'application/pdf', blob }];
  }
  const width = String(list.length).length < 2 ? 2 : String(list.length).length;
  const files: ExportFile[] = [];
  // Två låtar med samma namn får inte skriva över varandras filer
  const used = new Set<string>();
  const push = (base: string, ext: string, mime: string, blob: Blob) => {
    let name = `${base}${ext}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    used.add(name.toLowerCase());
    files.push({ name, mime, blob });
  };
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const base = numbered ? `${String(i + 1).padStart(width, '0')} ${safeFileName(p.song.title)}` : safeFileName(p.song.title);
    if (p.song.attachment) {
      // Låtar som sparats som fil (t.ex. noter) blir originalfilen (eller filerna)
      for (const [n, a] of songFiles(p.song).entries()) {
        const ext = /\.[^.]+$/.exec(a.name)?.[0] ?? (a.kind === 'pdf' ? '.pdf' : '.jpg');
        push(`${base}${n ? ` (sida ${n + 1})` : ''}`, ext, a.mime, await (await fetch(a.dataUrl)).blob());
      }
      continue;
    }
    if (format === 'text') {
      push(base, '.txt', 'text/plain', textBlob(songText(p)));
    } else if (format === 'chordpro') {
      push(base, '.txt', 'text/plain', textBlob(await songChordPro(p)));
    } else {
      const blob = await renderPdf([{ p, number: numbered ? i + 1 : undefined }], {
        title: p.song.title,
        footer: numbered ? `${setlist.name} · ${p.song.title}` : p.song.title,
        withAnnotations: format === 'pdf-annotated',
      });
      push(base, '.pdf', 'application/pdf', blob);
    }
  }
  return files;
}

function textBlob(text: string): Blob {
  return new Blob([text], { type: 'text/plain;charset=utf-8' });
}

/** Mejlets ämne: setlistans namn, för en SongList-fil med vad det är framför. */
export function mailSubject(setlist: Setlist, format?: SetlistExportFormat): string {
  return format === 'songlist' ? `Songlist Setlist: ${setlist.name}` : setlist.name;
}

/** Mejlets text: hela setlistan med titel och artist. */
export function mailBody(
  setlist: Setlist,
  songs: Record<string, Song>,
  notation: Notation,
  format?: SetlistExportFormat,
  combined = false,
): string {
  const list = prepare(setlist, songs, notation);
  const out = setlistOverview(setlist, songs, list);
  out.push(
    '',
    format === 'songlist'
      ? 'Setlistan och alla låtar finns i den bifogade filen. Öppna den i SongList, så läggs setlistan till.'
      : combined && format && isPdfFormat(format)
        ? 'Alla låtar finns i den bifogade PDF:en.'
        : list.length === 1
          ? 'Låten finns bifogad.'
          : 'Varje låt finns bifogad som en egen fil.',
    '',
    'Skickat från SongList',
  );
  return out.join('\n');
}
