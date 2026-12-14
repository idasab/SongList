import { useEffect, useRef, useState } from 'react';
import { Hand } from 'lucide-react';
import { Sheet } from './ui';
import { TAP_COUNT, TAP_RESET_MS, tapTempo } from '../lib/metronome';

/**
 * Knacka fram tempot på en stor yta. Tempot visas medan man knackar och sparas med "Använd".
 * Knackningen räknas när fingret når skärmen (inte när det lyfts), så att tempot blir rätt.
 * På en dator går det också att knacka med mellanslag eller Enter.
 */
export function TapTempoSheet({ initial, onDone, onClose }: { initial?: number; onDone: (bpm: number) => void; onClose: () => void }) {
  const taps = useRef<number[]>([]);
  const [bpm, setBpm] = useState<number | undefined>();
  const [count, setCount] = useState(0);
  const [pulse, setPulse] = useState(0);
  const idle = useRef(0);
  useEffect(() => () => window.clearTimeout(idle.current), []);

  const tap = () => {
    const now = performance.now();
    const last = taps.current[taps.current.length - 1];
    // En lång paus börjar om räkningen
    taps.current = last !== undefined && now - last > TAP_RESET_MS ? [now] : [...taps.current, now];
    setCount(taps.current.length);
    setPulse((p) => p + 1);
    const next = tapTempo(taps.current);
    if (next) setBpm(next);
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setCount(0), TAP_RESET_MS);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        e.preventDefault();
        tap();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const shown = bpm ?? initial;
  return (
    <Sheet
      title="Knacka tempot"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Avbryt
          </button>
          <button className="btn primary" disabled={!bpm} onClick={() => bpm && onDone(bpm)}>
            {bpm ? `Använd ${bpm}` : 'Använd'}
          </button>
        </>
      }
    >
      <button
        type="button"
        className="tap-pad"
        aria-label="Knacka här i takt med låten"
        onPointerDown={(e) => {
          e.preventDefault();
          tap();
        }}
      >
        <span key={pulse} className={`tap-ring${pulse ? ' on' : ''}`} />
        <Hand size={28} />
        <span className="tap-bpm">{shown ?? '–'}</span>
        <span className="tap-unit">slag per minut</span>
        <span className="tap-dots" aria-hidden="true">
          {Array.from({ length: TAP_COUNT }, (_, i) => (
            <span key={i} className={i < Math.min(count, TAP_COUNT) ? 'on' : ''} />
          ))}
        </span>
      </button>
      <p className="muted small-text" style={{ marginBottom: 0 }}>
        {count > 0 && count < TAP_COUNT
          ? `Knacka ${TAP_COUNT - count === 1 ? 'en gång' : `${TAP_COUNT - count} gånger`} till.`
          : bpm
            ? 'Tempot räknas från de fyra senaste knackningarna. Efter en paus på två sekunder börjar räkningen om.'
            : 'Knacka på ytan i takt med låten, minst fyra gånger.'}
      </p>
    </Sheet>
  );
}
