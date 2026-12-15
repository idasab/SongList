import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Camera, Check, ChevronDown, ChevronUp, ClipboardPaste, FileMusic, FileUp, Image as ImageIcon, Lightbulb, Loader2, Pencil, X } from 'lucide-react';
import { SongRenderer } from '../components/SongRenderer';
import { TagInput } from '../components/TagInput';
import { CategorySelect, SAME_AS_ALL } from '../components/CategorySelect';
import { Header, Segmented, Sheet, Switch, toast, toastError } from '../components/ui';
import { useRememberScroll } from '../hooks/useRememberScroll';
import { parseChordPro, shapesToSounding, upsertDirective } from '../lib/chordpro';
import {
  SOURCE_FONTS,
  canvasMeasure,
  convertChordsAboveInChordPro,
  isChordProFileName,
  looksLikeChordPro,
  suggestSourceFont,
  availableSourceFonts,
  textToChordPro,
  titleFromFileName,
  type SourceFont,
} from '../lib/textImport';
import { newId, songFiles, type Song, type SongAttachment } from '../lib/model';
import { groupHeads, joinsPrevious, pieceTitle, samePieceTitles, sortByPage } from '../lib/fileGroups';
import { canUseDocumentScanner, recognizeImageFile } from '../services/ocr';
import { pickFiles, readFileAsDataUrl } from '../services/files';
// Notläsningen (med Anthropics SDK) laddas först när den används
import type { SheetSource } from '../services/omr';
const loadOmr = () => import('../services/omr');
import { SongListNative } from '../native/songlistNative';
import { attachmentToFile, expandFiles, interpretFile } from '../services/fileImport';
import { allTags, categoryName, liveSongs, normalizeTags, useStore, type DuplicateAction, type ImportQueueItem } from '../store/useStore';
import { findDuplicates, type Duplicate } from '../lib/duplicates';
import {
  existingSongs,
  hasSharedAnnotations,
  importSharedSetlist,
  isSharedSetlistFile,
  receiveSharedText,
  useIncomingShare,
  withoutAnnotations,
  type SharedSetlist,
} from '../services/setlistShare';
import { formatDate } from './SetlistsPage';
import {
  applySharedUpdate,
  defaultChoices,
  findSharedTarget,
  planSharedUpdate,
  type Side,
  type UpdateChoices,
  type UpdatePlan,
} from '../services/setlistShareUpdate';

type ImportItem = ImportQueueItem;

/** Typsnitten på enheten, mätta en gång */
let fontsOnDevice: SourceFont[] | undefined;
const sourceFonts = () => (fontsOnDevice ??= availableSourceFonts());

/** Kategori och taggar som en låt får vid import. */
function resolveMeta(it: ImportItem, common: { tags: string[]; categoryId: string }) {
  return {
    categoryId: it.categoryId === undefined ? common.categoryId : it.categoryId,
    tags: normalizeTags([...common.tags.filter((t) => !it.skipTags?.includes(t)), ...(it.tags ?? [])]),
  };
}

function convert(item: ImportItem): string {
  // Ackord ovanför texten i en ChordPro-fil görs om (inte det som skrivits i editorn)
  if (item.kind === 'chordpro') return item.edited ? item.raw : convertChordsAboveInChordPro(item.raw);
  return textToChordPro(item.raw, { measure: canvasMeasure(item.font), fileName: item.fileName });
}

// Uppgifter som följer med från filens låt till text och ackord
const FILE_META = ['title', 'subtitle', 'artist', 'composer', 'lyricist', 'album', 'year', 'key', 'capo', 'tempo', 'time', 'duration', 'copyright'];

/** Titel, artist m.m. som ändrats i editorn medan filen visades som original, i texten. */
function withFileMeta(content: string, fileContent: string | undefined): string {
  if (!fileContent) return content;
  let out = content;
  for (const line of fileContent.split('\n')) {
    const m = /^\s*\{(\w+)\s*:\s*(.*?)\s*\}\s*$/.exec(line);
    if (m && FILE_META.includes(m[1]) && m[2]) out = upsertDirective(out, m[1], m[2]);
  }
  return out;
}

/** Låtens text vid import: bara titeln när filen ska visas som original. */
function contentFor(item: ImportItem): string {
  if (item.display !== 'file') return withFileMeta(convert(item), item.fileContent);
  // Ändrat i editorn: titel, artist m.m. som de skrevs där
  if (item.fileContent) return item.fileContent;
  if (item.edited) return convert(item);
  const title = parseChordPro(convert(item)).meta.title || titleFromFileName(item.fileName);
  return `{title: ${title}}\n`;
}

/** Låtens text med titeln ändrad. */
function retitle(content: string, change: (title: string) => string): string {
  const title = parseChordPro(content).meta.title;
  return title && change(title) !== title ? upsertDirective(content, 'title', change(title)) : content;
}

/** Låtens text som den sparas (ackord skrivna som grepp skrivs om). */
function savedContent(item: ImportItem): string {
  return item.display === 'file' ? contentFor(item) : shapesToSounding(contentFor(item));
}

/** Går att lägga till som fler sidor i låten som redan finns: båda är filer. */
function canMerge(item: ImportItem, dup: Duplicate | undefined): boolean {
  return item.display === 'file' && !!item.original && !!dup?.song?.attachment;
}

/**
 * Förval för en dubblett: en likadan låt hoppas över, en annan sida av samma noter läggs till
 * i låten som finns, annars läggs den till som en ny låt.
 */
function duplicateAction(item: ImportItem, dup: Duplicate | undefined, overlap = false): DuplicateAction {
  if (!dup) return 'add';
  // overlap: några av sidorna finns redan i låten, de andra är nya
  const chosen = item.duplicate ?? (dup.identical ? 'skip' : (dup.otherPage || overlap) && canMerge(item, dup) ? 'merge' : 'add');
  // Ersätta och slå ihop går bara när dubbletten finns i biblioteket
  if (chosen === 'merge' && !canMerge(item, dup)) return 'add';
  return chosen === 'replace' && !dup.song ? 'add' : chosen;
}

const isFileItem = (it: ImportItem) => it.display === 'file' && !!it.original;
/** Text och ackord tolkade från en bild eller PDF: kan höra till låten ovanför */
const isTextPage = (it: ImportItem) => it.display !== 'file' && !!it.original;

