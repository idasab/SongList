import { describe, expect, it } from 'vitest';
import { clearEdgeShadows, clearFaintMarks, enhancePixels } from './enhance';

/** Ett gråaktigt "foto": papper som blir mörkare åt höger, med svarta streck (noter) på. */
function photo(w: number, h: number) {
  const data = new Uint8ClampedArray(w * h * 4);
  const ink = (x: number, y: number) => y % 20 === 10 || (x % 37 < 3 && y > 30 && y < 70);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const paper = 200 - (x / w) * 80; // 200 till vänster, 120 till höger
      const v = ink(x, y) ? paper * 0.4 : paper;
      const p = (y * w + x) * 4;
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = v * 0.9;
      data[p + 3] = 255;
    }
  }
  return { data, ink };
}

describe('enhancePixels', () => {
  it('gör papperet vitt och strecken svarta, även där ljuset är sämre', () => {
    const w = 400;
    const h = 120;
    const { data, ink } = photo(w, h);
    enhancePixels(data, w, h);
    for (const x of [20, 200, 380]) {
      // Papper (en bit från strecken)
      expect(data[(5 * w + x) * 4]).toBeGreaterThan(245);
      // Streck
      expect(ink(x, 10)).toBe(true);
      expect(data[(10 * w + x) * 4]).toBeLessThan(30);
    }
  });

  it('gör ett mörkt hörn vid kanten vitt men lämnar noter och linjer kvar', () => {
    const w = 400;
    const h = 300;
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const set = (x: number, y: number, v: number) => {
      const p = (y * w + x) * 4;
      data[p] = data[p + 1] = data[p + 2] = v;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x + y < 60) set(x, y, 0); // skuggat hörn
        if (y === 150 || y === 151) set(x, y, 0); // notlinje från kant till kant
        if (x >= 200 && x < 230 && y >= 200 && y < 230) set(x, y, 0); // svart fält mitt på sidan
        if (x === 399 && y > 100 && y < 140) set(x, y, 0); // tunt streck mot kanten
      }
    }
    clearEdgeShadows(data, w, h);
    const at = (x: number, y: number) => data[(y * w + x) * 4];
    expect(at(5, 5)).toBe(255);
    expect(at(30, 20)).toBe(255);
    expect(at(0, 150)).toBe(0);
    expect(at(399, 151)).toBe(0);
    expect(at(210, 210)).toBe(0);
    expect(at(399, 120)).toBe(0);
  });

  it('gör svaga gråa märken vita men behåller trycket med sina gråa kanter', () => {
    const w = 100;
    const h = 40;
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const set = (x: number, y: number, v: number) => {
      const p = (y * w + x) * 4;
      data[p] = data[p + 1] = data[p + 2] = v;
    };
    for (let y = 10; y < 20; y++) {
      for (let x = 10; x < 20; x++) set(x, y, 0); // tryck
      set(20, y, 180); // grå kant intill trycket
      for (let x = 60; x < 70; x++) set(x, y, 200); // genomlysning: grått utan svart kärna
    }
    clearFaintMarks(data, w, h);
    const at = (x: number, y: number) => data[(y * w + x) * 4];
    expect(at(15, 15)).toBe(0);
    expect(at(20, 15)).toBe(180);
    expect(at(65, 15)).toBe(255);
  });

  it('ger gråskala utan genomskinlighet', () => {
    const w = 64;
    const h = 64;
    const { data } = photo(w, h);
    enhancePixels(data, w, h);
    for (let p = 0; p < data.length; p += 4) {
      expect(data[p]).toBe(data[p + 1]);
      expect(data[p]).toBe(data[p + 2]);
      expect(data[p + 3]).toBe(255);
    }
  });
});
