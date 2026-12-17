---
name: Agent402 Machine Ledger
version: 1
source: src/ledger-chrome.js   # LEDGER_CSS: the only place a color or size is defined
guard: scripts/test-design-tokens.js
themes:
  default: light               # bare :root; dark is :root[data-theme="dark"], set by /js/theme-init.js from the stored choice, else the OS preference
colors:
  # token: { light, dark }  (both themes define every token; test-theme.js enforces parity)
  page:
    paper:        { light: "#F3F4F5", dark: "#0B0C0E" }   # page ground
    card:         { light: "#FFFFFF", dark: "#141619" }   # raised surface
    card-zebra:   { light: "#EDEFF1", dark: "#1A1D21" }   # alternate row, hover
    footer-bg:    { light: "#E8EAEC", dark: "#0E1012" }
    ink:          { light: "#111315", dark: "#E9EAEC" }   # primary text
    ink-panel:    { light: "#0C0D0F", dark: "#F3F4F5" }   # strongest ink (inverts)
    muted:        { light: "#3A3F45", dark: "#B3B9C0" }   # secondary text
    faint:        { light: "#626970", dark: "#8B929A" }   # tertiary text, AA at 11px+
    hairline:     { light: "#D9DDE1", dark: "#24282C" }   # 1px rules, card borders
    dash:         { light: "#C3C9CF", dark: "#353B41" }   # dashed/dotted rules, empty bars
    control:      { light: "#7F868E", dark: "#6A727B" }   # boundary of a field, select, outlined button: 3:1+ on every page ground
  accent:
    accent:       { light: "#0F5E43", dark: "#34A877" }   # the ONE saturated color
    accent-lit:   { light: "#9EF0B0", dark: "#9EF0B0" }   # accent on dark panels only
    on-accent:    { light: "#FFFFFF", dark: "#0B0C0E" }
    on-accent-lit:{ light: "#0B0C0E", dark: "#0B0C0E" }
  status:
    ok:           { light: "#23774F", dark: "#6FCF97" }
    warn:         { light: "#8A5A12", dark: "#E0A040" }
    bad:          { light: "#B4402F", dark: "#FF8A7A" }
  panel:          # obsidian panels are dark in BOTH themes, so these never flip
    panel:            { light: "#0C0D0F", dark: "#16191D" }
    panel-rule:       { light: "#24282C", dark: "#2C3136" }
    panel-rule-2:     { light: "#353B41", dark: "#3A4148" }
    on-panel:         "#E9EAEC"
    on-panel-soft:    "#C9CED3"
    on-panel-muted:   "#B3B9C0"
    on-panel-dim:     "#9AA1A9"
    on-panel-faint:   "#868D95"
    on-panel-bad:     "#FF8A7A"
    on-panel-warn:    "#E0A040"
    on-panel-violet:  "#A78BFA"
  terminal:       # dense market surfaces (--t-*), AA at 11-12px, pinned by test-terminal-tokens.js
    t-bg:   { light: "#EEF2F6", dark: "#0A0E14" }
    t-ink:  { light: "#0E1721", dark: "#DCE4EE" }
    t-cyan: { light: "#0E6F78", dark: "#4FD1D9" }
    t-violet: { light: "#5B3FBF", dark: "#A78BFA" }
    t-up:   { light: "#0F7A54", dark: "#6EE7A8" }
    t-down: { light: "#B4402F", dark: "#FF8A7A" }
    t-warn: { light: "#8A5A12", dark: "#F5C97B" }
typography:
  families:
    body: "'Geist', 'Geist Fallback', system-ui, sans-serif"          # --font-body
    mono: "'Geist Mono', 'Geist Mono Fallback', monospace"            # --font-mono
    display: "'Instrument Serif', 'Instrument Serif Fallback', Georgia, 'Times New Roman', serif"   # --font-display, h1 at --fs-4xl and up only
  weights: [300, 400, 500, 600, 700, 800]  # Instrument Serif ships 400 only: never set it heavier
  headings:                                # one weight per level, enforced by the guard
    h1-display: { family: --font-display, weight: 400, tracking: "-0.01em", sizes: [4xl, 5xl, hero] }
    h1: { family: --font-body, weight: 800, sizes: [2xl, 3xl] }
    h2: { family: --font-body, weight: 700 }
    h3: { family: --font-body, weight: 600 }
  scale:                                   # --fs-*; nothing between two steps
    2xs: 11px     # mono eyebrows, table heads, legal fine print
    xs: 12px      # mono meta, captions, code in dense tables
    sm: 13px      # secondary UI text, mono links, chips
    md: 14px      # table body, form controls, nav
    base: 15px    # running text, UI
    prose: 16px   # running text on long-form pages: docs, guides, blog, legal
    lg: 17px      # lede, card titles
    xl: 22px      # h3, panel titles
    2xl: 28px     # h2 in dense pages
    3xl: 38px     # page h1 on inner pages, section h2, mobile h1
    4xl: 48px     # marketing h1
    5xl: 58px     # hero-scale h1 and big numbers
    hero: 72px    # home hero only; 404 code
    code-inline: .88em   # inline code relative to its paragraph
  line-height: { tight: 0.98, heading: 1.02, body: 1.55, dense: 1.4 }
  tracking: { display: "-0.03em", heading: "-0.02em", eyebrow: "0.12em to 0.14em uppercase mono" }