/** Texten i en sida som hör till låten ovanför: utan titel, artist och andra uppgifter om låten. */
function pageBody(content: string): string {
  return content
    .split('\n')
    .filter((line) => {
      const m = /^\s*\{(\w+)\s*:/.exec(line);
      return !(m && (FILE_META.includes(m[1]) || ['t', 'st'].includes(m[1])));
    })
    .join('\n')
    .trim();
}

// Valet för PDF och bilder sparas under sessionen
const importPrefs = { keepOriginals: true };

const ACCEPT =
  '.cho,.chopro,.chordpro,.crd,.pro,.txt,.text,text/plain,.pdf,application/pdf,.zip,application/zip,image/*,.songlist';

export function ImportPage() {
  const navigate = useNavigate();
  const importSongs = useStore((s) => s.importSongs);
  const saveSong = useStore((s) => s.saveSong);
  const setDraft = useStore((s) => s.setDraft);
  const songsRec = useStore((s) => s.songs);
  const categoriesRec = useStore((s) => s.categories);
  // Importlistan ligger i appens minne, så att den finns kvar när man byter sida
  const queue = useStore((s) => s.importQueue);
  // Tillbaka från editorn: samma ställe i listan
  const scrollRef = useRememberScroll<HTMLDivElement>('import', 'data-import');
  const updateQueue = useStore((s) => s.updateImportQueue);
  const resetQueue = useStore((s) => s.resetImportQueue);
  const { items, tags, categoryId } = queue;
  const setItems = (next: ImportItem[] | ((cur: ImportItem[]) => ImportItem[])) =>
    updateQueue((q) => ({ ...q, items: typeof next === 'function' ? next(q.items) : next }));
  const setTags = (t: string[]) =>
    updateQueue((q) => ({
      ...q,
      tags: t,
      // En tagg som inte längre gäller för alla ska inte heller vara bortvald på någon låt
      items: q.items.map((it) => (it.skipTags ? { ...it, skipTags: it.skipTags.filter((x) => t.includes(x)) } : it)),
    }));
  const setCategoryId = (id: string) => updateQueue((q) => ({ ...q, categoryId: id }));
  const [pasting, setPasting] = useState(false);
  const [pasteText, setPasteText] = useState('');
  /** cancel: kan avbrytas; omr: notläsning (inget om språkdata för textigenkänning) */
  const [busy, setBusy] = useState<{ message: string; progress?: number; cancel?: () => void; omr?: boolean } | null>(null);
  const [readingNotes, setReadingNotes] = useState(false);
  /** Välj foto: kameran eller bildbiblioteket */
  const [choosingPhoto, setChoosingPhoto] = useState(false);
  /** Varför notläsningen misslyckades; visas i rutan, som är öppen under hela läsningen */
  const [notesError, setNotesError] = useState('');
  const apiKey = useStore((s) => s.settings.anthropicApiKey);
  const [keepOriginals, setKeepOriginals] = useState(importPrefs.keepOriginals);

  // Förslag: taggar från sparade låtar och taggar som lagts till i importlistan
  const tagSuggestions = useMemo(
    () =>
      normalizeTags([...allTags(songsRec), ...tags, ...items.flatMap((it) => it.tags ?? [])]).sort((a, b) =>
        a.localeCompare(b, 'sv'),
      ),
    [songsRec, tags, items],
  );

  const addRaw = (fileName: string, input: string, extra: Partial<ImportItem> = {}) => {
    // å, ä och ö som bokstav + prick/ring görs om till ett tecken
    const raw = input.normalize('NFC');
    // Filändelsen avgör först (.cho, .chopro …), annars innehållet
    const kind =
      extra.kind ?? (isChordProFileName(fileName) || looksLikeChordPro(raw) ? 'chordpro' : 'text');
    const font = kind === 'text' ? suggestSourceFont(raw, canvasMeasure, sourceFonts()) : 'monospace';
    setItems((cur) => [...cur, { id: newId(), fileName, raw, font, ...extra, kind }]);
  };

  const chooseFiles = async () => addFiles(await pickFiles({ accept: ACCEPT, multiple: true }));

  /**
   * interpret: bilder och PDF:er tolkas till text och ackord, oavsett valet överst (t.ex. foton).
   * oneSong: förvalt är att alla hör till samma låt (sidor av ett papper); kan ändras i listan.
   */
  const addFiles = async (picked: File[], { interpret = false, oneSong = false }: { interpret?: boolean; oneSong?: boolean } = {}) => {
    // En delad setlista (.songlist) importeras för sig
    const shared = picked.filter((f) => isSharedSetlistFile(f.name));
    if (shared.length) await receiveSharedText(await shared[0].text());
    const files = picked.filter((f) => !isSharedSetlistFile(f.name));
    if (!files.length) return;
    setBusy({ message: 'Läser filer…' });
    try {
      const { items: found, skipped } = await expandFiles(files, (message, progress) => setBusy({ message, progress }), {
        keepOriginals: interpret ? false : keepOriginals,
      });
      // I namnordning, så att sidor av samma noter ("Låt (1)", "Låt (2)") hamnar efter varandra
      const sorted = [...found].sort((a, b) => a.fileName.localeCompare(b.fileName, 'sv', { numeric: true }));
      for (const [k, c] of sorted.entries())
        addRaw(c.fileName, c.raw, {
          joinPrev: oneSong && k > 0 ? true : undefined,
          kind: c.kind,
          origin: c.origin,
          imageDataUrl: c.imageDataUrl,
          original: c.original,
          previewDataUrl: c.previewDataUrl,
          display: c.display,
          interpreted: c.interpreted,
        });
      if (skipped.length) {
        const list = skipped.slice(0, 3).map((x) => `${x.name} (${x.reason})`).join(', ');
        toast(`${skipped.length} ${skipped.length === 1 ? 'fil' : 'filer'} hoppades över: ${list}${skipped.length > 3 ? ' …' : ''}`, {
          error: true,
        });
      } else if (found.length > 1 && oneSong) {
        toast(`${found.length} sidor lades till i listan som en låt. Du kan dela upp dem i listan.`);
      } else if (found.length > 1) {
        toast(`${found.length} låtar lades till i listan`);
      }
    } catch (e) {
      toastError(e, 'Kunde inte läsa filerna');
    } finally {
      setBusy(null);
    }
  };

  // Filer som öppnats med SongList från en annan app (t.ex. Mail eller Filer)
  const incoming = useIncomingShare((s) => s.files.length);
  useEffect(() => {
    if (!incoming) return;
    const files = useIncomingShare.getState().takeFiles();
    if (files.length) void addFiles(files);
  }, [incoming]);

  const openScanResult = (content: string, imageDataUrl?: string) => {
    setDraft({ content, imageDataUrl, tags });
    navigate('/new');
  };

  // Kameran (iOS): alla sidor som bilder. En sida öppnas i editorn; flera hamnar i importlistan
  // som samma låt, och kan delas upp där.
  const scanWithCamera = async () => {
    try {
      const res = await SongListNative.scanDocument({ readText: false });
      const images = res.images ?? [];
      if (!images.length) return;
      const files = await Promise.all(
        images.map(
          async (url, i) =>
            new File([await (await fetch(url)).blob()], `Sida ${String(i + 1).padStart(2, '0')}.jpg`, { type: 'image/jpeg' }),
        ),
      );
      await readPhotos(files);
    } catch (e) {
      setBusy(null);
      if ((e as { code?: string }).code !== 'CANCELLED') toastError(e, 'Kameran kunde inte läsa sidorna');
    }
  };

  const scanImage = async (capture: boolean) => {
    const files = await pickFiles({ accept: 'image/*', capture, multiple: !capture });
    await readPhotos(files);
  };

  // Ett foto öppnas i editorn. Flera hamnar i importlistan som samma låt, och kan delas upp där.
  const readPhotos = async (files: File[]) => {
    if (!files.length) return;
    if (files.length > 1) return addFiles(files, { interpret: true, oneSong: true });
    try {
      setBusy({ message: 'Förbereder…' });
      const res = await recognizeImageFile(files[0], (message, progress) => setBusy({ message, progress }));
      setBusy(null);
      if (!res.content.trim()) {
        toast('Hittade ingen text i bilden', { error: true });
        return;
      }
      openScanResult(res.content, res.imageDataUrl);
    } catch (e) {
      setBusy(null);
      toastError(e, 'Textigenkänningen misslyckades');
    }
  };

  // --- Notläsning: Claude läser noterna på foton eller PDF:er ---
  const failNotes = (e: unknown, prefix: string) => {
    setBusy(null);
    setNotesError(`${prefix}: ${e instanceof Error ? e.message : String(e)}`);
  };

  const readNotes = async (sources: SheetSource[], title?: string) => {
    const ctrl = new AbortController();
    const show = (message: string) => setBusy({ message, cancel: () => ctrl.abort(), omr: true });
    try {
      show('Läser noterna…');
      const { readSheetMusic } = await loadOmr();
      const { content, cost } = await readSheetMusic(sources, apiKey ?? '', { title, onProgress: show, signal: ctrl.signal });
      setBusy(null);
      setReadingNotes(false);
      setDraft({ content, tags, preview: true });
      navigate('/new');
      toast(`Noterna är inlästa. Det kostade ungefär ${cost.toLocaleString('sv-SE', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} $.`);
    } catch (e) {
      if (ctrl.signal.aborted) setBusy(null);
      else failNotes(e, 'Noterna kunde inte läsas');
    }
  };

  const scanNotes = async () => {
    setNotesError('');
    try {
      const res = await SongListNative.scanDocument({ readText: false });
      if (res.images?.length) await readNotes(res.images.map((dataUrl) => ({ kind: 'image', dataUrl })));
      // En äldre version av appen läser texten i stället för att ge bilderna
      else if (res.pages.length) setNotesError('Skannern gav inga bilder. Appen behöver uppdateras (byggas om i Xcode).');
    } catch (e) {
      if ((e as { code?: string }).code !== 'CANCELLED') failNotes(e, 'Skanningen misslyckades');
    }
  };

  const pickNotes = async (capture: boolean) => {
    setNotesError('');
    const files = await pickFiles({ accept: capture ? 'image/*' : 'application/pdf,image/*', multiple: !capture, capture });
    if (!files.length) return;
    try {
      setBusy({ message: 'Förbereder…', omr: true });
      const sources = await Promise.all(
        files.map(async (f) =>
          f.type === 'application/pdf' || /\.pdf$/i.test(f.name)
            ? { kind: 'pdf' as const, dataUrl: await readFileAsDataUrl(f) }
            : (await loadOmr()).imageFileToSource(f),
        ),
      );
      await readNotes(sources, files.length === 1 && !capture ? titleFromFileName(files[0].name) : undefined);
    } catch (e) {
      failNotes(e, 'Filen kunde inte läsas');
    }
  };

  // Filer som hör till låten ovanför blir fler sidor i den (heads[i] = låtens första post)
  const groupInput = items.map((it) => ({
    fileName: it.fileName,
    isFile: isFileItem(it),
    isText: isTextPage(it),
    joinPrev: it.joinPrev,
  }));
  const joins = joinsPrevious(groupInput);
  const heads = groupHeads(groupInput);
  const groupFiles = (head: number): SongAttachment[] =>
    sortByPage(items.flatMap((it, i) => (heads[i] === head && it.original ? [it.original] : [])));
  const groupSize = (head: number) => heads.filter((h) => h === head).length;
  // Tolkad text: sidorna som hör till låten läggs till efter dess text
  const groupText = (head: number, text: (it: ImportItem) => string = contentFor): string => {
    if (!isTextPage(items[head])) return text(items[head]);
    const rest = items.filter((_, i) => i !== head && heads[i] === head).map((it) => pageBody(text(it)));
    return [text(items[head]).trimEnd(), ...rest.filter(Boolean)].join('\n\n') + '\n';
  };

  // Låtar som redan finns i biblioteket eller tidigare i importen
  const allDuplicates = useMemo(
    () =>
      findDuplicates(
        items.map((it, i) => {
          const content = savedContent(it);
          const meta = parseChordPro(content).meta;
          return {
            title: meta.title?.trim() || titleFromFileName(it.fileName),
            artist: meta.artist ?? '',
            content,
            fileData: it.display === 'file' ? it.original?.dataUrl : undefined,
            // Låtens alla sidor: likadan bara om alla redan finns
            files: isFileItem(it) && !joins[i] ? groupFiles(i).map((f) => f.dataUrl) : undefined,
          };
        }),
        liveSongs(songsRec),
      ),
    [items, songsRec],
  );
  // En sida som hör till låten ovanför är ingen dubblett i sig; låtens första post avgör
  const duplicates = allDuplicates.map((d, i) => (joins[i] ? undefined : d));
  const headActions = items.map((it, i) => {
    const song = duplicates[i]?.song;
    const have = song ? songFiles(song).map((f) => f.dataUrl) : [];
    return duplicateAction(it, duplicates[i], groupFiles(i).some((f) => have.includes(f.dataUrl)));
  });
  const actions = heads.map((h) => headActions[h]);
  const dupCount = duplicates.filter(Boolean).length;
  const toImport = actions.filter((a, i) => a !== 'skip' && !joins[i]).length;
  const joinedCount = joins.filter(Boolean).length;
  // Vad som händer med dubbletterna: samma val för alla (som markeras), och en sammanfattning
  const dupActions = actions.filter((_, i) => duplicates[i]);
  const dupAll = dupActions.length && dupActions.every((a) => a === dupActions[0]) ? dupActions[0] : undefined;
  const dupSummary = (
    [
      ['skip', 'hoppas över'],
      ['add', 'läggs till'],
      ['merge', 'läggs till som sida'],
      ['replace', 'ersätter den som finns'],
    ] as const
  )
    .map(([a, text]) => [dupActions.filter((x) => x === a).length, text] as const)
    .filter(([n]) => n)
    .map(([n, text]) => `${n} ${text}`)
    .join(', ');
  const setAllDuplicates = (action: DuplicateAction) =>
    setItems((cur) => cur.map((x, i) => (duplicates[i] ? { ...x, duplicate: action } : x)));

  const [importing, setImporting] = useState(false);
  // Spärr som slår till direkt: ett dubbeltryck ska inte importera allt två gånger
  const importingRef = useRef(false);
  const importAll = async () => {
    if (importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    const list = items
      .map((it, i) => ({ it, i }))
      .filter(({ i }) => !joins[i] && actions[i] === 'add')
      .map(({ it, i }) => ({
        // Flera sidor: titeln utan sidnummer ("Låt (1)" → "Låt")
        content: groupSize(i) > 1 ? retitle(groupText(i), pieceTitle) : contentFor(it),
        files: isFileItem(it) ? groupFiles(i) : [],
        ...resolveMeta(it, { tags, categoryId }),
      }));
    let songs: Awaited<ReturnType<typeof importSongs>> = [];
    let replaced = 0;
    let merged = 0;
    // Låtar (första posten) som redan är importerade, om något går fel halvvägs
    const done = new Set<number>();
    try {
      songs = await importSongs(list);
      actions.forEach((a, i) => !joins[i] && a === 'add' && done.add(i));
      for (const [i, it] of items.entries()) {
        const found = duplicates[i]?.song;
        if (joins[i] || !found) continue;
        // Som låten är nu: två poster kan ändra samma låt
        const old = useStore.getState().songs[found.id] ?? found;
        const meta = resolveMeta(it, { tags, categoryId });
        const keep = { tags: [...old.tags, ...meta.tags], categoryId: meta.categoryId || old.categoryId };
        // Ersätt: låtens text eller fil byts, taggar läggs till och kategorin behålls om ingen valts
        if (actions[i] === 'replace') {
          const content = groupSize(i) > 1 ? retitle(groupText(i, savedContent), pieceTitle) : savedContent(it);
          await saveSong({ id: old.id, content, files: isFileItem(it) ? groupFiles(i) : [], ...keep });
          replaced++;
        } else if (actions[i] === 'merge') {
          // Fler sidor i låten som finns (inte de som redan är med), i sidordning
          const have = songFiles(old);
          const added = groupFiles(i).filter((f) => !have.some((h) => h.dataUrl === f.dataUrl));
          const title = parseChordPro(savedContent(it)).meta.title ?? titleFromFileName(it.fileName);
          const content = samePieceTitles([old.title, title]) ? retitle(old.content, pieceTitle) : old.content;
          await saveSong({ id: old.id, content, files: sortByPage([...have, ...added]), ...keep });
          merged++;
        }
        done.add(i);
      }
    } catch (e) {
      importingRef.current = false;
      setImporting(false);
      // Det som hann importeras tas bort ur listan, så att det inte importeras igen
      if (done.size) setItems((cur) => cur.filter((x) => !items.some((it, i) => it.id === x.id && done.has(heads[i]))));
      toastError(e, 'Importen misslyckades');
      return;
    }
    importingRef.current = false;
    setImporting(false);
    const skipped = items.length - joinedCount - songs.length - replaced - merged;
    toast(
      [
        songs.length || !replaced ? `${songs.length} ${songs.length === 1 ? 'låt' : 'låtar'} importerade` : '',
        replaced ? `${replaced} ${replaced === 1 ? 'ersatt' : 'ersatta'}` : '',
        merged ? `${merged} fick fler sidor` : '',
        skipped ? `${skipped} hoppades över` : '',
      ]
        .filter(Boolean)
        .join(', '),
    );
    resetQueue();
    if (songs.length === 1 && !replaced && !merged) navigate(`/song/${songs[0].id}`);
    else navigate('/');
  };

  const openInEditor = (it: ImportItem) => {
    // Låten ligger kvar i listan tills den sparas i editorn
    setDraft({
      // Ackord skrivna som grepp skrivs om redan här, så att editorn visar det som sparas
      content: it.display === 'file' ? contentFor(it) : shapesToSounding(contentFor(it)),
      imageDataUrl: it.display === 'file' ? undefined : it.imageDataUrl,
      attachment: it.display === 'file' ? it.original : undefined,
      importItemId: it.id,
      ...resolveMeta(it, { tags, categoryId }),
    });
    navigate('/new');
  };

  const nativeScanner = canUseDocumentScanner();

  return (
    <div className="screen">
      <Header title="Importera" />
      <div className="content narrow" ref={scrollRef}>
        <div className="import-page">
          <div className="toggle-row choice-row import-mode">
            <div>
              <div>PDF och bilder</div>
              <div className="muted small-text">Behåll som fil passar t.ex. noter. Du kan ändra per fil i listan.</div>
            </div>
            <Segmented
              value={keepOriginals ? 'file' : 'chordpro'}
              onChange={(v) => {
                importPrefs.keepOriginals = v === 'file';
                setKeepOriginals(v === 'file');
              }}
              options={[
                { value: 'file', label: 'Behåll som fil' },
                { value: 'chordpro', label: 'Tolka text och ackord' },
              ]}
            />
          </div>

          <div className="import-actions">
            <button className="big-action" onClick={chooseFiles}>
              <FileUp size={22} />
              <b>Välj filer</b>
              <span>ChordPro, textfiler, PDF, bilder eller en zip-fil med flera.</span>
            </button>
            <button className="big-action" onClick={() => setChoosingPhoto(true)}>
              <Camera size={22} />
              <b>Välj foto</b>
              <span>Fotografera ett papper eller välj en bild med text och ackord – texten tolkas direkt på enheten.</span>
            </button>
            <button className="big-action" onClick={() => setPasting(true)}>
              <ClipboardPaste size={22} />
              <b>Klistra in text</b>
              <span>Från en webbsida, ett dokument eller ett mejl.</span>
            </button>
            <button
              className="big-action"
              onClick={() => {
                setNotesError('');
                setReadingNotes(true);
              }}
            >
              <FileMusic size={22} />
              <b>
                Läs in noter <span className="badge review beta">Beta</span>
              </b>
              <span>Fotografera noter, även flerstämmiga, och få dem som noter som går att transponera och spela upp.</span>
            </button>
          </div>

          {choosingPhoto && (
            <Sheet title="Välj foto" onClose={() => setChoosingPhoto(false)}>
              <div className="notes-actions">
                <button
                  className="btn primary"
                  onClick={() => {
                    setChoosingPhoto(false);
                    void (nativeScanner ? scanWithCamera() : scanImage(true));
                  }}
                >
                  <Camera size={18} /> Kameran
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    setChoosingPhoto(false);
                    void scanImage(false);
                  }}
                >
                  <ImageIcon size={18} /> Bildbiblioteket
                </button>
              </div>
              <p className="muted small-text" style={{ marginBottom: 0 }}>
                {nativeScanner
                  ? 'Kameran hittar papperets kanter och rätar upp det. '
                  : ''}
                Ett eller flera foton eller skärmbilder med text och ackord. Texten tolkas direkt på enheten. Ett foto öppnas i editorn; flera hamnar i importlistan som samma låt, och där kan du dela upp dem i flera låtar.
              </p>
            </Sheet>
          )}

          {readingNotes && (
            <Sheet
              title={
                <>
                  Läs in noter <span className="badge review beta">Beta</span>
                </>
              }
              onClose={() => {
                // Att stänga rutan avbryter läsningen
                busy?.cancel?.();
                setReadingNotes(false);
              }}
              footer={
                // Knapparna står fast nederst, så att de syns även när texten är stor
                apiKey &&
                !busy?.omr && (
                  <div className="notes-actions">
                    <button className="btn primary" onClick={nativeScanner ? scanNotes : () => void pickNotes(true)}>
                      <Camera size={18} /> Fotografera
                    </button>
                    <button className="btn" onClick={() => void pickNotes(false)}>
                      <ImageIcon size={18} /> Välj bilder eller PDF
                    </button>
                  </div>
                )
              }
            >
              {busy?.omr ? (
                <div className="notes-busy">
                  <Loader2 size={28} className="spin" aria-hidden />
                  <b>{busy.message}</b>
                  <p className="muted small-text">
                    Claude läser noterna. Det tar oftast en till ett par minuter, längre för flera sidor eller många stämmor.
                    Låt appen vara öppen så länge.
                  </p>
                  {busy.cancel && (
                    <button className="btn small" onClick={busy.cancel}>
                      Avbryt
                    </button>
                  )}
                </div>
              ) : apiKey ? (
                <>
                  <ol className="notes-steps">
                    <li>
                      <b>Fotografera notbladet</b>
                      {nativeScanner && ' (kameran hittar papperets kanter och rätar upp det)'} eller{' '}
                      <b>välj bilder eller en PDF</b> som du redan har. Flera sidor av samma låt kan läsas på en gång.
                    </li>
                    <li>
                      <b>Claude läser noterna</b>, oftast på en till ett par minuter. Kräver internet.
                    </li>
                    <li>
                      <b>Kontrollera i editorn</b>: lyssna, rätta om något blev fel och spara låten. Sedan kan den
                      transponeras som vanligt.
                    </li>
                  </ol>
                  {notesError && <p className="notes-error">{notesError}</p>}
                </>
              ) : (
                <>
                  <p style={{ marginTop: 0 }}>
                    Noterna läses av Claude från Anthropic. För det behövs en API-nyckel, som du lägger in under Inställningar ›
                    Notläsning.
                  </p>
                  <button className="btn primary" onClick={() => navigate('/settings')}>
                    Till inställningarna
                  </button>
                </>
              )}
            </Sheet>
          )}

          {/* Notläsningen visas i sin egen ruta */}
          {busy && !busy.omr && (
            <div className="card">
              <b>{busy.message}</b>
              {busy.progress !== undefined && (
                <div className="progress">
                  <div style={{ width: `${Math.round(busy.progress * 100)}%` }} />
                </div>
              )}
              {!nativeScanner && (
                <p className="muted small-text" style={{ marginBottom: 0 }}>
                  Första gången laddas språkdata för textigenkänning ner (några MB).
                </p>
              )}
              {busy.cancel && (
                <div className="btn-row" style={{ marginTop: 8 }}>
                  <button className="btn small" onClick={busy.cancel}>
                    Avbryt
                  </button>
                </div>
              )}
            </div>
          )}

          {items.length > 0 && (
            <>
              <div className="section-title">Att importera ({items.length})</div>

              <div className="card">
                <h2 style={{ marginBottom: 4 }}>För alla låtar</h2>
                <p className="muted small-text" style={{ marginTop: 0 }}>
                  Gäller alla låtar nedan. Du kan välja en annan kategori och ändra taggarna på varje låt.
                </p>
                <div className="grid-2">
                  <label className="field">
                    <span>Kategori</span>
                    <CategorySelect value={categoryId} onChange={setCategoryId} />
                  </label>
                  <div className="field">
                    <span>Taggar</span>
                    <TagInput value={tags} onChange={setTags} suggestions={tagSuggestions} />
                  </div>
                </div>
              </div>

              {dupCount > 0 && (
                <div className="card dup-summary">
                  <div>
                    <b>
                      {dupCount} {dupCount === 1 ? 'låt finns' : 'låtar finns'} redan
                    </b>
                    {/* Hur det blir just nu, så att det syns när valet ändras */}
                    <div className="small-text">{dupSummary}</div>
                    <div className="muted small-text">Du kan välja för varje låt nedan.</div>
                  </div>
                  <div className="btn-row">
                    <button
                      className={`btn small${dupAll === 'skip' ? ' active' : ''}`}
                      aria-pressed={dupAll === 'skip'}
                      onClick={() => {
                        setAllDuplicates('skip');
                        toast(`${dupCount} ${dupCount === 1 ? 'låt hoppas' : 'låtar hoppas'} över`);
                      }}
                    >
                      {dupAll === 'skip' && <Check size={15} />} Hoppa över alla
                    </button>
                    <button
                      className={`btn small${dupAll === 'add' ? ' active' : ''}`}
                      aria-pressed={dupAll === 'add'}
                      onClick={() => {
                        setAllDuplicates('add');
                        toast(`${dupCount} ${dupCount === 1 ? 'låt läggs' : 'låtar läggs'} till`);
                      }}
                    >
                      {dupAll === 'add' && <Check size={15} />} Lägg till alla
                    </button>
                  </div>
                </div>
              )}

              {joinedCount > 0 && (
                <div className="tip small-text">
                  {items.length} filer blir {items.length - joinedCount} {items.length - joinedCount === 1 ? 'låt' : 'låtar'}: filer
                  med "Samma låt som ovanför" läggs till som fler sidor. Du kan ändra för varje fil nedan.
                </div>
              )}

              {items.map((it, i) => (
                <ImportItemCard
                  key={it.id}
                  item={it}
                  duplicate={duplicates[i]}
                  action={actions[i]}
                  join={
                    i > 0 &&
                    ((isFileItem(it) && isFileItem(items[i - 1])) || (isTextPage(it) && isTextPage(items[i - 1])))
                      ? { joined: joins[i], onChange: (v) => setItems((cur) => cur.map((x) => (x.id === it.id ? { ...x, joinPrev: v } : x))) }
                      : undefined
                  }
                  pages={joins[i] ? 0 : groupSize(i)}
                  onChange={(next) => setItems((cur) => cur.map((x) => (x.id === it.id ? next : x)))}
                  onPatch={(patch) => setItems((cur) => cur.map((x) => (x.id === it.id ? { ...x, ...patch } : x)))}
                  onRemove={() =>
                    setItems((cur) => {
                      const at = cur.findIndex((x) => x.id === it.id);
                      // Posten under hörde ihop med den här, inte med den ovanför: förvalet gäller igen
                      return cur.filter((x) => x.id !== it.id).map((x, k) => (k === at ? { ...x, joinPrev: undefined } : x));
                    })
                  }
                  onEdit={() => openInEditor(it)}
                  commonCategoryName={categoryName(categoriesRec, categoryId)}
                  commonTags={tags}
                  tagSuggestions={tagSuggestions}
                />
              ))}

              <div className="card">
                <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn" onClick={() => setItems([])}>
                    Rensa
                  </button>
                  <button className="btn primary" disabled={importing || !toImport} onClick={importAll}>
                    Importera {toImport} {toImport === 1 ? 'låt' : 'låtar'}
                  </button>
                </div>
              </div>
            </>
          )}

          {items.length === 0 && !busy && (
            <div className="tip small-text">
              <b>
                <Lightbulb size={16} /> Tips
              </b>
              <p style={{ margin: '6px 0 0' }}>
                Textfiler där ackorden står på raden ovanför texten konverteras automatiskt till ChordPro. Om filen
                skrevs i ett typsnitt utan fast teckenbredd (t.ex. Arial i Word) försöker appen känna igen typsnittet,
                så att ackorden hamnar där de syntes i originalet – inte efter antal mellanslag. Blev det fel kan du
                välja ett annat typsnitt för filen i listan.
              </p>
            </div>
          )}
        </div>
      </div>

      <SharedSetlistSheet />

      {pasting && (
        <Sheet
          title="Klistra in text"
          onClose={() => setPasting(false)}
          footer={
            <>
              <button className="btn" onClick={() => setPasting(false)}>
                Avbryt
              </button>
              <button
                className="btn primary"
                disabled={!pasteText.trim()}
                onClick={() => {
                  addRaw('Inklistrad text', pasteText);
                  setPasteText('');
                  setPasting(false);
                }}
              >
                Lägg till
              </button>
            </>
          }
        >
          <textarea
            className="textarea"
            style={{ fontFamily: 'var(--mono)', minHeight: '45vh' }}
            value={pasteText}
            autoFocus
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={'Klistra in ChordPro eller text med ackord ovanför raderna'}
          />
        </Sheet>
      )}
    </div>
  );
}

