// Välj en setlista att lägga låtar i: setlistorna i sina mappar, som på setlistsidan, och en
// sökruta när de är många.

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, Plus, Search } from 'lucide-react';
import type { Setlist, Song } from '../lib/model';
import { normalizeForSearch } from '../lib/search';
import { liveFolders, liveSetlists, useStore } from '../store/useStore';
import { formatDate } from '../pages/SetlistsPage';

/** Ihopfällda mappar (mappens id, '' = Utan mapp), samma på setlistsidan och här, under sessionen */
export const collapsedFolders = new Set<string>();

/** Som på setlistsidan: senaste datum först, sedan senast ändrad. */
export function sortSetlists(list: Setlist[]): Setlist[] {
  return [...list].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.updatedAt - a.updatedAt);
}

/** Visas sökrutan (annars får alla plats utan att man behöver leta) */
const SEARCH_FROM = 6;

export function SetlistPicker({ songIds, onPick }: { songIds: string[]; onPick: (setlist: Setlist) => void }) {
  const setlistsRec = useStore((s) => s.setlists);
  const foldersRec = useStore((s) => s.folders);
  const songs = useStore((s) => s.songs);
  const [query, setQuery] = useState('');
  const [, rerender] = useState(0);

  const all = useMemo(() => sortSetlists(liveSetlists(setlistsRec)), [setlistsRec]);
  const folders = useMemo(() => liveFolders(foldersRec), [foldersRec]);
  const q = normalizeForSearch(query).trim();
  const groups = useMemo(() => {
    const terms = q.split(/\s+/).filter(Boolean);
    // Setlistor vars mapp saknas hamnar under Utan mapp
    const folderOf = (sl: Setlist) => (sl.folderId && foldersRec[sl.folderId] && !foldersRec[sl.folderId].deletedAt ? sl.folderId : '');
    const matches = (sl: Setlist) => {
      if (!terms.length) return true;
      const text = normalizeForSearch(`${sl.name} ${foldersRec[folderOf(sl)]?.name ?? ''} ${sl.date ? formatDate(sl.date) : ''}`);
      return terms.every((t) => text.includes(t));
    };
    const byFolder = new Map<string, Setlist[]>();
    for (const sl of all) {
      if (!matches(sl)) continue;
      const key = folderOf(sl);
      byFolder.set(key, [...(byFolder.get(key) ?? []), sl]);
    }
    return [...folders.map((f) => ({ id: f.id, name: f.name })), { id: '', name: '' }]
      .map((g) => ({ ...g, list: byFolder.get(g.id) ?? [] }))
      .filter((g) => g.list.length);
  }, [all, folders, foldersRec, q]);

  if (!all.length) return null;
  const toggle = (id: string) => {
    if (collapsedFolders.has(id)) collapsedFolders.delete(id);
    else collapsedFolders.add(id);
    rerender((n) => n + 1);
  };
  const searching = q.length > 0;

  return (
    <div style={{ marginBottom: 16 }}>
      {all.length >= SEARCH_FROM && (
        <div className="search-input" style={{ marginBottom: 10 }}>
          <Search size={18} />
          <input className="input" type="search" placeholder="Sök setlista" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      )}
      {groups.map((g) => {
        // Under en sökning visas alla träffar, även i ihopfällda mappar
        const open = searching || !collapsedFolders.has(g.id);
        return (
          <div className="folder" key={g.id || 'utan'}>
            {folders.length > 0 && (
              <div className="folder-head">
                <button className="folder-toggle" onClick={() => toggle(g.id)} aria-expanded={open} disabled={searching}>
                  {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  {g.id ? <Folder size={18} /> : null}
                  <span className={`folder-name${g.id ? '' : ' muted'}`}>{g.id ? g.name : 'Utan mapp'}</span>
                  <span className="muted small-text">{g.list.length}</span>
                </button>
              </div>
            )}
            {open && (
              <div className="list">
                {g.list.map((sl) => (
                  <PickRow key={sl.id} setlist={sl} songs={songs} songIds={songIds} onPick={onPick} />
                ))}
              </div>
            )}
          </div>
        );
      })}
      {!groups.length && <p className="muted">Inga setlistor hittades.</p>}
    </div>
  );
}

function PickRow({
  setlist: sl,
  songs,
  songIds,
  onPick,
}: {
  setlist: Setlist;
  songs: Record<string, Song>;
  songIds: string[];
  onPick: (setlist: Setlist) => void;
}) {
  const count = sl.items.filter((i) => songs[i.songId] && !songs[i.songId].deletedAt).length;
  const have = new Set(sl.items.map((i) => i.songId));
  const already = songIds.filter((id) => have.has(id)).length;
  const alreadyText = !already
    ? ''
    : songIds.length === 1
      ? 'finns redan med'
      : already === songIds.length
        ? 'alla finns redan med'
        : `${already} finns redan med`;
  return (
    <div className="list-item" role="button" onClick={() => onPick(sl)}>
      <div className="main">
        <div className="title">{sl.name}</div>
        <div className="sub">
          {[sl.date ? formatDate(sl.date) : '', `${count} ${count === 1 ? 'låt' : 'låtar'}`, alreadyText].filter(Boolean).join(' · ')}
        </div>
      </div>
      <Plus size={18} />
    </div>
  );
}
