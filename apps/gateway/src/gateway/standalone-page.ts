import { escapeHtml } from "../lib/escape-html";

/**
 * A page Express answers by itself: one card, light and dark, no script and
 * no Next bundle, for a link whose address holds a token. With no script
 * there is no analytics on it, so the address is reported nowhere. `title`
 * is escaped here; `body` is HTML, escaped by its caller.
 */
export function standalonePage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · DataToRAG</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #fafaf9; --fg: #1c1917; --muted: #78716c; --card: #ffffff;
    --border: #e7e5e4; --btn: #1c1917; --btn-fg: #fafaf9;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0c0a09; --fg: #fafaf9; --muted: #a8a29e; --card: #1c1917;
      --border: #292524; --btn: #fafaf9; --btn-fg: #1c1917;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    display: flex; min-height: 100vh; align-items: center; justify-content: center;
    padding: 24px;
  }
  main { max-width: 460px; width: 100%; }
  /* anywhere: an email address or a team name can be longer than a phone is wide. */
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 28px; overflow-wrap: anywhere; }
  h1 { font-size: 18px; margin: 0 0 10px; }
  p { margin: 0 0 20px; color: var(--muted); }
  p:last-child { margin-bottom: 0; }
  form { margin: 0; }
  button, .button {
    display: block; width: 100%; text-align: center; text-decoration: none;
    border-radius: 10px; padding: 12px 16px; font: inherit; font-weight: 600;
    cursor: pointer; border: 1px solid var(--btn); background: var(--btn); color: var(--btn-fg);
  }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    ${body}
  </div>
</main>
</body>
</html>`;
}