function ImportItemCard({
  item,
  duplicate,
  action,
  onChange,
  onPatch,
  onRemove,
  onEdit,
  commonCategoryName,
  commonTags,
  tagSuggestions,
  join,
  pages,
}: {
  item: ImportItem;
  duplicate?: Duplicate;
  action: DuplicateAction;
  /** Filen kan höra till låten ovanför */
  join?: { joined: boolean; onChange: (v: boolean) => void };
  /** Antal filer i låten (den här och de som hör till den); 0 om den hör till låten ovanför */
  pages: number;
  onChange: (i: ImportItem) => void;
  /** Ändrar bara de angivna fälten i den aktuella versionen (för resultat som kommer senare) */
  onPatch: (patch: Partial<ImportItem>) => void;
  onRemove: () => void;
  onEdit: () => void;
  commonCategoryName?: string;
  /** Taggarna som valts för alla låtar */
  commonTags: string[];
  tagSuggestions: string[];
}) {
  const [open, setOpen] = useState(false);
  const [showTags, setShowTags] = useState(false);
  const [bigPreview, setBigPreview] = useState(false);
  const [interpreting, setInterpreting] = useState('');
  const notation = useStore((s) => s.settings.notation);
  // Som den blir efter importen (ackord skrivna som grepp skrivs om)
  const content = useMemo(() => savedContent(item), [item]);
  const parsed = useMemo(() => parseChordPro(content), [content]);
  const asFile = item.display === 'file';
  // Låtens egna taggar, utom de som redan gäller för alla
  const ownTags = (item.tags ?? []).filter((t) => !commonTags.includes(t));
  // De gemensamma taggarna som låten får (några kan vara bortvalda på just den här låten)
  const keptCommon = commonTags.filter((t) => !item.skipTags?.includes(t));
  const tagCount = keptCommon.length + ownTags.length;
  const setOwnTags = (t: string[]) => {
    // En bortvald gemensam tagg som läggs till igen gäller som förut
    const back = t.filter((x) => commonTags.includes(x));
    const skip = item.skipTags?.filter((x) => !back.includes(x));
    onChange({ ...item, tags: t.filter((x) => !commonTags.includes(x)), skipTags: skip?.length ? skip : undefined });
  };

  const setDisplay = async (display: 'chordpro' | 'file') => {
    if (display === 'file' || item.interpreted || !item.original) {
      onChange({ ...item, display });
      return;
    }
    // Filen har inte tolkats än: gör det nu
    try {
      setInterpreting('Tolkar…');
      const file = await attachmentToFile(item.original);
      const res = await interpretFile(file, item.original.kind, (m) => setInterpreting(m));
      // Bara tolkningens fält: annat som ändrats medan tolkningen pågick ska vara kvar
      onPatch({ raw: res.raw, imageDataUrl: res.imageDataUrl, interpreted: true, display: 'chordpro' });
    } catch (e) {
      // Noter har ett eget meddelande; annars fanns inget att tolka
      toast(e instanceof Error && /noter/.test(e.message) ? e.message : 'Hittade ingen text och inga ackord att tolka i filen', { error: true });
    } finally {
      setInterpreting('');
    }
  };

  const actions = (
    <>
      <span style={{ flex: 1 }} />
      <button className="btn small" onClick={onEdit}>
        <Pencil size={15} /> Öppna i editor
      </button>
      <button className="btn small" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />} Förhandsvisa
      </button>
    </>
  );

  return (
    <div className={`import-item${action === 'skip' ? ' skipped' : ''}${join?.joined ? ' joined' : ''}`} data-import={item.id}>
      <div className="head">
        {item.previewDataUrl && (
          <button className="import-thumb" onClick={() => setBigPreview(true)} aria-label="Visa filen större">
            <img src={item.previewDataUrl} alt="" />
          </button>
        )}
        <div className="main">
          <div style={{ fontWeight: 600 }}>{(asFile && !item.edited && !item.fileContent ? null : parsed.meta.title) || titleFromFileName(item.fileName)}</div>
          <div className="muted small-text">
            {parsed.meta.artist ? parsed.meta.artist + ' · ' : ''}
            {item.fileName}
          </div>
        </div>
        {item.origin && (
          <span className="badge review" title="Tolkat automatiskt – granska innan du importerar">
            {item.origin === 'pdf' ? 'PDF' : 'Bild'}
          </span>
        )}
        <span className="badge">
          {join?.joined ? 'Sida' : asFile ? (pages > 1 ? `${pages} filer` : 'Fil') : item.kind === 'chordpro' ? 'ChordPro' : 'Text'}
        </span>
        <button className="btn ghost icon" aria-label="Ta bort" onClick={onRemove}>
          <X size={18} />
        </button>
      </div>
      {join && (
        <div className="opts toggle-row join-row">
          <span className="small-text">Samma låt som ovanför (läggs till som en sida till)</span>
          <Switch label="Samma låt som ovanför" checked={join.joined} onChange={join.onChange} />
        </div>
      )}
      {duplicate && (
        <div className="opts dup-row">
          <div className="small-text">
            <b>{duplicate.song ? 'Finns redan' : 'Finns redan i importen'}</b>
            {duplicate.identical ? ', likadan' : ''}: {duplicate.title}
            {duplicate.song?.artist ? ` – ${duplicate.song.artist}` : ''}
            {duplicate.otherPage && <div className="muted">Kan vara en annan sida av samma noter.</div>}
            {pages > 1 && <div className="muted">Gäller alla {pages} filer i låten.</div>}
          </div>
          <Segmented
            value={action}
            onChange={(v) => onChange({ ...item, duplicate: v })}
            options={[
              { value: 'add', label: 'Lägg till' },
              { value: 'skip', label: 'Hoppa över' },
              ...(canMerge(item, duplicate) ? [{ value: 'merge' as const, label: 'Lägg till som sida' }] : []),
              ...(duplicate.song ? [{ value: 'replace' as const, label: 'Ersätt' }] : []),
            ]}
          />
        </div>
      )}
      {/* En sida i låten ovanför: kategori, taggar och visning följer den låten */}
      {!join?.joined && (
      <>
      {item.original && (
        <div className="opts">
          <Segmented
            value={item.display ?? 'chordpro'}
            onChange={(v) => void setDisplay(v)}
            options={[
              { value: 'file', label: item.original.kind === 'pdf' ? 'Originalfil (PDF)' : 'Originalfil (bild)' },
              { value: 'chordpro', label: 'Text och ackord' },
            ]}
          />
          {interpreting && <span className="muted small-text">{interpreting}</span>}
        </div>
      )}
      <div className="opts">
        {item.kind === 'text' && !asFile && (
          <label className="small-text" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            Originalets typsnitt
            <select className="select" value={item.font} onChange={(e) => onChange({ ...item, font: e.target.value as SourceFont })}>
              {SOURCE_FONTS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {!asFile && (
        <label className="small-text" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          Format
          <select
            className="select"
            value={item.kind}
            onChange={(e) => onChange({ ...item, kind: e.target.value as ImportItem['kind'] })}
          >
            <option value="text">Ackord ovanför text</option>
            <option value="chordpro">ChordPro</option>
          </select>
        </label>
        )}
        <label className="small-text" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          Kategori
          <CategorySelect
            value={item.categoryId ?? SAME_AS_ALL}
            onChange={(v) => onChange({ ...item, categoryId: v === SAME_AS_ALL ? undefined : v })}
            sameAsAllLabel={`Som för alla${commonCategoryName ? ` (${commonCategoryName})` : ''}`}
          />
        </label>
        <button className={`btn small${showTags || tagCount ? ' active' : ''}`} onClick={() => setShowTags((v) => !v)}>
          Taggar{tagCount ? ` (${tagCount})` : ''}
        </button>
        {!showTags && actions}
      </div>
      {showTags && (
        <>
          <div className="opts" style={{ display: 'block' }}>
            <TagInput
              value={ownTags}
              fixed={keptCommon}
              onRemoveFixed={(t) => onChange({ ...item, skipTags: [...(item.skipTags ?? []), t] })}
              onChange={setOwnTags}
              suggestions={tagSuggestions}
            />
          </div>
          {/* Knapparna står alltid närmast förhandsvisningen */}
          <div className="opts">{actions}</div>
        </>
      )}
      </>
      )}
      {bigPreview && item.previewDataUrl && (
        <Sheet title={item.fileName} onClose={() => setBigPreview(false)}>
          <img className="import-big-preview" src={item.previewDataUrl} alt={item.fileName} />
          {item.original?.kind === 'pdf' && <p className="muted small-text">Första sidan av PDF:en.</p>}
        </Sheet>
      )}
      {open && asFile && item.previewDataUrl && (
        <div className="import-preview">
          <img className="import-big-preview" src={item.previewDataUrl} alt={item.fileName} />
        </div>
      )}
      {open && !asFile && (
        <div className="import-preview">
          <SongRenderer
            song={parsed}
            opts={{
              transpose: 0,
              notation,
              showChords: true,
              fontSize: 16,
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * En delad setlista från någon annan med SongList: visar vad som läggs till och importerar.
 * Har man redan setlistan (en tidigare fil från samma setlista) kan den uppdateras i stället.
 */
function SharedSetlistSheet() {
  const navigate = useNavigate();
  const shared = useIncomingShare((s) => s.shared);
  const setShared = useIncomingShare((s) => s.setShared);
  const songs = useStore((s) => s.songs);
  const setlists = useStore((s) => s.setlists);
  const [busy, setBusy] = useState(false);
  // Avsändarens anteckningar följer med om man inte väljer bort dem (förvalt igen för varje ny fil)
  const [withNotes, setWithNotes] = useState(true);
  useEffect(() => setWithNotes(true), [shared]);
  // Spärr som slår till direkt: ett dubbeltryck ska inte lägga till setlistan två gånger
  const busyRef = useRef(false);
  // Räknas ut när filen kommer, inte om igen medan uppdateringen sparas
  const plan = useMemo(() => {
    const target = shared ? findSharedTarget(shared, setlists) : undefined;
    return shared && target ? planSharedUpdate(shared, target, songs) : null;
  }, [shared]);
  if (!shared) return null;
  const file = withNotes ? shared : withoutAnnotations(shared);
  const notes = hasSharedAnnotations(shared) ? { on: withNotes, set: setWithNotes } : undefined;
  const run = async (action: () => Promise<{ id: string; name: string }>, done: (name: string) => string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const sl = await action();
      setShared(null);
      toast(done(sl.name));
      navigate(`/setlists/${sl.id}`);
    } catch (e) {
      toastError(e, 'Setlistan kunde inte importeras');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const addNew = () => run(() => importSharedSetlist(file, { link: !plan }), (name) => `Setlistan ${name} är tillagd`);
  if (plan) {
    return (
      <SharedUpdateSummary
        shared={shared}
        plan={plan}
        notes={notes}
        busy={busy}
        onClose={() => setShared(null)}
        onAddNew={addNew}
        onUpdate={(choices) => run(() => applySharedUpdate(file, plan, choices), (name) => `Setlistan ${name} är uppdaterad`)}
      />
    );
  }
  return <SharedSetlistSummary shared={shared} songs={songs} notes={notes} busy={busy} onClose={() => setShared(null)} onImport={addNew} />;
}

type NotesChoice = { on: boolean; set: (on: boolean) => void };

/** Välj om avsändarens anteckningar ska följa med in i setlistan */
function NotesChoiceRow({ notes }: { notes: NotesChoice }) {
  return (
    <div className="share-choice">
      <div>
        <div className="title">Avsändarens anteckningar</div>
        <div className="muted small-text">{notes.on ? 'Syns bara i den här setlistan' : 'Hoppas över'}</div>
      </div>
      <Segmented
        value={notes.on ? 'with' : 'without'}
        onChange={(v) => notes.set(v === 'with')}
        options={[
          { value: 'with', label: 'Med' },
          { value: 'without', label: 'Utan' },
        ]}
      />
    </div>
  );
}

const dateTime = (ms: number) =>
  new Date(ms).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** En ny version av en setlista man redan har: vad som ändras, och val där båda har ändrat. */
function SharedUpdateSummary({
  shared,
  plan,
  notes,
  busy,
  onClose,
  onAddNew,
  onUpdate,
}: {
  shared: SharedSetlist;
  plan: UpdatePlan;
  notes?: NotesChoice;
  busy: boolean;
  onClose: () => void;
  onAddNew: () => void;
  onUpdate: (choices: UpdateChoices) => void;
}) {
  const [choices, setChoices] = useState<UpdateChoices>(() => defaultChoices(plan));
  const count = (c: string) => plan.songs.filter((s) => s.change === c).length;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const theirs = count('theirs');
  const added = count('new');
  const mine = count('mine');
  const conflicts = plan.songs.filter((s) => s.change === 'conflict');
  const lines = [
    theirs > 0 && `${n(theirs, 'låt har', 'låtar har')} ändrats och uppdateras.`,
    added > 0 && `${n(added, 'ny låt', 'nya låtar')} läggs till i ditt bibliotek.`,
    mine > 0 && `${n(mine, 'låt', 'låtar')} har du ändrat själv. ${mine === 1 ? 'Den' : 'De'} behålls.`,
    plan.order === 'theirs' && 'Ordningen i setlistan uppdateras.',
    plan.order === 'mine' && 'Ordningen i setlistan har du ändrat själv. Den behålls.',
    plan.order !== 'mine' && plan.removed > 0 &&
      `${n(plan.removed, 'låt', 'låtar')} tas bort ur setlistan${plan.order === 'conflict' ? ' om avsändarens ordning gäller' : ''}. ${plan.removed === 1 ? 'Den' : 'De'} finns kvar i ditt bibliotek.`,
  ].filter(Boolean) as string[];
  const nothing = !theirs && !added && !conflicts.length && plan.order !== 'theirs' && plan.order !== 'conflict' && !plan.name;
  const choice = (label: string, value: Side, onChange: (v: Side) => void, sub?: string) => (
    <div className="share-choice" key={label}>
      <div>
        <div className="title">{label}</div>
        {sub && <div className="muted small-text">{sub}</div>}
      </div>
      <Segmented
        value={value}
        onChange={onChange}
        options={[
          { value: 'mine', label: 'Min' },
          { value: 'theirs', label: 'Avsändarens' },
        ]}
      />
    </div>
  );
  const sentAt = shared.setlist.sentAt;
  const receivedAt = plan.target.share?.receivedAt;
  return (
    <Sheet
      title="Uppdatera setlista"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Avbryt
          </button>
          <button className="btn" disabled={busy} onClick={onAddNew}>
            Lägg till som ny
          </button>
          <button className="btn primary" disabled={busy} onClick={() => onUpdate(choices)}>
            {busy ? 'Sparar…' : 'Uppdatera'}
          </button>
        </>
      }
    >
      <h2 style={{ margin: '0 0 2px' }}>{plan.target.name}</h2>
      <p style={{ marginTop: 6 }}>Du har redan den här setlistan. Vill du uppdatera den med ändringarna i filen?</p>
      {plan.older && sentAt && receivedAt && (
        <div className="share-warn">
          Filen är äldre än den du tog emot senast. Den skickades {dateTime(sentAt)}, den senaste {dateTime(receivedAt)}. Om du
          uppdaterar kan nyare ändringar skrivas över.
        </div>
      )}
      {nothing ? (
        <p className="muted">Inga ändringar i låtarna eller ordningen.</p>
      ) : (
        lines.length > 0 && (
          <ul className="share-changes">
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )
      )}
      {(conflicts.length > 0 || plan.order === 'conflict' || plan.name) && (
        <>
          <h3 className="share-choices-head">Välj vad som ska gälla</h3>
          <p className="muted small-text" style={{ marginTop: 0 }}>
            {plan.name && !conflicts.length && plan.order !== 'conflict'
              ? 'Setlistan har olika namn hos dig och avsändaren.'
              : 'Det här har ändrats både hos dig och hos avsändaren.'}
          </p>
          <div className="share-choices">
            {plan.name &&
              choice('Namn', choices.name, (v) => setChoices({ ...choices, name: v }), `Ditt: ${plan.name.mine} · Avsändarens: ${plan.name.theirs}`)}
            {plan.order === 'conflict' &&
              choice('Ordningen i setlistan', choices.order, (v) => setChoices({ ...choices, order: v }), 'Låtarna, mellanpunkterna och tonarterna')}
            {conflicts.map((s) =>
              choice(s.title, choices.songs[s.key] ?? 'theirs', (v) => setChoices({ ...choices, songs: { ...choices.songs, [s.key]: v } })),
            )}
          </div>
        </>
      )}
      {notes && (
        <div className="share-choices" style={{ marginTop: 12 }}>
          <NotesChoiceRow notes={notes} />
        </div>
      )}
    </Sheet>
  );
}

function SharedSetlistSummary({
  shared,
  songs,
  notes,
  busy,
  onClose,
  onImport,
}: {
  shared: SharedSetlist;
  songs: Record<string, Song>;
  notes?: NotesChoice;
  busy: boolean;
  onClose: () => void;
  onImport: () => void;
}) {
  const have = useMemo(() => existingSongs(shared, songs).size, [shared, songs]);
  const total = shared.songs.length;
  const added = total - have;
  return (
    <Sheet
      title="Importera setlista"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Avbryt
          </button>
          <button className="btn primary" disabled={busy} onClick={onImport}>
            {busy ? 'Importerar…' : 'Importera'}
          </button>
        </>
      }
    >
      <h2 style={{ margin: '0 0 2px' }}>{shared.setlist.name}</h2>
      {shared.setlist.date && <div className="muted small-text">{formatDate(shared.setlist.date)}</div>}
      <p>
        {total} {total === 1 ? 'låt' : 'låtar'}
        {have > 0 ? `, varav ${have} redan finns och används som de är` : ''}.
        {added > 0 ? ` ${added} läggs till i ditt bibliotek.` : ''}
      </p>
      {notes && (
        <div className="share-choices" style={{ marginBottom: 12 }}>
          <NotesChoiceRow notes={notes} />
        </div>
      )}
      <div className="list small-text">
        {shared.songs.map((s) => (
          <div className="list-item" key={s.id}>
            <div className="main">
              <div className="title">{s.title}</div>
              {s.artist && <div className="sub">{s.artist}</div>}
            </div>
          </div>
        ))}
      </div>
    </Sheet>
  );
}
