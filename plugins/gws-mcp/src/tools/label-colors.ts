/**
 * Gmail's label colors (Gmail parity, the small items). Gmail colors a user
 * label from a fixed palette: a label's `color` is a `textColor` and a
 * `backgroundColor`, each one of the hex values below, and Gmail refuses any
 * other value. The list is the one Gmail's API Discovery document gives for
 * `LabelColor.textColor` and `LabelColor.backgroundColor` (the same list for
 * both), copied in its own order. Gmail also says each of the two is
 * required to set a color, and that color is only for labels of type
 * `user`, so a system label such as INBOX takes none.
 */
export const LABEL_COLORS: readonly string[] = [
  "#000000", "#434343", "#666666", "#999999", "#cccccc", "#efefef", "#f3f3f3", "#ffffff",
  "#fb4c2f", "#ffad47", "#fad165", "#16a766", "#43d692", "#4a86e8", "#a479e2", "#f691b3",
  "#f6c5be", "#ffe6c7", "#fef1d1", "#b9e4d0", "#c6f3de", "#c9daf8", "#e4d7f5", "#fcdee8",
  "#efa093", "#ffd6a2", "#fce8b3", "#89d3b2", "#a0eac9", "#a4c2f4", "#d0bcf1", "#fbc8d9",
  "#e66550", "#ffbc6b", "#fcda83", "#44b984", "#68dfa9", "#6d9eeb", "#b694e8", "#f7a7c0",
  "#cc3a21", "#eaa041", "#f2c960", "#149e60", "#3dc789", "#3c78d8", "#8e63ce", "#e07798",
  "#ac2b16", "#cf8933", "#d5ae49", "#0b804b", "#2a9c68", "#285bac", "#653e9b", "#b65775",
  "#822111", "#a46a21", "#aa8831", "#076239", "#1a764d", "#1c4587", "#41236d", "#83334c",
  "#464646", "#e7e7e7", "#0d3472", "#b6cff5", "#0d3b44", "#98d7e4", "#3d188e", "#e3d7ff",
  "#711a36", "#fbd3e0", "#8a1c0a", "#f2b2a8", "#7a2e0b", "#ffc8af", "#7a4706", "#ffdeb5",
  "#594c05", "#fbe983", "#684e07", "#fdedc1", "#0b4f30", "#b3efd3", "#04502e", "#a2dcc1",
  "#c2c2c2", "#4986e7", "#2da2bb", "#b99aff", "#994a64", "#f691b2", "#ff7537", "#ffad46",
  "#662e37", "#ebdbde", "#cca6ac", "#094228", "#42d692", "#16a765", "#757575", "#1e53b8",
  "#007286", "#7858c3", "#c2185b", "#d93025", "#54240e", "#633e04", "#521d28", "#202124",
  "#083018",
];

const PALETTE = new Set(LABEL_COLORS);

/** The `color` a call asks for, checked before any request: both of the pair
 * or neither, each a palette value. Hex is read without regard to case and
 * sent in the palette's own lower case. Undefined when neither was given. */
export function labelColor(
  tool: string,
  args: Record<string, unknown>
): { backgroundColor: string; textColor: string } | undefined {
  const background = args.background_color;
  const text = args.text_color;
  if (background === undefined && text === undefined) return undefined;
  if (background === undefined || text === undefined) {
    throw new Error(
      `${tool}: background_color and text_color are given together. Gmail sets a label's color as a pair, and needs both. Nothing was changed.`
    );
  }
  const read = (name: string, value: unknown): string => {
    const hex = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!PALETTE.has(hex)) {
      throw new Error(
        `${tool}: ${name} ${JSON.stringify(value)} is not one of Gmail's label colors, and Gmail refuses any other. Gmail's palette: ${LABEL_COLORS.join(", ")}. Nothing was changed.`
      );
    }
    return hex;
  };
  return { backgroundColor: read("background_color", background), textColor: read("text_color", text) };
}
