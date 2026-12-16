// Verifies WCAG 2.1 AA text contrast (>= 4.5:1) for light and dark design tokens
// declared in app/src/app/globals.css.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Rgb = readonly [number, number, number];

function parseColor(raw: string): Rgb {
  const value = raw.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = hex[1]!;
    return [
      parseInt(n.slice(0, 2), 16) / 255,
      parseInt(n.slice(2, 4), 16) / 255,
      parseInt(n.slice(4, 6), 16) / 255,
    ];
  }
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(value);
  if (oklch) {
    const L = Number(oklch[1]);
    const C = Number(oklch[2]);
    const hRad = (Number(oklch[3]) * Math.PI) / 180;
    const a = C * Math.cos(hRad);
    const b = C * Math.sin(hRad);

    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;

    const l = l_ ** 3;
    const m = m_ ** 3;
    const s = s_ ** 3;

    const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

    const gamma = (c: number) => {
      const clamped = Math.max(0, Math.min(1, c));
      return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    };
    return [gamma(rLin), gamma(gLin), gamma(bLin)];
  }
  throw new Error(`Unsupported token color format: ${raw}`);
}

function relativeLuminance([r, g, b]: Rgb): number {
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractThemeTokens(css: string, selector: RegExp): Record<string, string> {
  const match = selector.exec(css);
  if (!match?.[1]) throw new Error(`Theme block not found for ${selector}`);
  const tokens: Record<string, string> = {};
  for (const [, name, value] of match[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[name!] = value!.trim();
  }
  return tokens;
}

const REQUIRED_TEXT_PAIRS: readonly (readonly [string, string])[] = [
  ["text", "bg"],
  ["text", "surface"],
  ["muted", "bg"],
  ["muted", "surface"],
  ["faint", "bg"],
  ["faint", "surface"],
  ["accent-text", "bg"],
  ["accent-text", "accent-soft"],
  ["accent-ink", "accent"],
  ["green", "bg"],
  ["green", "surface"],
  ["green", "green-soft"],
  ["bg", "green"],
  ["amber", "bg"],
  ["amber", "surface"],
  ["amber", "amber-soft"],
  ["red", "bg"],
  ["red", "surface"],
  ["red", "red-soft"],
];

describe("globals.css WCAG AA text contrast", () => {
  const css = readFileSync(resolve(process.cwd(), "src/app/globals.css"), "utf8");
  const light = extractThemeTokens(css, /:root,\s*\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
  const dark = extractThemeTokens(css, /\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);

  it("meets WCAG 2.1 AA (>= 4.5:1) for all light-theme text and pill pairs", () => {
    for (const [fg, bg] of REQUIRED_TEXT_PAIRS) {
      const ratio = contrastRatio(parseColor(light[fg]!), parseColor(light[bg]!));
      expect(ratio, `light ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("meets WCAG 2.1 AA (>= 4.5:1) for all dark-theme text and pill pairs", () => {
    for (const [fg, bg] of REQUIRED_TEXT_PAIRS) {
      const ratio = contrastRatio(parseColor(dark[fg]!), parseColor(dark[bg]!));
      expect(ratio, `dark ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
