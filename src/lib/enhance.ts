/**
 * Skarpare bild av en fil (t.ex. ett foto av noter): som en skanner. Papperet blir vitt även
 * där ljuset är ojämnt, noterna blir svarta och kanterna skärps. Skuggor vid kanten (t.ex. ett
 * mörkt hörn utanför papperet) och svaga gråa märken (t.ex. text som lyser igenom från
 * baksidan) blir vita. Resultatet är i gråskala.
 */

/** Hur mörkt (andel av papperets ljushet) som blir helt svart, och hur ljust som blir vitt */
const BLACK = 0.35;
const WHITE = 0.88;
/** Skärpning: hur mycket skillnaden mot grannpixlarna förstärks */
const SHARPEN = 0.8;

/**
 * Gör om RGBA-pixlarna (som i ImageData) på plats.
 */
export function enhancePixels(data: Uint8ClampedArray, w: number, h: number) {
  const n = w * h;
  const gray = new Uint8ClampedArray(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

  // Papperets ljushet i rutor: den ljusaste pixeln i varje ruta, spridd till grannrutorna (så
  // att en ruta som är helt täckt av t.ex. en tjock balk får papperet runt omkring) och utjämnad
  const block = Math.max(8, Math.round(Math.max(w, h) / 96));
  const gw = Math.ceil(w / block);
  const gh = Math.ceil(h / block);
  let grid: Float32Array = new Float32Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const row = ((y / block) | 0) * gw;
    for (let x = 0; x < w; x++) {
      const g = gray[y * w + x];
      const k = row + ((x / block) | 0);
      if (g > grid[k]) grid[k] = g;
    }
  }
  grid = neighbours(grid, gw, gh, Math.max);
  grid = neighbours(grid, gw, gh, mean);
  grid = neighbours(grid, gw, gh, mean);

  // Varje pixel i förhållande till papperet bakom den (papperet blir 255)
  for (let y = 0; y < h; y++) {
    const gy = Math.min(gh - 1, Math.max(0, y / block - 0.5));
    const y0 = gy | 0;
    const y1 = Math.min(gh - 1, y0 + 1);
    const fy = gy - y0;
    for (let x = 0; x < w; x++) {
      const gx = Math.min(gw - 1, Math.max(0, x / block - 0.5));
      const x0 = gx | 0;
      const x1 = Math.min(gw - 1, x0 + 1);
      const fx = gx - x0;
      const top = grid[y0 * gw + x0] * (1 - fx) + grid[y0 * gw + x1] * fx;
      const bottom = grid[y1 * gw + x0] * (1 - fx) + grid[y1 * gw + x1] * fx;
      const bg = top * (1 - fy) + bottom * fy;
      const i = y * w + x;
      gray[i] = (gray[i] / Math.max(bg, 1)) * 255;
    }
  }

  // Skärpa (mot medelvärdet av de 3×3 närmaste) och kontrast: mörkt blir svart, ljust vitt
  const lo = BLACK * 255;
  const scale = 255 / ((WHITE - BLACK) * 255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = gray[i];
      if (x > 0 && y > 0 && x < w - 1 && y < h - 1) {
        const m =
          (gray[i - w - 1] + gray[i - w] + gray[i - w + 1] + gray[i - 1] + v + gray[i + 1] + gray[i + w - 1] + gray[i + w] + gray[i + w + 1]) / 9;
        v += SHARPEN * (v - m);
      }
      const out = (v - lo) * scale;
      const p = i * 4;
      data[p] = data[p + 1] = data[p + 2] = out;
      data[p + 3] = 255;
    }
  }
  clearEdgeShadows(data, w, h);
  clearFaintMarks(data, w, h);
}

/** Så mörkt att det säkert är tryck (noter, text) */
const INK = 96;
/** Ljusare än så räknas som papper */
const PAPER = 250;

/**
 * Grått som inte sitter ihop med något svart blir vitt, t.ex. text som lyser igenom från
 * baksidan eller smuts på papperet. Riktigt tryck har en svart kärna och behåller sina gråa
 * kanter (så att det inte blir taggigt).
 */
export function clearFaintMarks(data: Uint8ClampedArray, w: number, h: number) {
  const keep = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (data[i * 4] < INK) {
      keep[i] = 1;
      stack[n++] = i;
    }
  }
  // Från det svarta ut genom det gråa (även diagonalt)
  while (n) {
    const i = stack[--n];
    const x = i % w;
    const y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const j = yy * w + xx;
        if (!keep[j] && data[j * 4] < PAPER) {
          keep[j] = 1;
          stack[n++] = j;
        }
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (!keep[i] && data[i * 4] < 255) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
  }
}

/** Mörkare än så räknas som svart när skuggor vid kanten letas upp */
const SHADOW_DARK = 160;

/**
 * Svarta fält som når ut till bildens kant och är tjocka (en skugga eller bordet utanför
 * papperet, t.ex. ett hörn) blir vita. Noter, notlinjer och text är tunna och lämnas kvar,
 * även när de når kanten. Tjockleken räknas som ytan delad med fältets längsta sida.
 */
export function clearEdgeShadows(data: Uint8ClampedArray, w: number, h: number) {
  const minThick = Math.max(8, Math.round(Math.min(w, h) / 100));
  const seen = new Uint8Array(w * h);
  const dark = (i: number) => data[i * 4] < SHADOW_DARK;
  const stack = new Int32Array(w * h);
  const fill = (start: number) => {
    // Fältet som start hör till: dess pixlar, yta och utsträckning
    const pixels: number[] = [];
    let n = 0;
    stack[n++] = start;
    seen[start] = 1;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    while (n) {
      const i = stack[--n];
      pixels.push(i);
      const x = i % w;
      const y = (i / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const near = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of near) {
        if (j >= 0 && !seen[j] && dark(j)) {
          seen[j] = 1;
          stack[n++] = j;
        }
      }
    }
    const thick = pixels.length / Math.max(x1 - x0 + 1, y1 - y0 + 1);
    if (thick < minThick) return;
    for (const i of pixels) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
  };
  const edge = (i: number) => {
    if (!seen[i] && dark(i)) fill(i);
  };
  for (let x = 0; x < w; x++) {
    edge(x);
    edge((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    edge(y * w);
    edge(y * w + w - 1);
  }
}

function mean(...v: number[]) {
  let s = 0;
  for (const x of v) s += x;
  return s / v.length;
}

/** Varje ruta får f av sig själv och sina (upp till 8) grannar. */
function neighbours(grid: Float32Array, gw: number, gh: number, f: (...v: number[]) => number): Float32Array {
  const out = new Float32Array(grid.length);
  const v: number[] = [];
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      v.length = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) v.push(grid[yy * gw + xx]);
        }
      }
      out[y * gw + x] = f(...v);
    }
  }
  return out;
}

/** Gör om det som ritats på canvasen. */
export function enhanceCanvas(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  enhancePixels(img.data, canvas.width, canvas.height);
  ctx.putImageData(img, 0, 0);
}

/** Längsta sidan på en bild som görs skarpare (större foton skalas ner, så att det går fort) */
const MAX_SIDE = 3000;

/** En bild (data-URL) som skarpare bild på en canvas. */
export async function enhancedImageCanvas(src: string): Promise<HTMLCanvasElement> {
  const im = new Image();
  im.src = src;
  await im.decode();
  const k = Math.min(1, MAX_SIDE / Math.max(im.naturalWidth, im.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(im.naturalWidth * k));
  canvas.height = Math.max(1, Math.round(im.naturalHeight * k));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(im, 0, 0, canvas.width, canvas.height);
  enhanceCanvas(canvas);
  return canvas;
}
