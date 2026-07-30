# EyeScore — Accessibility & Colorblind-Safe UI Plan (deferred)

> Status: **proposed, not yet implemented** (decision 2026-06-23 — keep focus on the IR
> eye-tracking track; return to this later). Grounded in the U.S. Web Design System
> (designsystem.digital.gov), WCAG 2.1 AA, and the Paul Tol colorblind-safe palette.
> Contrast figures below are exact WCAG ratios (see `dev/contrast.mjs`).

## Two governing rules
1. **Colorblind-safe semantic colors.** On the dark theme, the Tol palette's *light* members
   (Cyan/Sand/Teal/Rose) are usable as **text/icons**; its *dark* members (Indigo/Wine/Purple/Green)
   only work as **fills behind white text**.
2. **Never encode meaning by color alone** (WCAG 1.4.1). Every status also carries an **icon/shape +
   text**. This is mandatory because Teal↔Purple and Rose↔Purple collapse to the same hue under
   red-green colorblindness — shape/text, not hue, must carry meaning.

## Token system (all verified AA+ on bg #10122a / card #1d2147 / card2 #252a55)
| Meaning | Text/icon (FG) | Fill | Text on fill | Required non-color cue |
|---|---|---|---|---|
| Good / success | Cyan `#88CCEE` (AAA) | Indigo `#332288` | white | ✓ (blue, **not green**) |
| Caution | Sand `#DDCC77` (AAA) | Sand `#DDCC77` | dark | △! + dashed border |
| Error / poor | Rose `#CC6677` (AA bg / AA-large cards) | Wine `#882255` | white | ✕ + hatched fill |
| Info / accent | Teal `#44AA99` (AA) | Purple `#AA4499` | white | ⓘ / underline |

Multi-category visuals (shape mandatory):
- **Vision Explorer compass:** spotted = ● disc (Cyan), slow = ▢ square (Sand), needs-head-turn = ▲
  triangle (Teal), missed = ⊘ slashed ring (Rose) — each with its text tag.
- **Accuracy plot:** ring position + printed degree value + fill pattern (solid / dashed / hatched),
  so it reads in grayscale.

## Prioritized fixes

### P0 — essential, low-risk, additive (the real win)
1. **Visible keyboard focus** — currently *no* `:focus` styles anywhere. Add `:focus-visible`
   outlines (cyan, 2px + 2px offset) to all buttons/inputs/cards. (`styles.css`)
2. **`prefers-reduced-motion`** — add CSS media query + a motion flag so canvas sprite
   pulses/blinks calm down (complements the existing <3 Hz photosensitivity rule). (`styles.css`,
   `overlay.js:93-120`)
3. **Kill color-only status** — `--good/--warn/--bad` signal calibration/run-quality/`kv.flag` with
   no icon/label in places. Add ✓/⚠/✕ + text. (`styles.css:11-13,128-129,149`, `ui.js:308-310`,
   hud pill)
4. **Fix the two charts** — `errColor()` accuracy plot (`ui.js:353-355`) and `svgCompass()`
   (`ui.js:441-462`): safe colors + shapes + text + `aria-label`.
5. **Contrast bumps** — `.link-btn` cyan is **3.5:1** (fails AA normal text) → lighten or bold
   (`styles.css:88-90`); raise `.notice.warn` wash opacity (`styles.css:183`).
6. **Target size ≥44px** — `.link-btn` (~24px), `.seg-btn` (~32px), banner close, the checkbox row.
7. **Structure / screen-reader basics** — `<main>` landmark; `aria-live="polite"` on `#banner`;
   `aria-label`s on emoji/icon-only buttons; real `<label for>` on name/number inputs.

### P1 — robustness polish
- Migrate all `--good/--warn/--bad` usages to the semantic tokens app-wide.
- Low-vision typography: letter-spacing ~0.12em, guaranteed 1.5 line-height.
- Move critical **canvas-rendered instructions** (calibration/explorer) to DOM overlays so they
  scale with browser zoom to 200% (canvas text doesn't).

### P2 — optional "pleasing" features
- Accessibility settings panel: high-contrast mode, text-size control, explicit reduce-motion
  toggle, optional light theme (some low-vision users need light, not dark). Persist in profile.

## Verified colorblind confusions (and how design resolves them)
- **Teal vs Purple** (deuteranopia/protanopia): nearly identical hue → only ever used as different
  element types carrying the **▲ triangle + "head" text**, never as bare swatches.
- **Indigo vs Rose** (deuteranopia/protanopia): both drift green → ✓ filled disc (success/spotted)
  vs ✕ slashed ring (error/miss) disambiguate.
- **Rose vs Purple** (deuteranopia): both drift green → distinct ✕/⊘ vs ⓘ/▲ glyphs.

## Caveats
- A full WCAG pass should include real screen-reader testing (NVDA/VoiceOver) with actual users.
- Canvas/webcam-overlay text can't be made zoom-scalable without moving it to DOM (P1).
