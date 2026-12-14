import { forwardRef, useImperativeHandle, useState } from 'react';

export interface MetronomeDialHandle {
  /** Ett slag hörs: beat är slagets nummer i takten, från 0 */
  beat(beat: number): void;
}

/** Hur långt visaren svänger åt varje håll (grader) */
const SWING = 28;

/**
 * Liten urtavla ovanför metronomknappen: en visare som svänger fram och tillbaka och når
 * ytterläget när det klickar, och en prick per slag i takten som fylls i och börjar om.
 * Bara den här ritas om vid varje slag, inte hela låtsidan.
 */
export const MetronomeDial = forwardRef<MetronomeDialHandle, { bpm: number; beats: number; alone?: boolean }>(function MetronomeDial(
  { bpm, beats, alone },
  ref,
) {
  const [state, setState] = useState({ count: 0, beat: -1 });
  useImperativeHandle(ref, () => ({ beat: (beat) => setState((s) => ({ count: s.count + 1, beat })) }), []);

  // Vid varje klick svänger visaren över till andra sidan, och är framme vid nästa klick
  const angle = state.count % 2 ? SWING : -SWING;
  return (
    <div className={`metro-dial${alone ? ' alone' : ''}`} aria-hidden="true">
      <div className="metro-face">
        <span className="metro-mark left" />
        <span className="metro-mark right" />
        <span className="metro-needle" style={{ transform: `rotate(${angle}deg)`, transitionDuration: `${60 / bpm}s` }} />
        <span className="metro-pivot" />
      </div>
      <div className="metro-dots">
        {Array.from({ length: beats }, (_, i) => (
          <span key={i} className={`${i === 0 ? 'first' : ''}${i <= state.beat ? ' on' : ''}`} />
        ))}
      </div>
    </div>
  );
});