spacing:          # px; --sp-* in ledger-chrome.js, value for value (the guard compares the two)
  tokens: { sp-0h: 2, sp-1: 4, sp-2: 8, sp-3: 12, sp-3h: 14, sp-4: 16, sp-4h: 18, sp-5: 22, sp-6: 30, sp-7: 40, sp-8: 56, sp-9: 80 }
  layout: { container: "--container 1180px", gutter: "--gutter 30px desktop, 16px phone", measure: "--measure 44rem", section: "--section-gap 56px between sections, 40px on a phone" }
  head: { top: "--head-top 22px (12 phone), nav to trail", crumb: "--crumb-gap 16px, trail to h1", h1: "--h1-gap 16px, h1 to lede", bottom: "--head-bottom 40px (30 phone), lede to the first section" }
  tap: "--tap-min 44px: a tab, a tap-menu row, the phone's one-link trail; on a coarse pointer also the header brand, theme toggle and burger, every footer link, a code Copy button, every button, text field and select, a link in a row of standalone links (.ml-taprow) and a link alone in a table cell (.ml-cell-link)"
radius:           # stance: square-ish surfaces, one expressive shape for the money action
  radius: 4px     # --radius: every surface, card, panel, input, chip, tab, secondary button
  pill: 999px     # --radius-pill: the primary button only
  dot: 50%        # status dots, nothing else
  none: 0         # tables, bars, the bottom of a receipt-edge surface
motion:          # --dur-*, --stagger, --ease-*; 0ms under prefers-reduced-motion (scripts/test-motion-tokens.js)
  dur-fast: 200ms        # hover, press, a color or border change
  dur-base: 300ms        # a control, panel or figure step arriving
  dur-slow: 400ms        # a section reveal, the largest UI move
  dur-fast-exit: 140ms   # exits run at 70% of their entrance
  dur-base-exit: 210ms
  dur-slow-exit: 280ms
  stagger: 60ms          # step between siblings; six members start inside 300 ms
  dur-spin: 800ms        # loops: a spinner
  dur-pulse: 1800ms      # loops: a live dot
  dur-beat: 1000ms       # loops: one step of a sequenced figure
  ease-out: "cubic-bezier(.22,.61,.36,1)"     # entrances
  ease-in: "cubic-bezier(.55,0,1,.45)"        # exits
  ease-in-out: "cubic-bezier(.65,0,.35,1)"    # a move from one place to another
elevation:
  signature: "0 18px 40px rgba(17,19,21,.10)"   # --shadow-lg (dark: rgba(0,0,0,.35)); one shadow, on feature cards only
  button: --btn-shadow
surfaces:
  milled: { bg: --milled-bg, border: --milled-border, note: "light brushed-metal card; dark theme gets a graphite version" }
  obsidian: { bg: --obsidian-bg, border: --obsidian-border, text: --on-panel*, note: "dark in both themes" }
