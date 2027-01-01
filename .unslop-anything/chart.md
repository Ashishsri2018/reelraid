# Chart

Stack: Vanilla ES-module SPA (no framework, no bundler) on Node 22/Express 5; one inlined stylesheet (`public/css/app.css`); hls.js/dash.js lazy-loaded by the player
Platforms: Web only, desktop and phone browsers; dark-only theme (see Accepted)
Visits: on

## Top tasks
1. Find a title and press play (home/browse/search -> title detail -> watch)
2. Resume a half-watched title (Continue Watching on home, My List page)
3. Browse a cast member's other movies and series (title detail cast face -> person page filmography)

## Users and context
Self-hosted for the owner and household; the operator is usually also the viewer. Couch/desktop/phone, often ambient TV-like viewing in a dark room. No accounts; lists and progress are keyed server-side to a per-browser cookie identity, preferences and the person-page cache live in browser storage.

## Brand
- Color: Orange-red accent `#ff5b3a` (`--accent` in `public/css/app.css` `:root`) on near-black `#080a0f`; dark ink text on accent buttons for contrast
- Type: System sans stack (`ui-sans-serif, system-ui, ...`); mono only for codes/ids
- Keep: Gradient wordmark (white -> `#ffb9a6`, `.brand-name`) beside the orange play-rectangle mark is the brand, not a template tell. Owner confirmed 2027-01-01; the mark's glow shadow was removed the same day.
- Style: none

## Accepted
- gradient-text, token-sprawl (wordmark): brand decision, owner confirmed 2027-01-01. Detector silenced inline at `.brand-name`.
- Dark-only theme (no light appearance): intentional for video viewing; owner confirmed 2027-01-01.
- animate-layout micro-transitions (skip-link slide, billboard dot widen, seek-bar grow, mobile search expand): functional, kept 2027-01-01.
- hover-scale on poster cards: inside the `(hover: hover) and (pointer: fine)` guard only; kept 2027-01-01.
- oops-error fallback string: unreachable in practice; every caller passes a specific title/cause and error states always offer Try again. Verified 2027-01-01.

## Off limits
- Player transport chain and consent prompts (direct -> manifest-only -> full-proxy prompt; never silent proxy or auto-consent): contract in `architecture.md`.
- URL structure, nav destinations, and frequently used controls: do not move, remove, or redefine without asking the owner.
- Admin outside the SPA (`/admin` links open a new tab): keep.
- Server, proxy, and provider behavior: design passes never change business logic, data flow, or stream handling.
