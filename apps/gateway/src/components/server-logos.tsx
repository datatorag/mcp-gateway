/** Per-service Google product marks for the home page's 8-service grid,
 * keyed by display name. Simplified single-SVG versions of each product
 * icon — legible at ~20px, no image assets to load. */
export const GOOGLE_SERVICE_LOGOS: Record<string, React.ReactNode> = {
  Gmail: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path d="M2 7.7v10.8A1.5 1.5 0 0 0 3.5 20H6v-9.2L2 7.7z" fill="#4285F4" />
      <path d="M22 7.7v10.8a1.5 1.5 0 0 1-1.5 1.5H18v-9.2l4-3.1z" fill="#34A853" />
      <path
        d="M6 10.8 2 7.7V6.2c0-1.24 1.42-1.94 2.4-1.2L12 10.7l7.6-5.7c.98-.74 2.4-.04 2.4 1.2v1.5l-4 3.1-6 4.5-6-4.5z"
        fill="#EA4335"
      />
      <path d="M2 6.2v1.5l4 3.1V6.2L4.4 5C3.42 4.26 2 4.96 2 6.2z" fill="#FBBC04" />
    </svg>
  ),
  Calendar: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <rect x="2.5" y="2.5" width="19" height="19" rx="2.5" fill="#1A73E8" />
      <rect x="6" y="6" width="12" height="12" fill="#fff" />
      <text
        x="12"
        y="15.5"
        textAnchor="middle"
        fontSize="8"
        fontWeight="700"
        fill="#1A73E8"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        31
      </text>
    </svg>
  ),
  Drive: (
    <svg viewBox="0 0 87.3 78" className="h-full w-full">
      <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5z" fill="#0066DA" />
      <path d="M43.65 25 29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44A9.06 9.06 0 0 0 0 53h27.5z" fill="#00AC47" />
      <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75L86.1 57.5c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 11.5z" fill="#EA4335" />
      <path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="#00832D" />
      <path d="M59.8 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684FC" />
      <path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25 59.8 53h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#FFBA00" />
    </svg>
  ),
  Docs: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path
        d="M14.7 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.3L14.7 2z"
        fill="#4285F4"
      />
      <path d="M14.7 2v4.3H19L14.7 2z" fill="#A1C2FA" />
      <path d="M8.5 11.5h7M8.5 14h7M8.5 16.5h4.5" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  ),
  Sheets: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path
        d="M14.7 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.3L14.7 2z"
        fill="#0F9D58"
      />
      <path d="M14.7 2v4.3H19L14.7 2z" fill="#87CEAC" />
      <path d="M8.5 10.5h7v6.5h-7z" fill="none" stroke="#fff" strokeWidth="1.2" />
      <path d="M8.5 13.75h7M12 10.5V17" stroke="#fff" strokeWidth="1.2" />
    </svg>
  ),
  Slides: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path
        d="M14.7 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.3L14.7 2z"
        fill="#F4B400"
      />
      <path d="M14.7 2v4.3H19L14.7 2z" fill="#FADA80" />
      <rect x="8.5" y="11" width="7" height="5.5" rx="0.5" fill="none" stroke="#fff" strokeWidth="1.3" />
    </svg>
  ),
  Contacts: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#1A73E8" />
      <circle cx="12" cy="9.5" r="3" fill="#fff" />
      <path d="M12 13.8c-2.9 0-5.3 1.7-6 4.2h12c-.7-2.5-3.1-4.2-6-4.2z" fill="#fff" />
    </svg>
  ),
  Tasks: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <circle cx="12" cy="12" r="9.5" fill="#1A73E8" />
      <path
        d="m7.8 12.4 2.8 2.8 5.6-5.6"
        stroke="#fff"
        strokeWidth="2"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
};

/** Simplified marks for the non-Google integrations listed in the
 * home-page catalog. Same constraints as GOOGLE_SERVICE_LOGOS. */
export const ATLASSIAN_SERVICE_LOGOS: Record<string, React.ReactNode> = {
  Jira: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path d="M12 2 6 8l6 6 6-6-6-6z" fill="#2684FF" />
      <path d="M12 10.5 8.25 14.25 12 18l3.75-3.75L12 10.5z" fill="#2684FF" opacity=".55" />
    </svg>
  ),
  Confluence: (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path
        d="M4.2 16.8c2.8-4.6 5.7-5.5 10.3-3.3l3.6 1.7-1.7 3.6-3.6-1.7c-3.1-1.5-4.6-.9-6.6 2l-2-2.3z"
        fill="#2684FF"
      />
      <path
        d="M19.8 7.2c-2.8 4.6-5.7 5.5-10.3 3.3L5.9 8.8l1.7-3.6 3.6 1.7c3.1 1.5 4.6.9 6.6-2l2 2.3z"
        fill="#2684FF"
        opacity=".65"
      />
    </svg>
  ),
};