components:
  button-primary: { class: "btn btn-primary", bg: --btn-bg, fg: --btn-fg, radius: pill, shadow: --btn-shadow, font: "Geist 500 md", use: "the one main action of a view: buy, subscribe, add to your agent, list your API" }
  button-secondary: { class: "btn btn-secondary", bg: transparent, border: 1px --control, fg: --ink, radius: 4px, font: "Geist 500 md", use: "everything else: docs, quickstart, playground, browse, submit a form" }
  button-on-panel: { class: "on-panel (on the wrapper or the button)", primary: "--accent-lit on --on-accent-lit", secondary: "--on-panel text, --on-panel-faint border" }
  button-small: { class: btn-sm, font: "sm", padding: "0 14px", height: 36px }
  control-height: { button: "44px (.btn), 36px (.btn-sm, a segmented choice, a code block's copy), 48px for a page's hero action; nothing else at a mouse", field: "21 to 48px (a text area grows)", touch: "44px floor on a coarse pointer", guard: "scripts/test-rendered-tokens.js" }
  card: { bg: --card, border: 1px --hairline, radius: 4px, padding: 18-24px, pair: "ml-pair: two cards side by side, the grid gap between them, each its own border and radius" }
  receipt-edge: { class: receipt, what: "half-circle notches in --receipt-ground (default --paper) along the bottom edge plus a dashed tear line 13px above it; gradients only", where: "home live panel, report product cards on /reports, the pricing pair; nowhere else", needs: ">= 20px bottom padding" }
  table: { head: "2xs mono uppercase weight 500 --faint (one head type: the chrome sets it on every th, over any page rule, a column head and a row head beside its cells alike; a code name in a head keeps its case; the color stays the table's, --on-panel* on a dark panel)", body: "md", rule: 1px --hairline, zebra: --card-zebra, numbers: tabular }
  chip: { bg: --chip-bg, border: 1px --hairline, radius: 4px, size: sm }
  segmented: { class: ml-seg, what: "toggle buttons, each 4px round, in one 4px box with a 2px inset, Geist 500 sm, the chosen one --ink on --paper", use: "view toggles and in-page tab choices (revenue, quickstart); never navigation" }
  nav: { bg: --nav-bg (glass), link: "md --muted, active --ink with 1.5px underline", cta: button-primary, wrap: never, dropdown: "disclosure: the section word is a link (ArrowDown opens its panel), the caret a .mlnav-toggle button out of the Tab order (aria-expanded, aria-controls)", tap-menu: "the burger; built from the header's own rows (navPanels), <details> groups, 44px rows; Escape and a tap outside close it, the page under it holds still" }
  footer: { rows: "site links; then four labeled groups (help, trust, legal, source) as short columns; then for agents", external: "↗ and rel=noopener" }
  code-block: { helper: "codeBlock() / wrapCodeBlocks() in ledger-chrome.js", class: ml-code, bg: --panel, border: 1px --panel-rule, fg: --on-panel, comment: --on-panel-faint, string: --accent-lit, number: --on-panel-warn, keyword: --on-panel-violet, size: "sm mono, one step for every block", copy: "button added by site-chrome.js, announced in a polite live region; no script = plain <pre>" }
  field: { class: "field (wrapper) or the input itself", border: 1px --control, label: "visible <label for>, sm 500 --ink", error: "line tied by aria-describedby, aria-live polite, --bad" }
  focus-ring: { rule: ":focus-visible", outline: "2px solid --accent, 2px offset", on-panel: --accent-lit }
  skip-link: { class: ml-skip, target: "main#main", where: "first focusable element of every page (ledgerShell)" }
  tap: { class: "ml-tap (ml-tap-up on a link drawn with a bottom border)", what: "4px of padding above and below given back as negative margin: a 24px target, nothing moves", where: "a standalone link or summary under 24px that sits inline, as a flex item or as a block; never on an inline-block" }
  status-badge: { ok: --ok, degraded: --warn, failed: --bad, unknown: --dash; on a panel use --accent-lit / --on-panel-warn / --on-panel-bad }
---

# Agent402 design rules

This file is the contract for every page the server renders. The values above are the
values in `src/ledger-chrome.js`; when one changes, change both in the same commit.
`scripts/test-design-tokens.js` fails CI when a page module uses a raw hex color or a font
size off the scale, and when a radius, a heading weight or the display serif leaves the
rules below. `scripts/test-rendered-tokens.js` reads what the browser computes: in Chromium
at 375 and 1440 px every font size is a `--fs-*` step and every text and background color a
token value, so an unstyled control or a bare `<small>` fails as a literal would.

## Color
- **One saturated accent.** `--accent` is the only brand color. It marks the primary path:
  the selected tab, the price, the live dot, a link the reader should follow. Never use it to
  mean "failed", "warning" or "error"; those are `--bad` and `--warn`.
- **Secondary actions carry no color.** A secondary button is ink on transparent with a
  hairline border. If two buttons sit together, at most one is filled.

## Buttons
- Two kinds only, both from the shared classes in `ledger-chrome.js`: `.btn.btn-primary`
  (pill, filled) and `.btn.btn-secondary` (4px, outlined, no color). No page styles its own
  button, and button labels are sentence case Geist, not uppercase mono.
- **Primary is the one main action of a view**: buy, subscribe, add to your agent (pay per
  call), or list your API (get paid) in a band that exists to sign up sellers. One primary
  per view, with one named exception: the home page's two pay doors (`src/ledger-home.js`)
  each carry a primary, "Add to your agent" on the wallet door and "Buy credits" on the card
  door, which is shown only while credits are on sale; each door is its own card, so no two
  filled buttons sit together. When a view offers a buyer path and a seller path side by side as equal choices,
  both are secondary. Docs, quickstart, playground, browse and navigation are secondary.
- On an obsidian panel add `.on-panel`: the primary turns `--accent-lit`, the secondary
  takes panel ink and rules.
- **Every button and button-like link is one of the two.** A toggle (a mobile menu, a filter, an
  example picker) is `.btn.btn-secondary` (`.btn-sm` where it sits in a row); its pressed state is
  `aria-pressed="true"` (or `.active`), drawn in ink. A segmented choice is `.ml-seg`. The audit
  counts any other styled button on a page as off-system.
- **Status is semantic.** `--ok`, `--warn`, `--bad`, and `--dash` for "no data". Never use the
  accent green as a status color: users read it as "fine".
