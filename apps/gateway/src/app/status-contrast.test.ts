/**
 * Status text can be read: `--success-foreground` and `--warning-foreground`
 * reach 4.5:1 (WCAG AA for small text) on the page, on a card, and on every
 * tint of their own color they are set on, in light and in dark.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(join(import.meta.dirname, path), "utf8");
const css = read("globals.css");

type Rgb = number[];
function token(selector: string, name: string): Rgb {
  const block = css.slice(css.indexOf(`\n${selector} {`)).split("\n}")[0];
  const hex = block.match(new RegExp(`--${name}: #([0-9A-Fa-f]{6});`))?.[1];
  if (!hex) throw new Error(`${selector} has no hex --${name}`);
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
}
const over = (color: Rgb, alpha: number, ground: Rgb) => color.map((c, i) => alpha * c + (1 - alpha) * ground[i]);
function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Rgb, b: Rgb) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const GROUNDS = {
  ":root": [token(":root", "card"), token(":root", "background")],
  // The dark card and page, oklch(0.205 0 0) and oklch(0.145 0 0), in sRGB.
  ".dark": [
    [23, 23, 23],
    [10, 10, 10],
  ],
};

describe.each(Object.entries(GROUNDS))("status text under %s", (selector, grounds) => {
  it.each(["success", "warning"])("%s reaches 4.5:1 on every ground it is set on", (name) => {
    const text = token(selector, `${name}-foreground`);
    const fill = token(selector, name);
    for (const ground of grounds) {
      const tint = over(fill, 0.1, ground);
      // Plain, the 10% tint, its 20% hover, and the same two inside a notice
      // that is itself tinted.
      for (const on of [ground, tint, over(fill, 0.2, ground), over(fill, 0.1, tint), over(fill, 0.2, tint)]) {
        expect(contrast(text, on)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

it.each([
  "../components/ui/badge.tsx",
  "dashboard/connect-outcome-notice.tsx",
  "dashboard/connections/grant-panel.tsx",
  "dashboard/connections/default-control.tsx",
  "dashboard/connections/approved-apps.tsx",
])("%s sets status text in the readable token, not the fill color", (path) => {
  const colors = read(path).match(/\btext-(success|warning)[\w-]*/g);
  expect(colors).not.toBeNull();
  for (const color of colors!) expect(color).toMatch(/-foreground$/);
});