export const SERVER_LOGOS: Record<string, React.ReactNode> = {
  "gws-mcp": (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4" />
      <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
      <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
      <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
    </svg>
  ),
  "atlassian-mcp": (
    <svg viewBox="0 0 24 24" className="h-full w-full">
      <path d="M7.12 11.08c-.15-.2-.37-.2-.49.02L2.05 20.86c-.12.22-.01.4.24.4h5.96c.12 0 .28-.1.34-.24.82-1.82.46-4.58-1.47-9.94z" fill="#2684FF" />
      <path d="M11.35 2.31c-2.45 4.36-2.57 8.14-.72 12.27l2.56 5.28c.12.24.32.24.44.24h5.96c.24 0 .36-.18.24-.4L12.04 2.33c-.12-.2-.37-.24-.49-.08l-.2.06z" fill="#2684FF" />
    </svg>
  ),
  // Notion's mark, the same artwork as public/icons/services/notion.svg
  // (provenance in SOURCES.md there). The /tools/notion-mcp page that shows
  // it 404s until the server row is active, so it needs no launch gate.
  "notion-mcp": (
    <svg viewBox="0 0 100 100" className="h-full w-full">
      <path d="M6.017 4.313l55.333 -4.087c6.797 -0.583 8.543 -0.19 12.817 2.917l17.663 12.443c2.913 2.14 3.883 2.723 3.883 5.053v68.243c0 4.277 -1.553 6.807 -6.99 7.193L24.467 99.967c-4.08 0.193 -6.023 -0.39 -8.16 -3.113L3.3 79.94c-2.333 -3.113 -3.3 -5.443 -3.3 -8.167V11.113c0 -3.497 1.553 -6.413 6.017 -6.8z" fill="#fff" />
      <path fillRule="evenodd" clipRule="evenodd" d="M61.35 0.227l-55.333 4.087C1.553 4.7 0 7.617 0 11.113v60.66c0 2.723 0.967 5.053 3.3 8.167l13.007 16.913c2.137 2.723 4.08 3.307 8.16 3.113l64.257 -3.89c5.433 -0.387 6.99 -2.917 6.99 -7.193V20.64c0 -2.21 -0.873 -2.847 -3.443 -4.733L74.167 3.143c-4.273 -3.107 -6.02 -3.5 -12.817 -2.917zM25.92 19.523c-5.247 0.353 -6.437 0.433 -9.417 -1.99L8.927 11.507c-0.77 -0.78 -0.383 -1.753 1.557 -1.947l53.193 -3.887c4.467 -0.39 6.793 1.167 8.54 2.527l9.123 6.61c0.39 0.197 1.36 1.36 0.193 1.36l-54.933 3.307 -0.68 0.047zM19.803 88.3V30.367c0 -2.53 0.777 -3.697 3.103 -3.893L86 22.78c2.14 -0.193 3.107 1.167 3.107 3.693v57.547c0 2.53 -0.39 4.67 -3.883 4.863l-60.377 3.5c-3.493 0.193 -5.043 -0.97 -5.043 -4.083zm59.6 -54.827c0.387 1.75 0 3.5 -1.75 3.7l-2.91 0.577v42.773c-2.527 1.36 -4.853 2.137 -6.797 2.137 -3.107 0 -3.883 -0.973 -6.21 -3.887l-19.03 -29.94v28.967l6.02 1.363s0 3.5 -4.857 3.5l-13.39 0.777c-0.39 -0.78 0 -2.723 1.357 -3.11l3.497 -0.97v-38.3L30.48 40.667c-0.39 -1.75 0.58 -4.277 3.3 -4.473l14.367 -0.967 19.8 30.327v-26.83l-5.047 -0.58c-0.39 -2.143 1.163 -3.7 3.103 -3.89l13.4 -0.78z" fill="#000" />
    </svg>
  ),
  // Slack's mark, the same artwork as public/icons/services/slack.svg
  // (provenance in SOURCES.md there). Rendered nowhere while the service is
  // restricted: /tools/slack-mcp 404s (SCRUM-454, isPublicServerSlug). Kept
  // so the page carries its mark if the service is ever made public.
  "slack-mcp": (
    <svg viewBox="0 0 127 127" className="h-full w-full">
      <path d="M27.2 80c0 7.3-5.9 13.2-13.2 13.2C6.7 93.2.8 87.3.8 80c0-7.3 5.9-13.2 13.2-13.2h13.2V80zm6.6 0c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2v33c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V80z" fill="#E01E5A" />
      <path d="M47 27c-7.3 0-13.2-5.9-13.2-13.2C33.8 6.5 39.7.6 47 .6c7.3 0 13.2 5.9 13.2 13.2V27H47zm0 6.7c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H13.9C6.6 60.1.7 54.2.7 46.9c0-7.3 5.9-13.2 13.2-13.2H47z" fill="#36C5F0" />
      <path d="M99.9 46.9c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H99.9V46.9zm-6.6 0c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V13.8C66.9 6.5 72.8.6 80.1.6c7.3 0 13.2 5.9 13.2 13.2v33.1z" fill="#2EB67D" />
      <path d="M80.1 99.8c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V99.8h13.2zm0-6.6c-7.3 0-13.2-5.9-13.2-13.2 0-7.3 5.9-13.2 13.2-13.2h33.1c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H80.1z" fill="#ECB22E" />
    </svg>
  ),
};