- **Panels never borrow page tokens.** Inside an obsidian panel (`--panel`, `--obsidian-bg`)
  text is `--on-panel*` and rules are `--panel-rule*`, because the panel is dark in both
  themes. Accent text there is `--accent-lit`, never `--accent`: `scripts/test-rendered-tokens.js`
  fails any text computed in `--accent` whose painted ground is a panel, on every page it reads. Page tokens (`--ink`, `--muted`, `--hairline`, `--footer-bg`) on a panel are
  invisible in one theme.
- New color: add a token to both theme blocks in `ledger-chrome.js` and to this file. A page
  never defines its own palette. `rgba()` overlays and `color-mix()` over a token are fine.

## Controls and focus
- **Boundaries are 3:1.** A text field, a select, a text area and an outlined button are bounded
  by `--control` (3.05:1 or more on `--paper`, `--card`, `--card-zebra` and `--footer-bg`, both
  themes; WCAG 1.4.11). `--hairline` and `--dash` are for rules and cards, never for a control.
  On the milled surface `--control` resolves to `--faint`; on an obsidian panel an outlined button
  takes `--on-panel-faint`. The guard computes each ratio and rejects a field rule that uses
  `--hairline` or `--dash`.
- **One focus ring.** Every interactive element shows `outline: 2px solid var(--accent)` with a
  2px offset on keyboard focus (`:focus-visible`), defined once in `ledger-chrome.js` and winning
  over any page rule that drops the outline. On a panel or a code block it is `--accent-lit`. A
  field may add its own focus border; it never removes the ring.
- **Skip link first.** The shell's first focusable element is "Skip to content" (`.ml-skip`),
  shown on focus, landing on `main#main`.
- **Targets are 24px.** A link or button in the nav, the footer, a tool page or a form is at
  least 24 by 24 CSS px (WCAG 2.5.8), and so is every link, summary and field in a page body that
  stands outside a sentence. A link inside a sentence (p, li, td, dd) is exempt. A standalone link
  that is shorter takes `.ml-tap` (or `.ml-tap-up` under a bottom border), which grows its target
  and moves nothing; an inline-block or chip states its own 24px size instead.
- **Menus open on purpose.** A header dropdown is a disclosure: the section word is a plain link to
  its index page and the caret beside it is a button (`aria-expanded`, `aria-controls`) out of the
  Tab order (`tabindex="-1"`), so Tab walks the bar one stop per section. From a fresh load, raw Tab reaches a
  page's own content in fewer than 15 presses with every switch on (Decide live, credits on sale),
  so a new bar word takes a stop from somewhere else: Company and Status are tap-menu rows and
  footer links, not bar words. Click, Enter, Space or
  ArrowDown on the button, ArrowDown on the section word, or hover, opens the panel; focus alone
  never does. Escape closes it and returns focus to the button; focus
  leaving the group or a click outside closes it. The tap menu closes on Escape (focus back on the
  burger) and on a tap outside it, and the page under it does not scroll while it is open.
- **One menu, two widths.** The header's panels and the tap menu render the same rows
  (`navPanels()` in ledger-chrome.js): same sentence-case labels, same order. In the tap menu a
  dropdown word is a `<details>` group (the current section's open) and every row is at least
  44px tall. A destination is listed once: Pricing and Status are header or tap-menu links, so no panel
  repeats them. A link off this site carries ` ↗` and `rel="noopener"`; a link on it never
  carries the arrow (`scripts/test-nav-chains.js`). In a page body the shell adds both to every
  off-site link a module writes (`markExternalLinks`; a trailing `→` becomes the `↗`), so no
  module types them (`scripts/test-external-links.js` reads the rendered pages).
- **Trails and tabs follow the sections.** Every trail runs Home / Section / [Category] / Page
  (`withSectionCrumb`, applied to the visible trail and the BreadcrumbList alike), and a page that
  renders no trail gets one from the shell. A section with more than one page (Tools, Reports,
  Marketplace, Sell) shows its own pages as tabs under the header (`sectionTabs`, `.ml-tabs`:
  44px, the current tab underlined in the accent, a sideways strip on a phone); a tab never
  leaves its section. Docs has its sidebar instead (`scripts/test-seo-structure.js`,
  `scripts/test-nav-chains.js`).
- **Sections own URLs.** `sectionFor(path)` maps a path to Tools, Reports, Marketplace, Sell,
  Docs or Decide (or none: top level). The header lights that section (`aria-current="true"`,
  `"page"` on the index itself) and the tap menu opens its group.
  `scripts/test-a11y-controls.js` measures all of this in a browser, both themes, at 1280 and 375 px.

## Code blocks
- One component: `codeBlock(text, { label, name, wrap })` for a block a module writes, and
  `wrapCodeBlocks(html)` for rendered markdown (guides, docs, blog), at one type step (`--fs-sm`)
  everywhere. A page never styles its own `<pre>`; it may set the block's margin or max width.
- A block never splits a word on a phone: a plain block scrolls inside its own box (its width is its
  column's, `contain: inline-size`), a wrap block breaks at spaces, and a block that is one URL wraps
  only after its `/` and `.` (`<wbr>` seams from `codeBlock`). `scripts/test-phone-ux.js` reads it at 390 px.
- The copy button comes from `site-chrome.js`: a real button, named for what it copies ("Copy the
  request"), whose result ("Copied to the clipboard") is read out by a polite live region. With no
  script the block is a plain `<pre>`, with no dead button.

## Forms
- Every field has a visible `<label for>` above it; a placeholder is an example ("e.g. AAPL"),
  never the label, and keeps normal case.
- The error line under a field is tied to it by `aria-describedby`, is `aria-live="polite"`, and
  the field takes `aria-invalid="true"` and keeps focus while it is wrong.
- A field and its button sit in a `<form>`, so Enter submits. The storefront cards use
  `cardField()` and `cardError()` (`human-reports-page.js`).

## Type
- Three families, each with one job: Geist for language, Geist Mono for things that are
  literal, Instrument Serif (`--font-display`) for the largest headline on a page.
- **The serif is for h1 at `--fs-4xl` and up only**, at weight 400 with -0.01em tracking, at
  every width: a phone rule that steps a serif h1 under `--fs-4xl` sets it in Geist 800 too.
  Smaller h1s, every h2 and h3, and all UI stay Geist. The guard rejects the serif anywhere
  but an h1, and a serif selector stepped under `--fs-4xl` in any rule of its file;
  `scripts/test-rendered-tokens.js` reads the computed serif size on every page at 375 and 1440 px.
- **Mono means literal**: routes, commands, prices in tables, hashes, addresses, numbers in a
  ledger, eyebrows. Prose is never mono, even short notes under a table.
- **Numbers are tabular**: any column or stat of figures uses
  `font-variant-numeric: tabular-nums` (Geist Mono is already fixed-width).
- Use only `var(--fs-*)`. Body text is `--fs-base`; running text on a long-form page (docs,
  guides, blog, legal) is `--fs-prose` at line height 1.6; a lede is `--fs-lg`.
- **One h1 scale.** A display h1 is `class="ml-h1-display"` (the serif at `--fs-4xl`, Geist 800 at
  `--fs-3xl` on a phone), a Geist h1 `class="ml-h1"` (`--fs-3xl`) or a template rule at
  `--fs-3xl` (`--fs-2xl` on a phone for a template h1 that carries a catalog name: tool, skill
  pack, guide, docs page). No module sets the serif or a size of `--fs-4xl` and up on an h1
  itself; the home hero (`--fs-hero`, `HOME_HERO` in scripts/test-design-tokens.js) is the one
  exception, and the guard keeps no list of others. No heading draws at line height normal: the shell sets
  1.25 on an h1 to h4 a module leaves unset (`scripts/test-rendered-tokens.js` reads h1 to h4).
- **One page head.** The shell marks every page's head (`markPageHead`): the trail, the first h1
  and what lies between them. Trail to h1 is `--crumb-gap`, h1 to lede `--h1-gap`, at line height
  1.02, whatever a page column's own padding says; a trail that opens the page sits `--head-top`
  under the header. A date a module set above the h1 is moved right under it; an eyebrow (an API
  line, a label) stays above the h1 it labels, `--crumb-gap` over it. A surface the h1 sits in (a card, a panel)
  keeps its padding.
- **One weight per heading level**: display h1 400 (serif), other h1 800, h2 700, h3 600.
  The guard reads inline `<hN style>` and any CSS rule whose selector names the level.
- Eyebrows: `--fs-2xs` mono, uppercase, 0.12em tracking, `--faint`.

## Layout
- **One left edge.** At a desktop width every page's h1 starts under the brand mark, the 1180px
  container's content edge. A page column narrower than the container (legal, guides, blog,
  reports, quickstart) takes `.ml-col`: it keeps its reading width and starts at that edge; error
  pages do the same. Two templates sit elsewhere on purpose: the docs layout (its sidebar to the
  left) and a delivered report (its h1 heads the report's card). `scripts/test-rendered-tokens.js`
  reads every page's h1 against the brand at 1440 px.
- Spacing reads the `--sp-*` steps (4 to 80px, and `--sp-0h`, 2px, for the inset of an inline chip or a hairline offset) and the layout tokens (`--container`,
  `--gutter`, `--measure`, `--section-gap`, the page-head steps); new CSS uses them, never a
  raw step. A module's raw px padding, margin and gap figures are counted against
  `scripts/spacing-allowlist.json`, which only goes down (`scripts/test-design-tokens.js`;
  `--write-spacing` after moving a module onto the steps). Container 1180px, 30px gutter (16px on phones). Sections 56px apart. A page module sets the
  container inline (`max-width:1180px` with a 30px side padding); the 16px phone gutter is one rule
  in `ledger-chrome.js` (a container set by a class, the tool page's `.tp-wrap`, states the same gutter itself), and a closing call-to-action panel (`.ml-cta-panel`) narrows its inset there too.
- Nothing scrolls the page sideways at 360px; wide tables scroll inside their own wrapper. On a phone a
  prose cell of a scrolling table keeps a reading width (site-chrome.js gives it a floor of about
  20em) so the table scrolls instead of squeezing a sentence to a word per line, and a cell that is
  only a list of code names (`.ml-codelist`) stacks one name per line. A directory table whose rows
  are records (`/marketplace/tools`) reads as one card per row instead.
- A label/value table (a stat panel, a cost list) is `.ml-kv`: label and value stay whole, and on a
  phone a value that does not fit beside its label drops under it. A row of stats is `.ml-stat-row`:
  on a phone each figure stacks over its label.
- No style attribute is served, and the page policy applies none: its `style-src` names only the
  hash of each stylesheet the server wrote (`src/style-hash.js`; a template opens one with
  `STYLE_OPEN`). A page module may still write `style="..."`; the shell (`ledgerShell`,
  `src/style-attributes.js`) moves each one into the page's stylesheet as a rule on `data-style`
  with the same text, weighted above every site rule, and a selector that reads the inline text
  (`[style*=...]`) reads `[data-style*=...]` too. A page script writes classes into markup, never a
  style attribute, and sets a computed value (a series color) through `el.style`. A script that
  hides and shows an element uses the `hidden` attribute, not a cleared `el.style` value.
- Radius: `var(--radius)` (4px) on every surface and control, `var(--radius-pill)` on the
  primary button alone, 50% for dots. The guard rejects any other radius.

## Wrap
Measured, not eyeballed: `scripts/test-wrap-quality.js` lays out every page in the sitemap
plus every `/docs/<wiki page>` in Chromium at 1440, 1024, 768, 390 and 360 px, reads each block's line
boxes (every block that holds text of its own, a div or span caption included) and counts the
findings below per page, width and rule. CI runs every hand-written page and a fixed sample of 25
per generated family (tool, category, skill pack and report pages, longest titles and code names
first, plus the pages its `PINNED` list names for shapes a sample by length misses), and lays
/revenue out a second time with seeded ledger rows; `WRAP_ALL=1` runs all of them. The counts are
a ratchet: `scripts/wrap-baseline.json` holds what each page has today, a count over it fails, a
page it does not name is held to zero, and it only shrinks (`WRAP_BASELINE_WRITE=1` writes the
lower counts; no count may exceed main's copy).
- **One layout on every platform**: the counts hold on the Linux CI runner and on a Mac alike. The
  guard launches Chromium with unhinted glyph advances (`--font-render-hinting=none`; Linux hinting
  rounds each advance to a whole pixel), inline `code`, `kbd` and `samp` read in `--font-mono`
  (never the system's own monospace), a balanced block counts as early only when its words fit
  with a pixel to spare, and the page is measured once `<html data-wrap-passes="done">` says the
  site-chrome.js passes have finished (a page that never says so fails at the page deadline).
- **Lines are shaped by CSS**: every block wraps with `text-wrap-style: pretty` (inherited from
  the body), and headings, table cells and short labels (buttons, chips, kickers, `th`, `dt`,
  `label`) with `balance`. A script steps in only where the rules below still fail, and never
  pulls a line short to hold the next one together.
- **No rag**: a block of 2+ lines never ends on one word alone and its last line holds at least
  a quarter of its widest line (punctuation alone is not a word). Where pretty still leaves one,
  `assets/js/site-chrome.js` makes the gap before the last word a no-break space, then the next,
  reading the block back after each: a try is kept only when the rag is gone, the held words share
  one line, the block's table and the cell's box are no wider or moved, and no other line ends short
  (a balanced cell may instead keep a hold that adds no line its words do not need); otherwise it is
  taken back. A block outside a table that no hold mends, or one with a line that ends early, then
  reflows whole: with its last two words held, then without; with plain line filling in place of
  pretty, then narrowed 2.5% at a time up to a fifth of its width (through the style object, undone
  when the width changes). The first shape with no rag, no early line, no more short lines and at
  most a tenth more lines is kept. A prose cell of a scrolling table keeps a reading width and a
  short label cell stays on one line. If a block still rags, shorten the words or widen the column.
- **No early break**: a line never ends under 60% of its block although the next word would fit
  on it, and a balanced block never uses more lines than its words need.
- **Rows break between items**: a row of items (a meta line, a row of links, short phrases joined
  by "·") wraps only between two items, each item `white-space: nowrap` (`sepRowCss`, `.ml-meta`).
  A row of links is `.ml-items` (a balanced line box; one item a line on a phone), and a phrase of
  such a row written as text ("a · b · c" in the docs or a report) is a whole `.ml-item`.
- **A code name in a table cell** stays whole while its table fits; where the table is wider than
  its scroller it breaks after `/` and `_` (a `<wbr>`, no hyphen drawn) into pieces of 10
  characters or more, and its cell keeps at least 7em, so no column narrows to a word.
- **Cards read as a set** (1000 px and up): a card's short caption stays within two lines, the
  label headings of the cards in one row take the same number of lines, and a card grid spans the
  column it sits in.
- **Words stay whole**: a hyphenated word of 24 characters or less in prose never splits at its
  hyphen (site-chrome.js puts a word joiner after each of its hyphens; a copy drops it), and a
  word or figure never splits inside itself (`$304,196,58|1`): a figure tile steps its size down
  on a phone instead. A literal in prose of 24 characters or less (`?key=...`, `0x0...0`, `NY.GDP.MKTP.CD`)
  stays whole the same way, outside a laid-out table; a longer list of names joined by slashes may
  break after a slash.
- **Captions are prose**: a note of more than one line is set in the body face at `--fs-sm`,
  never small mono (small mono is for one-line labels).
- **Placeholders fit**: a placeholder is a short example that fits its field at 360 px
  ("Search by task", "https://api.example.com"), never a sentence.
- **No cut text**: an ellipsis cuts a text under 60 characters only where the guard's
  `ELLIPSIS_OK` names the cut and why.
- Text rendered after load calls `window.a402BindWidows(root)` (the code seams, the held
  hyphens and last words, a table cell's reading width). Every edit is recorded with how to take
  itself back: when the width changes (a rotated phone) the passes undo and run again
  (`window.a402Rebind`), in turns of about 12 ms, so no page holds the main thread.
- **Code keeps whole words**: a code name in prose or a table cell breaks only at its own
  punctuation, or at a camelCase seam when it is longer than 24 characters (site-chrome.js
  adds a `<wbr>` there), never between two letters. Inline code is `overflow-wrap: break-word`, never `anywhere` (that collapses a
  table column to one letter); only an unbroken hash or address may split. A short name in
  a table cell stays on one line and a wide table scrolls in its own wrapper.
- **A hash or address has no words**: it takes no camelCase seam (a checksum address is
  mixed case by chance), stays whole where a line holds it, and where its table's scroller
  or its block is narrower it breaks at each line's end, starting on the sentence's own line
  (site-chrome.js for inline code; `.tp-hash` for one typed in a tool page's parameter
  description), so it never sets a column's width or leaves a short piece alone on a line.
- **A page's own title is whole**: an h1 wraps with `text-wrap: balance`, never a
  line clamp or an ellipsis; a long catalog name steps down to `--fs-2xl` on a phone.
  Breadcrumbs (`.ml-crumb`) keep each link whole; on a phone the trail is one link up,
  "← Parent" (a 44px target), and the current page's name drops, since the h1 below repeats it.
- **A label never breaks inside itself**: small mono text, uppercase letter-spaced labels,
  chips, buttons, kickers, stat labels and each link of a link row stay on one line. A run
  of tags is `.ml-meta` (or `sectionMeta([...])`): one `<span>` per tag, wrapping between
  tags. The dot between tags is drawn by `sepRowCss(selector, gap)` (ledger-chrome.js), which
  keeps a row from beginning with its dot (a padded panel such as the tool page's price badge pads an
  inner row, since the clip is the row's own box; the guard's `sep` rule reads every drawn dot); a separator typed in a sentence stays with the
  item before it (`&nbsp;·`). Shorten a label that does not fit; never shrink it below the type scale or clip it.
- **No stray item**: a row of links or chips, and a grid or wrapping flex box of cards, stats,
  facts or links, never ends on one item while another row holds two or more. A grid sets its
  columns per width (`repeat(2|3, minmax(0,1fr))`) and a last item left alone takes the whole
  row (`:last-child:nth-child(odd)` on two columns, `:nth-child(3n+1)` on three); a run of tags
  or links is whole inline blocks in a balanced line box (`sepRowCss`, the footer link rows), so
  its lines come out even; a tab bar or chip row on a phone is a sideways strip (`.ml-strip`; a
  grid column holding one is `minmax(0,1fr)` so the strip scrolls in place).
- **Nothing past the viewport**: a whole label wider than its column is a finding too.
- Prose takes its section's width up to one reading measure, `--measure` (44rem): one unit for
  every type size, so a lead, a paragraph and a list in one column end on the same right edge.
  Only prose that is a direct child of a section, article, header or `.ml-col` (and a FAQ answer)
  takes it; a paragraph inside a card, a flex row or a grid cell fills its box. Section meta goes
  under its heading.
- **A line never ends on a function word** ("a", "the", "of", "to", "for" and the like) where the
  next word could start it: site-chrome.js holds that one gap with a no-break space, reading every
  gap before it changes any, and takes the holds of a block back when they cost it a line or leave
  a line short.
- **Cards are one component.** A set of cards is `.ml-grid` (one column on a phone, two from
  640px, three from 1200px; `.ml-grid-2` stays at two, `.ml-grid-4` goes to four, `.ml-grid-wide`
  keeps one column until 1024px for cards that hold a code block or a route table, `.ml-grid-start`
  lets each card keep its own height where its last part follows its text) of `.ml-card`
  (`--card` ground, a hairline, `--radius`, its parts stacked with `--sp-2` between them and a
  `.ml-card-foot` pinned to the bottom). A last card left alone on its row takes the row, and a grid
  of fewer cards than its columns takes one column per card, so it spans its column. A tool
  name's closing parenthetical (`.ml-name-q`) breaks as one unit, and where it takes a second line
  in one card of a row it takes its own line in each card of that row. A page
  adds only its own content rules to a card, never its own grid or surface
  (`CARD_GRID_CSS` in ledger-chrome.js; the guard's card-grid self-test reads it).
- **Side-by-side cards read as a pair**: the same parts in the same order (kicker, heading,
  one short paragraph, `.ml-ticks` list, code, action row pinned to the bottom with
  `margin-top: auto`). A section of claims is a row list (heading left, one sentence and at
  most two links right, the rest behind an expander), not a grid of squeezed cards.
- A list section (FAQ) sits in the 1180px container, left-aligned, its rows capped at 900px.

## Motion
- **Tokens only.** A transition or animation names `var(--dur-*)` (or `var(--stagger)` in a
  delay) and an `--ease-*` curve; `scripts/test-motion-tokens.js` fails a literal time in any
  page module or browser script.
- **UI moves take 200 to 400 ms**: `--dur-fast` for hover, press and color, `--dur-base` for a
  control or figure step arriving, `--dur-slow` for a section reveal. An exit runs at 70% of its
  entrance (`--dur-*-exit`, the guard allows 65 to 75%). Entrances ease out, exits ease in.
- **Stagger stays under 500 ms**: siblings start `--stagger` apart, and the sixth and every
  later member share the last start, so a group of any size is moving within 300 ms.
- **Loops are steady and few**: a spinner (`--dur-spin`), the live dot (`--dur-pulse`) and a
  sequenced figure's beat (`--dur-beat`). Nothing else repeats on its own.
- **Reduced motion is still, never blank.** Under `prefers-reduced-motion: reduce` every duration
  token is 0ms and smooth scrolling is off, so a page on the tokens goes still with no rule of
  its own. A script that animates (a frame loop, a smooth scroll, `element.animate`) reads the
  same query and draws its final state; the guard fails one that does not. Content is complete
  without motion and without script: motion only orders what is already there.

## Signature: the receipt edge
- A paid call returns a receipt, so the surfaces that sell or prove one end in a perforated
  tear-off: add `class="receipt"`. It is used on exactly three surfaces (the home live panel,
  the report product cards, the pricing pair). Do not add it to tables, nav, or anything
  repeated more than a dozen times on a page. It replaced the outlined "402" watermark.

## Voice (from CLAUDE.md)
- No taglines, helper text or secondary labels. A screen that needs one to make sense gets a
  better layout instead.
- First-party and affirmative; no competitor names; no em dashes.
- Marketing leads with the payment and trust layer (the lead sentence in `src/positioning.js`);
  catalog size is a supporting line, **"500+ tools"** on marketing and static surfaces, exact
  counts only where derived at runtime.
- Model-backed tools are labeled as model-backed. Any claim about determinism or about models
  being absent is scoped to the utility tools it is true of (scripts/test-copy-absolutes.js
  lists the phrasings it refuses).
- Copy that offers something reads the switch that sells it.

## Allowed literals (the guard's allowlist)
- Email HTML (`src/email.js`, `followups.js`, `free-alerts.js`, and lines
  marked `design-tokens: literal`): inline styles with palette values, scale px, and radii of
  0, 50%, 4px or 999px (the pill only on the money button).
- Print CSS, the standalone fallback page in `server.js`, the public SVG badges: palette
  literals inside a `design-tokens: literal-start` region.
- Rasterized SVG (`og-cards.js`, `aifi-card.js`, the brand mark, server.js `BRAND`) and the
  revenue chart's categorical series: `design-tokens: off-start` regions, each with a reason.
- Every social card (home, section, per-tool, shared answer, Agentic Finance, the profile header)
  carries the brand mark as `brandMarkTile(x, y, size, { stroke })` (`src/brand-mark.js`): the logo
  file's own black tile, white 402 and red dot, with a `hairline` stroke so the tile reads on the
  card's dark ground. A card never draws a mark of its own; a change of art bumps
  `CARD_ART_VERSION` (`scripts/test-og-cards.js`).
