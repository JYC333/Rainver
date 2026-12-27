# PDF Annotation Pitfall Survey

Date: 2026-12-24
Status: survey half of work package 2.0 of
[reading-files-annotation-plan.md](reading-files-annotation-plan.md). It
recommends a data format; the technical design of 2.0 decides it. Nothing here
is implemented.

## The short version

1. **Store rectangles in PDF user space, plus the text evidence.** Rectangles
   draw the annotation on its own file version. Page text offsets, the quote and
   its context make later repair and migration possible.
2. **Never convert client rectangles with a plain subtraction.** PDF.js rounds
   the page box down. In our measurements this moved a rectangle by up to 2.2 pt
   between zooms; scaling by the measured box kept it under 0.6 pt.
3. **Do not use `range.getClientRects()` on the whole selection.** Firefox and
   WebKit returned page-sized rectangles. Measure each text span separately.
4. **The text layer itself is inaccurate inside a line.** One project measured
   22% of the words in a justified paper starting more than 15% of the font size
   away from the ink. Record offsets and the text engine, so that stored
   rectangles can be recomputed when PDF.js improves.
5. **`convertToViewportRectangle` no longer exists** in the installed PDF.js
   6.5.438. Code ported from the highlighter family will fail on it.
6. **One result is unexplained and must be settled first:** in Chromium 143 at
   device pixel ratio 1, a drag selection collapsed at 5 of the 13 zoom levels
   tried. See [Risks](#4-risks-not-resolved-from-sources).

## How to read this

Each claim carries its kind of evidence:

- **[source]** read in the linked code or document
- **[report]** stated by a user or maintainer in the linked tracker; not
  reproduced here unless also marked measured
- **[measured]** observed in the throwaway check described below
- **[inferred]** our conclusion, not stated by a source

Repositories were read at these commits:

| Project | Commit | Licence |
| --- | --- | --- |
| [PDF.js 6.5.438](https://github.com/mozilla/pdf.js/tree/0a4153349dc473ba950fc17941c5ca7eda43c1de), the installed version | `0a41533` | Apache-2.0 |
| [zotero/reader](https://github.com/zotero/reader/tree/bd8fdb86dc88fbce38fc4496195f0b67a6643470) | `bd8fdb8` | AGPL-3.0: approach only, described in our own words |
| [react-pdf-highlighter 8.0.0-rc.0](https://github.com/agentcooper/react-pdf-highlighter/tree/ae0968f22f8aedcf9eb62207bee31bd71bf095f6) | `ae0968f` | MIT |
| [react-pdf-highlighter-extended 8.1.0](https://github.com/DanielArnould/react-pdf-highlighter-extended/tree/b58a3b387d870a44051a7d032e5f67ecabeb7909) | `b58a3b3` | MIT |
| [react-pdf-highlighter-plus 1.3.1](https://github.com/QuocVietHa08/react-pdf-highlighter-plus/tree/0b29d63cd2d644094fd1cc0a8c418a785518a7d8) | `0b29d63` | MIT |
| [hypothesis/client](https://github.com/hypothesis/client/tree/1c9d82c8beed244d42cb2f685ae17fdf4824ad70) | `1c9d82c` | BSD-2-Clause, with an MIT subcomponent |
| [EmbedPDF](https://github.com/embedpdf/embed-pdf-viewer/tree/521880f5798c0a696aa5eba2b0c39dabac1e15ef) | `521880f` | Apache-2.0 except `cloudpdf/server` ([LICENSING.md](https://github.com/embedpdf/embed-pdf-viewer/blob/521880f5798c0a696aa5eba2b0c39dabac1e15ef/LICENSING.md)) |

Nutrient and Apryse were read through their public guides. Readest and KOReader
were read only through the pages linked below; both are AGPL-3.0
([Readest](https://github.com/readest/readest/blob/main/LICENSE),
[KOReader](https://github.com/koreader/koreader/blob/master/COPYING)).

### The throwaway check

A bare page (not Rainver's viewer) loaded the installed `pdfjs-dist` 6.5.438
legacy build in the Playwright builds of Chromium 143, Firefox and WebKit on
Linux, headless. Inputs were PDF.js's own test files and one hand-made file
covering CropBox, a negative MediaBox origin, `/Rotate` and `UserUnit`. The
scripts were not kept. It used no real phone, and desktop WebKit is not iOS
Safari.

## 1. Pitfalls

### 1.1 Coordinates

#### Origin and units

- **What goes wrong.** PDF user space starts bottom-left with y up; browsers
  start top-left with y down. Projects mix the two, or store pixels.
- **How others do it.** The highlighter family stores viewport pixels together
  with the page's pixel width and height, and calls that "scaled"
  ([coordinates.ts](https://github.com/agentcooper/react-pdf-highlighter/blob/ae0968f22f8aedcf9eb62207bee31bd71bf095f6/src/lib/coordinates.ts)) [source].
  A user then could not tell
  [what the numbers meant](https://github.com/DanielArnould/react-pdf-highlighter-extended/issues/43) [report].
  Zotero stores user-space rectangles
  ([coordinates.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/lib/coordinates.js)), and Hypothesis stores
  user-space shapes ([pdf.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/pdf.ts)) [source].
  Nutrient's web SDK uses a [top-left space over the visible page](https://www.nutrient.io/guides/web/pspdfkit-for-web/coordinate-spaces/);
  Apryse keeps [top-left viewer coordinates and writes XFDF in PDF coordinates](https://docs.apryse.com/web/guides/coordinates) [source].
- **Recommendation.** Store `[x1, y1, x2, y2]` in unrotated PDF user space with
  `x1 < x2` and `y1 < y2`. The PDF defines this space, so it does not depend on
  a viewer, and export and server-side work need no viewport.

#### Rotated pages and `/Rotate` changes

- **What goes wrong.** Annotations move or turn when the page rotates. PDF.js's
  own editor had this: positions changed
  [after rotating and clicking a tool](https://github.com/mozilla/pdf.js/issues/19424),
  and highlights turn on
  [pages carrying a 90-degree `/Rotate`](https://github.com/mozilla/pdf.js/issues/20153),
  still open [report].
- **How others do it.** PDF.js un-rotates selection boxes case by case
  ([`getSelectionBoxes`](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/display/editor/tools.js#L2947)).
  Zotero and Hypothesis pass points through the viewport transform, which
  already includes rotation [source].
- **Measured.** One text line on pages with `/Rotate` 0, 90 and 270, also turned
  in the viewer by 90 and 180 degrees, gave the same user-space rectangle within
  0.6 pt in all three browsers.
- **Recommendation.** Always go through the viewport transform; never write
  rotation cases by hand. Convert two opposite corners, then sort min and max.
  A changed `/Rotate` alone leaves user space unchanged, so such a new version
  could reuse the rectangles [inferred]. Store the rotation as evidence only.

#### CropBox and MediaBox offsets

- **What goes wrong.** The visible corner is not (0, 0). Nutrient says so
  [explicitly](https://www.nutrient.io/guides/web/pspdfkit-for-web/coordinate-spaces/),
  and Apryse support tells users to
  [subtract the crop origin](https://community.apryse.com/t/how-do-i-get-annotations-coordinates-relative-to-pdf-page-crop-box/1671)
  and to watch for rotation [report].
  The plus fork's exporter multiplies by page width and flips y, without adding a
  box origin or handling rotation
  ([export-pdf.ts](https://github.com/QuocVietHa08/react-pdf-highlighter-plus/blob/0b29d63cd2d644094fd1cc0a8c418a785518a7d8/src/lib/export-pdf.ts)) [source],
  so its exports should be misplaced on such pages [inferred].
- **How PDF.js does it.** `page.view` is the CropBox intersected with the
  MediaBox, falling back to the MediaBox when the intersection is empty
  ([document.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/core/document.js#L234)) [source].
- **Measured.** A page cropped to `[100 150 500 700]` gave x = 140 for text drawn
  at x = 140; a box starting at x = -50 gave -10, also correct.
- **Recommendation.** Store absolute user-space numbers and never subtract the
  crop origin. Negative values are legal, so validation must not demand `>= 0`.
  Store `view` so a later version's changed crop can be recognised.

#### UserUnit

- **What goes wrong.** One unit may not be 1/72 inch. PDF.js
  [ignored it on display](https://github.com/mozilla/pdf.js/issues/19176) until
  late 2024, and [saving editor content on such pages](https://github.com/mozilla/pdf.js/issues/19199)
  is still open [report].
- **Measured.** That issue's test file has a page of 8.5 by 11 units with
  `UserUnit` 72. A minimum size of "10 units", as in Zotero's
  [constant](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/common/defines.js#L28),
  would be larger than that page [inferred].
- **Recommendation.** Rectangles stay in raw user units, which is what
  `convertToPdfPoint` returns. Every threshold in points (minimum size, line
  tolerance, image resolution) is first divided by `userUnit`.

#### Zoom, device pixel ratio and page-box rounding

- **What goes wrong.** Zooming or resizing puts highlights off target:
  [area highlight misaligned after resize](https://github.com/agentcooper/react-pdf-highlighter/issues/259),
  [cached container rectangle](https://github.com/agentcooper/react-pdf-highlighter/issues/250) [report].
- **A quieter cause.** PDF.js sizes page and layers with CSS
  `round(down, …, --scale-round-x)`
  ([dom_utils.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/display/dom_utils.js#L323)) [source],
  so the page box is smaller than `viewport.width`.
- **Measured.** The gap reached 8 CSS px. Worst movement of one text rectangle
  across four zooms and two view rotations:

  | Conversion | Chromium | Firefox | WebKit |
  | --- | --- | --- | --- |
  | Plain subtraction, then `getPagePoint` | 2.19 pt | 1.00 pt | 2.19 pt |
  | Scaled by `viewport.width / box.width` first | 0.59 pt | 0.29 pt | 0.59 pt |

- **Recommendation.** One conversion function for the whole engine:

  ```text
  box = pageDiv.getBoundingClientRect()          // measured now, never cached
  vx  = (clientX - box.left - borderLeft) * viewport.width  / contentWidth
  vy  = (clientY - box.top  - borderTop)  * viewport.height / contentHeight
  [x, y] = pageView.getPagePoint(vx, vy)
  ```

  `devicePixelRatio` does not appear, because client rectangles and the viewport
  are both CSS pixels. Hypothesis subtracts the page border the same way
  ([pdf.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/pdf.ts)) [source].
  Round stored values to three decimals.

#### The missing PDF.js helper

- PDF.js [removed `convertToViewportRectangle`](https://github.com/mozilla/pdf.js/pull/21426)
  in June 2026 as unused [source]. We checked the published builds: present in
  6.0.227, absent from 6.1.200 through 6.5.438 [measured].
- **Recommendation.** Call `convertToViewportPoint` on two corners, as that pull
  request suggests, and pin the conversions with a unit test so an upgrade
  cannot change them silently.

### 1.2 The text layer

#### Position errors inside a line

- **What goes wrong.** PDF.js lays each text run out in a system font and
  stretches it to the run's total width. Both ends fit, but the middle drifts.
  Readest reports exactly this for highlights, search and selection: on the
  two-column tracemonkey paper,
  [22% of words start more than 15% of the font size off, the worst 68%](https://github.com/readest/readest/issues/9203) [report].
  Other causes: [dot leaders](https://github.com/mozilla/pdf.js/issues/22325),
  [word spacing on multi-byte codes](https://github.com/mozilla/pdf.js/issues/20319),
  and [Type3 fonts](https://github.com/mozilla/pdf.js/issues/6011) (open) [report].
  Zotero users see
  [highlights that do not cover the text](https://forums.zotero.org/discussion/121122/zotero-annotation-highlight-misalignment-in-selected-text)
  as well; that thread gives no cause.
- **How others do it.** Zotero does not take geometry from the DOM. It uses its
  own per-character rectangles and builds one rectangle per line
  ([selection.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/selection.js)) [source].
  EmbedPDF takes line segments from its engine's text layout
  ([geometry.ts](https://github.com/embedpdf/embed-pdf-viewer/blob/521880f5798c0a696aa5eba2b0c39dabac1e15ef/packages/plugin/selection/src/geometry.ts)) [source].
- **Relief is coming.** PDF.js merged an
  [opt-in text layer that uses the PDF's own character advances](https://github.com/mozilla/pdf.js/pull/22549)
  on 2026-11-19. It is not in 6.5.438 [source]. A user measured the dot-leader
  error falling from 1.17–2.12 em
  [to 0.13–0.15 em](https://github.com/mozilla/pdf.js/issues/22325) [report].
- **Recommendation.** Accept the current accuracy for version one. Store the page
  text offsets and the text engine version, because a rectangle keeps today's
  error for ever while offsets can be measured again. Evaluate that option
  at the next PDF.js upgrade, before building our own character-level selection.

#### Ligatures, compatibility forms and Unicode normalisation

- **What goes wrong.** The text layer is rendered without normalisation
  ([text_layer_builder.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/web/text_layer_builder.js)) [source],
  so `selection.toString()` returned `identiﬁes` with the single character "ﬁ",
  and Arabic presentation forms [measured]. PDF.js normalises only in its copy
  handler. Rainver's `onTextSelection` seam reads `selection.toString()`, so it
  has the same issue today [inferred]. Zotero has an open bug about
  [mixed composed and decomposed accents](https://github.com/zotero/reader/issues/239) [report].
- **Recommendation.** Pass text through PDF.js's exported `normalizeUnicode`,
  then NFC, before it is shown, saved or sent to a model. Offsets refer to the
  raw page text; never count them in the normalised string.

#### Missing or extra spaces, and hyphenation

- **What goes wrong.** Spaces are guesses made from glyph gaps, and
  [the guesses change between versions](https://github.com/mozilla/pdf.js/issues/14497) [report].
  Hypothesis therefore ignores whitespace when matching, and its code comment
  names PDF.js versions as the reason
  ([pdf.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/pdf.ts)) [source].
  PDF.js's find joins words broken by a line-end hyphen, and joins CJK lines
  without a space
  ([pdf_find_controller.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/web/pdf_find_controller.js#L131)) [source].
- **Recommendation.** Keep two strings. `quote.exact` keeps the line breaks of
  the page text and is used for matching. The display quote joins lines: no space
  between CJK characters, and a line-end hyphen dropped only between two
  lower-case letters. Matching ignores whitespace, as Rainver's text anchors
  already do.

#### Right-to-left, CJK and vertical text

- **Right-to-left.** Selection jumps when the PDF stores a line's words left to
  right. This was
  [reported in 2023 and closed in December 2026](https://github.com/mozilla/pdf.js/issues/16116)
  as working in 7.0.405, a version newer than ours [report].
- **Measured.** Text span compared with the ink on the canvas, in pt:

  | Sample | Span | Ink | Effect |
  | --- | --- | --- | --- |
  | Vertical Japanese, 9.2 pt | x 232.2–241.4 | x 229.8–237.5 | shifted right by 2–4 pt |
  | Horizontal Japanese, 24 pt | y 765.6–789.6 | y 765.5–788.3 | good |
  | Arabic, 36 pt | y 726.4–762.4 | y 722.5–757.8 | about 4 pt too high |

- **Recommendation.** Horizontal CJK can ship. Treat vertical and right-to-left
  text as "works, imprecise", and test both. When grouping rectangles into lines,
  use the span's own direction. Never sort rectangles left to right to rebuild
  text; text order comes from offsets.

#### Scanned PDFs without a text layer

- **What goes wrong.** There is nothing to select, and OCR layers vary in
  quality. PDF.js has a
  [case where every scanned word is positioned on its own](https://github.com/mozilla/pdf.js/issues/9736) [report].
- **Recommendation.** Offer area selection, bookmarks and document notes on every
  PDF, and say why text highlighting is unavailable. Rainver tests only the first
  five pages for text; decide per page instead, since many files are mixed
  [inferred]. The format must allow an anchor with no quote and no offsets.
  Zotero users ask what happens when they
  [OCR a file after annotating it](https://forums.zotero.org/discussion/comment/505491);
  here that is a new file version.

### 1.3 Selection to rectangles

#### Raw range rectangles are not usable as they are

- **What goes wrong.** `range.getClientRects()` also returns empty rectangles and
  boxes of enclosing elements. Measured on tracemonkey page 1:

  | Drag | Chromium | Firefox | WebKit |
  | --- | --- | --- | --- |
  | Five lines in one column: all / non-empty | 15 / 10 | 15 / 10 | 10 / 10 |
  | Left column into right: all / non-empty | 139 / 106 | 139 / 106 | 106 / 106 |
  | Drag that left the viewport: page-sized rectangles | 0 | 1 | 2 |

  Strict containment filters then lose real lines. In Firefox a rectangle one
  pixel wider than the page
  [left gaps in multi-line highlights](https://github.com/agentcooper/react-pdf-highlighter/issues/180) [report].
- **Recommendation.** Walk the text nodes the range covers, page by page, and
  measure one sub-range per text span. This avoids element boxes by construction.
  Clamp to the page view instead of rejecting, then drop empty results.

#### Two columns and the gutter

- **What goes wrong.** Browser selection follows the PDF's internal text order.
  If that order runs across columns, so does the selection. A PDF.js maintainer
  answered that [Adobe Reader and PDFium do the same](https://github.com/mozilla/pdf.js/issues/15837),
  because that is how the document lays out its text; the issue is still open [report].
- **Measured.** On tracemonkey the order is right. A drag from the left column
  into the right one selected the rest of the left column, then the top of the
  right (93 and 13 rectangles), and none spanned the gutter. A drag ending inside
  the gutter was also clean. This is one well-made paper, not proof for others.
- **Merging can create the error.** The highlighter family joins neighbours up to
  10 px apart
  ([optimize-client-rects.ts](https://github.com/agentcooper/react-pdf-highlighter/blob/ae0968f22f8aedcf9eb62207bee31bd71bf095f6/src/lib/optimize-client-rects.ts)) [source].
  This paper's gutter is 24 pt, so at about 30% zoom it falls below 10 px and two
  columns would merge [inferred].
- **How Zotero does it.** It breaks lines using its own character data, and
  recent code also keeps a selection within the text flow it started in, so that
  sweeping body text skips other flows
  ([selection-flow.mjs](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/selection-flow.mjs)) [source].
- **Recommendation.** Merge only within one line, and never over a gap wider than
  about 1.5 times the text height. Run the prototype on at least three two-column
  papers from different producers. If the order is wrong in a common one, that is
  the plan's trigger for character-level selection.

#### Selection that jumps to the start of the page

- **What goes wrong.** Between lines, or past the text, the selection suddenly
  covers everything from the top of the page. This was
  [reported on phones](https://github.com/mozilla/pdf.js/issues/17912) and
  [largely fixed in 2024](https://github.com/mozilla/pdf.js/commit/92b5cf6767f02127e9cf87c0f651522c53bd1d0a)
  by moving a sentinel element [report].
- **Measured.** Releasing the drag below the visible area still flipped the
  selection to the page title in all three browsers: 974–975 characters.
- **Recommendation.** Build the annotation from the selection as it stands when
  the person presses "Highlight", never at pointer-up, so that they see what they
  will save. Keep the sentinel working: Rainver must not remove `.endOfContent`
  or restyle it.

#### Cross-page selection

- **What goes wrong.** Hypothesis
  [refuses it](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/pdf.ts#L728),
  and PDF.js returns no boxes when a range leaves one text layer. Zotero allows two pages through a
  special `nextPageRects` field, which then needs its own branch in many places
  ([utilities.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/lib/utilities.js)) [source].
  The highlighter family puts a page number on each rectangle.
- **Recommendation.** Store a list of page parts. Version one accepts one part, or
  two consecutive pages; a server rule sets that limit, so raising it needs no
  format change. Firefox can report
  [several ranges for a cross-page selection](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/web/text_layer_builder.js),
  so read all of them [source].

#### Selection crossing figures and captions

- **What goes wrong.** Captions, headers and figure labels sit somewhere in the
  text order and are swept into the quote. Hypothesis notes that PDF.js's order
  between paragraphs and captions
  [often differs from what a reader expects](https://github.com/hypothesis/client/issues/3737) [report].
- **Recommendation.** Do not guess in version one: highlight exactly what the
  browser shows as selected. For a figure, offer area selection.

#### Merging and normalising

- **What goes wrong.** Reading the highlighter family's merge code shows three
  defects [source]: it sorts by page number *multiplied by* top, which is not a
  page order; it uses fixed 5 px and 10 px tolerances, so results depend on zoom;
  and it edits rectangles while looping, so results depend on order. EmbedPDF has
  the opposite problem: [gaps inside justified lines](https://github.com/embedpdf/embed-pdf-viewer/issues/1218) [report].
- **Recommendation.** One pure function, tested without a browser:
  1. Convert each span rectangle to user space; clamp to `page.view`.
  2. Group by direction, then by line: vertical overlap of at least half the
     smaller height.
  3. Within a line, union neighbours unless the gap exceeds 1.5 times the height.
  4. Where two adjacent lines overlap, split the overlap at its middle.
  5. Order parts by page and rectangles by text offset; round to 0.001.

  The numbers 0.5 and 1.5 are starting values to tune in the prototype [inferred].

### 1.4 Drawing

#### Overlap and blend modes

- **What goes wrong.** Line boxes overlap vertically, so a translucent highlight
  gets [dark stripes between its own lines](https://github.com/agentcooper/react-pdf-highlighter/issues/318) [report].
  We counted 4 to 9 overlapping pairs in a five-line selection [measured].
  In Safari, blend modes had errors
  [in Zotero's reader](https://github.com/zotero/reader/issues/27) and
  [when zooming in](https://bugs.webkit.org/show_bug.cgi?id=278813); WebKit closed
  the latter as a duplicate of a [fixed bug](https://bugs.webkit.org/show_bug.cgi?id=250828) [report].
- **How others do it.** Hypothesis puts one SVG in the canvas's stacking context
  and sets `mix-blend-mode: multiply` on the whole SVG
  ([highlighter.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/highlighter.ts)).
  Zotero uses positioned elements that multiply on light pages and use an
  additive mode on dark ones
  ([page.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/page.js)) [source].
- **Recommendation.** One SVG per rendered page with `mix-blend-mode: multiply` on
  the SVG. Inside it, one group per annotation holding opaque rectangles, with
  opacity on the group. An annotation then never darkens itself, and two
  overlapping annotations stay distinguishable.

#### Light and dark themes

- **What goes wrong.** Multiply on a dark page makes a highlight disappear.
- **Rainver today.** The viewer sets no `pageColors`, so pages stay white in the
  dark theme [source: `PdfViewer.tsx`].
- **Recommendation.** Choose the blend mode from the *page's* appearance, never
  from the app theme, so multiply applies in both themes for now. Store a colour
  *name* (`yellow`), not a hex value, so a dark page mode can later map it.

#### Re-rendering and page recycling

- **What goes wrong.** PDF.js removes child nodes it does not know from the page
  element on every re-render
  ([pdf_page_view.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/web/pdf_page_view.js#L648)) [source].
  A test element vanished after one zoom, and after page recycling, in all three
  browsers [measured]. PDF.js also keeps about ten pages, so
  [a selection is lost when its page is recycled](https://github.com/mozilla/pdf.js/issues/18221) [report].
- **Recommendation.** On `pagerendered`, attach the overlay again after the
  canvas wrapper and below the text layer. Position it in percentages of the
  page, so a zoom needs no recalculation. Capture a pending selection as data as
  soon as its toolbar opens; do not depend on the DOM range surviving.

#### Many annotations

- **What goes wrong.** Hypothesis describes
  [jank from mixed DOM reads and writes](https://github.com/hypothesis/client/issues/3761) [report].
  The extended highlighter regroups all highlights for every rendered page, on
  every scroll event
  ([PdfHighlighter.tsx](https://github.com/DanielArnould/react-pdf-highlighter-extended/blob/b58a3b387d870a44051a7d032e5f67ecabeb7909/src/components/PdfHighlighter.tsx)) [source],
  and [drew each highlight several times](https://github.com/DanielArnould/react-pdf-highlighter-extended/issues/49) [report].
- **Recommendation.** Group annotations by page once per change, and draw only
  rendered pages. Use one React root with portals, not a root per page. Nothing
  runs on scroll. Stored rectangles need no text extraction to draw, an advantage
  over text anchoring.

### 1.5 Order, areas and page identity

#### Reading order

- **What goes wrong.** Sorting by top mixes two columns. Hypothesis had to add
  [location sorting for shapes](https://github.com/hypothesis/client/issues/6965) [report].
- **How Zotero does it.** A fixed-width text key: page index, nearest character
  offset, distance from the top. An image annotation takes the offset of the
  closest character
  ([selection.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/selection.js)) [source].
  The rectangle it uses for the key is chosen by the right edge, although the
  comment there says top edge. This shows how easily such a key goes subtly
  wrong.
- **Recommendation.** Use the same idea, written fresh: page, then text offset,
  then distance from the top of the view, then creation time. Text annotations use
  their real start offset. Areas use the nearest character, or 0 on a page without
  text. The server formats the key from validated parts, so clients cannot differ.

#### Area selection: clamping and minimum size

- **What goes wrong.** The extended highlighter accepts one pixel by one pixel,
  and takes the page from where the drag *started* without clamping the end
  ([MouseSelection.tsx](https://github.com/DanielArnould/react-pdf-highlighter-extended/blob/b58a3b387d870a44051a7d032e5f67ecabeb7909/src/components/MouseSelection.tsx)) [source].
  Hypothesis rejects an area that crosses pages. Zotero clamps to the view box and
  requires 10 pt.
- **Recommendation.** An area belongs to the page where it starts. Clamp to
  `page.view` during the drag, so the person sees the limit. Require 10 pt per
  side (after `userUnit`) **and** 8 CSS px of movement, so that a click at high
  zoom creates nothing.

#### Page index or page label

- **What goes wrong.** Labels such as "iv" or "231" are what people cite, but they
  may be missing or repeated. Hypothesis stores
  [both index and label](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/pdf.ts) [source].
  EmbedPDF identifies a page by its
  [PDF object number](https://github.com/embedpdf/embed-pdf-viewer/blob/521880f5798c0a696aa5eba2b0c39dabac1e15ef/packages/plugin/selection/src/model.ts),
  which suits a tool that edits pages.
- **Recommendation.** The zero-based page index is the identity; a file version
  never changes, so it is stable. Store the label for display and citation only.
  Do not store object numbers: they mean nothing in another version [inferred].
  Links and existing seams use one-based page numbers, so the field is called
  `page_index`, never `page`.

### 1.6 Touch devices

- **Scrolling against selecting.** With PDF.js's highlight tool on,
  [a swipe over text behaves inconsistently on Android](https://github.com/mozilla/pdf.js/issues/18931)
  (open). Dragging to highlight
  [does not work on touch](https://github.com/agentcooper/react-pdf-highlighter/issues/88)
  in the highlighter family [report]. *Recommendation:* long-press selects, as
  everywhere on the device, and a swipe always scrolls. No "highlighter pen" mode
  in version one. Area selection is an explicit mode that sets
  `touch-action: none` on the overlay only while armed, handles `pointercancel`,
  and ends after one area.
- **Selection handles.** Handle drags fire `selectionchange`, not a clean
  pointer-up. Zotero keeps native selection on mobile, waits 100 ms for it to
  settle, and restores the last valid selection when a handle drag briefly
  collapses it
  ([native-text-selection.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/native-text-selection.js)) [source].
  *Recommendation:* drive the toolbar from a settled `selectionchange`, never from
  `mouseup`.
- **The system menu.** A web page cannot reliably hide the iOS selection menu:
  [ProseMirror forum](https://discuss.prosemirror.net/t/how-to-disable-the-mobile-safari-selection-menu/2581),
  [WebKit bug on overlapping menus](https://bugs.webkit.org/show_bug.cgi?id=260722) [report].
  *Recommendation:* on coarse pointers, dock Rainver's actions at the bottom of
  the viewer instead of floating them beside the text.
- **iOS and iPadOS.** Multi-line selection was reported as
  [larger and unclear](https://github.com/mozilla/pdf.js/issues/15691), and
  maintainers answered that Firefox is their primary target and such fixes are
  unlikely [report]. A Safari report ties an
  [empty or misaligned text layer to browser zoom](https://github.com/agentcooper/react-pdf-highlighter/issues/317).
  *Recommendation:* an iPhone and an iPad are required test devices, not optional.
- **A crash in our version.** With all text layers removed, the global selection
  listener [throws on iOS](https://github.com/mozilla/pdf.js/issues/22493). The
  thread says the fix is not in 6.5.438 [report]. Closing a PDF and then selecting
  text elsewhere in Rainver could trigger it [inferred].
- **Canvas size.** PDF.js caps a canvas at 5,242,880 pixels on iOS and Android
  ([app_options.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/web/app_options.js)) [source].
  This limits region images too.
- **Android WebView and installed PWA.** We found no primary source that
  describes selection differences there. Test them; assume nothing.

### 1.7 A new version of the PDF

- **What goes wrong.** Position-only anchors are right only while the layout is
  unchanged. Zotero staff advise [replacing the file](https://forums.zotero.org/discussion/128003/swap-annotations-and-notes-to-a-new-copy-of-the-underlying-pdf-possible);
  in the same thread a user had to change the MediaBox of a rescanned file before
  positions fitted, and users have
  [asked for migration](https://forums.zotero.org/discussion/103439/migration-of-annotations-to-new-pdf-file-version) [report].
- **Text-only anchors fail differently.** Hypothesis tries the stored offsets,
  verifies the quote, then searches approximately using quote and context
  ([match-quote.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/match-quote.ts)) [source].
  This can [settle on a similar sentence elsewhere](https://github.com/hypothesis/client/issues/7571);
  a former developer calls it a trade-off between precision and recall [report].
  Its maintainers also wrote that text extracted by one viewer is less portable
  than [native PDF coordinates](https://github.com/hypothesis/client/issues/3720),
  and found interface text ("Loading annotations…")
  [saved as quote context](https://github.com/hypothesis/client/issues/3737) [report].
- **What must be stored now**, although nothing migrates in this plan:
  - the exact file version, which already has a content hash;
  - `quote.exact` with `prefix` and `suffix`, as in the
    [W3C Text Quote Selector](https://www.w3.org/TR/annotation-model/#text-quote-selector);
  - start and end offsets in the page text, with a hash of that page text and the
    engine that produced it;
  - the page geometry (`view`, `rotate`, `user_unit`).
- **Recommendation.** Take the context from PDF.js's page text, never from the
  DOM. Use 80 characters a side, the length Rainver's text anchors use. If
  migration comes, keep Rainver's rule that only a proven, unique match is
  placed, and present approximate matches as suggestions to confirm.
- **Do not use the PDF fingerprint as identity.** PDF.js takes it from the
  trailer's `/ID`, or from an MD5 of the first 1024 bytes
  ([document.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/core/document.js#L1654)) [source].
  Different files can share it.

### 1.8 Export and region images

#### quadPoints or rectangles

- **What goes wrong.** The specification and real files disagree on point order.
  PDF.js documents several orders in the wild and rewrites them all
  ([annotation.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/core/annotation.js#L640)) [source],
  and developers still [trip over its two formats](https://github.com/mozilla/pdf.js/issues/19056) [report].
- **Recommendation.** Store rectangles. An upright rectangle gives a quad without
  loss, in the order PDF.js writes: top-left, top-right, bottom-left,
  bottom-right. The one case rectangles cannot hold is text at an angle that is
  not a multiple of 90 degrees; an optional `quads` field can be added for it
  later. Because coordinates are absolute user space, export needs no other data.

#### Region image for the Agent

- **What goes wrong.** Copying from the screen canvas gives screen quality and
  can miss: the extended highlighter multiplies by `devicePixelRatio`
  ([screenshot.ts](https://github.com/DanielArnould/react-pdf-highlighter-extended/blob/b58a3b387d870a44051a7d032e5f67ecabeb7909/src/lib/screenshot.ts)) [source],
  which is wrong once the canvas is capped or zoomed by CSS [inferred].
- **How others do it.** Zotero renders again with a shifted viewport, so the
  canvas is only as large as the region, and lowers the scale to respect a pixel
  limit ([pdf-renderer.js](https://github.com/zotero/reader/blob/bd8fdb86dc88fbce38fc4496195f0b67a6643470/src/pdf/pdf-renderer.js)) [source].
- **Recommendation.** Render in the browser from the open document:

  ```text
  base  = page.getViewport({ scale: 1 })          // includes /Rotate and UserUnit
  r     = region corners → viewport points, min/max
  scale = min(1568 / max(r.w, r.h), 300 / 72, sqrt(maxPixels / (r.w * r.h)))
  vp    = page.getViewport({ scale, offsetX: -r.x * scale, offsetY: -r.y * scale })
  canvas = ceil(r.w * scale) × ceil(r.h * scale)
  ```

  1568 px is the long edge above which
  [Claude's standard tier](https://platform.claude.com/docs/en/build-with-claude/vision-coordinates)
  shrinks an image; that page gives 2576 px for its high-resolution tier. Make it
  a per-model setting. Anthropic warns about
  [images under 200 px](https://platform.claude.com/docs/en/build-with-claude/vision),
  so pad a tiny region with surrounding page. 300 dpi is our own ceiling
  [inferred]. Send the image as the reader sees it, with `/Rotate` applied. Render
  without Rainver's annotations, and decide whether the PDF's own appear.
- **Text in the region.** Hypothesis takes every word that touches the area
  ([text-in-rect.ts](https://github.com/hypothesis/client/blob/1c9d82c8beed244d42cb2f685ae17fdf4824ad70/src/annotator/anchoring/text-in-rect.ts)) [source].
  Prefer words whose centre lies inside, which avoids half-cut neighbours.
- **Do not store the image.** It can be rendered again from the file version. A
  stored copy would need its own access rule and deletion.

### 1.9 Accessibility and keyboard

- **What goes wrong.** Screen readers read highlighted text without announcing
  the highlight. [A Mozilla bug](https://bugzilla.mozilla.org/show_bug.cgi?id=1885505)
  reported this for Firefox and named Adobe Reader, Edge and Preview too; Firefox
  142 is marked as fixing it for highlights stored in the PDF [report]. Our marks
  are our own overlay, so that fix does not reach them [inferred]. PDF.js accepted
  [visible overlap in selection](https://github.com/mozilla/pdf.js/issues/17561)
  partly because keyboard highlighting needs a visible caret [report].
- **How others do it.** PDF.js gives a highlight `role="mark"` and the text as its
  label ([highlight.js](https://github.com/mozilla/pdf.js/blob/0a4153349dc473ba950fc17941c5ca7eda43c1de/src/display/editor/highlight.js)) [source].
- **Recommendation.**
  - The annotation list in the side panel is the accessible route: every item is a
    button that jumps to its place and names type, colour, page and quote.
  - Highlighting works from any selection, however made, through a toolbar button
    and a shortcut; it never depends on a pointer event.
  - Area selection needs a way without dragging
    ([WCAG 2.5.7](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html)):
    tap two corners, or start a default box and adjust it with arrow keys.
  - Handles and marks meet [24 by 24 CSS px](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html),
    and 44 px on phones as in the current viewer.
  - Colour is never the only sign: the list shows the colour's name.

## 2. Recommended data format

### 2.1 The anchor

```ts
type PdfRect = [x1: number, y1: number, x2: number, y2: number]

interface PdfAnchorV1 {
  format: 'pdf_anchor'
  schema_version: 1
  target: 'text' | 'area' | 'page' | 'document'
  parts: Array<{                      // empty only for 'document'
    page_index: number                // zero-based
    page_label: string | null         // display only
    page_box: { view: PdfRect; rotate: 0 | 90 | 180 | 270; user_unit: number }
    rects: PdfRect[]                  // empty only for 'page'
    text_range: { start: number; end: number; page_text_hash: string } | null
  }>
  quote: { exact: string; prefix: string; suffix: string } | null
  text_source: { engine: 'pdfjs'; version: string; normalizer: 'pdf_page_text_v1' } | null
}
```

Beside the anchor, in columns: the file version, annotation type, display quote,
colour name, comment or label, visibility, sort key, owner and times.

| Field | Why |
| --- | --- |
| `format`, `schema_version` | Tells it from the existing text anchor in `anchor_json`, and lets a later format be recognised instead of guessed. |
| file version (column) | The anchor is meaningful only on exact bytes. A column can carry a foreign key and an index; a copy inside the JSON could disagree. |
| `target` | Says which fields must be present. A bookmark is `page`; a document note is `document`. |
| `parts[]` | One shape for one page or several, with no special "next page" field. |
| `page_index` | Stable identity within an unchanging version. |
| `page_label` | What people cite. Never used to find the page. |
| `page_box` | Makes the numbers explainable later: changed crop, rotation or unit. Never needed to draw. |
| `rects` | What is drawn: absolute, unrotated user space, one per line, three decimals. |
| `text_range` | UTF-16 offsets in the raw page text, usable only while `page_text_hash` matches. Allows better rectangles after a PDF.js upgrade. |
| `quote` | Relocation in another version, and proof that the offsets still hold. Line breaks kept. |
| `text_source` | Text and offsets depend on the extractor; without its version they cannot be trusted later. |

`pdf_page_text_v1` must be one shared function: `getTextContent` with
normalisation disabled, items joined in order, a line break where PDF.js marks an
end of line. The prototype must confirm that DOM positions map to it exactly.

**Sort key.** `ppppp|ooooooo|ttttt`: page index, text offset, distance from the
top of the view in points, each padded with zeros. The server builds it.

**Server checks.** Finite numbers; `x1 < x2`, `y1 < y2`; rectangles inside `view`
with a small tolerance; at most 2 parts and about 500 rectangles; length limits on
quote and context; fields consistent with `target`. The server cannot confirm
that a quote matches the page without extracting it.

### 2.2 Points the technical design must settle

These come from reading today's code, and are not decided here:

- `ReaderAnnotationCreateSchema` requires a non-empty `quote_text`, and the
  `quote_text` column is not null. Areas on scans, bookmarks and document notes
  have no quote.
- There is no `area` annotation type, and `document_type` has no file version.
- Quotes without a server-proven version are kept from the personal Assistant's
  model. A PDF quote comes from the browser, so decide how it is proven:
  extraction of that page on the server, or a clearly marked client claim.
- `unpdf` on the server and `pdfjs-dist` in the browser may extract different
  text. Offsets from one must not be used on the other.

### 2.3 Alternatives rejected

| Alternative | Why not |
| --- | --- |
| Viewport pixels plus page size (highlighter family) | Depends on viewer, rotation and rounding; export has to undo all of it. |
| Fractions of the page, 0 to 1 | Relative to the crop box, so a changed crop moves everything; needs the box to mean anything. |
| Top-left points (Nutrient, Apryse) | Convenient on screen, but one more space to convert for PDF.js, export and servers. |
| `quadPoints` as the stored form | Ambiguous order in practice; harder to validate, merge and clamp. Derived on export. |
| Text anchors only (Hypothesis) | Cannot hold areas or scans, needs extraction to draw, and changes with the extractor. |
| Rectangles only | Cannot be repaired after text-layer fixes, nor moved to a new version. |
| `nextPageRects` for cross-page | A second code path everywhere. |
| DOM paths or span numbers | Change with every PDF.js version. |
| PDF fingerprint or object numbers | Not unique, or not stable across versions. |
| Writing into the PDF | The plan keeps annotations apart from the file; it would also change the version's bytes. |

## 3. Reuse, and what the prototype must pass

### 3.1 Reuse / Dependency Check

- **Existing repository capability found?** Yes, in part. Reader visibility,
  comment threads and the proof-only placement rule carry over. The text anchors
  use ProseMirror positions, so their geometry does not.
- **Existing installed dependency found?** Yes: `pdfjs-dist` 6.5.438, Apache-2.0.
  Use its `PageViewport`, `getPagePoint`, `getTextContent`, `getPageLabels`,
  `normalizeUnicode` and viewer events.
- **Mature external option evaluated?** Yes, in the table below. None fits as a
  dependency.
- **Chosen approach:** build the engine on the installed PDF.js.
- **Why:** the highlighter family targets PDF.js 4.4 and brings its own viewer.
  EmbedPDF needs a second renderer, which the policy forbids. The geometry needed
  is small, and the published versions contain the defects listed above.

| Code | Licence | Verdict |
| --- | --- | --- |
| `react-pdf-highlighter` `src/lib/get-client-rects.ts`, `optimize-client-rects.ts` | MIT, 8.0.0-rc.0 | **Do not port.** Ideas only; see [merging](#merging-and-normalising). |
| `react-pdf-highlighter*` `src/lib/coordinates.ts` | MIT | **Do not port.** Wrong stored form, and calls a removed PDF.js method. |
| `react-pdf-highlighter-extended` `src/components/MouseSelection.tsx` | MIT, 8.1.0 | **Do not port.** Mouse events only, no clamping. |
| `react-pdf-highlighter-plus` `src/lib/export-pdf.ts` | MIT, 1.3.1 | **Do not port.** Ignores box origin and rotation. |
| `hypothesis/client` `src/annotator/anchoring/match-quote.ts`, `src/annotator/util/normalize.ts` | BSD-2-Clause, `1c9d82c` | **Best candidate, later.** Only when version migration is planned; needs `approx-string-match` (MIT, 2.0.3). Keep the copyright notice. |
| `hypothesis/client` `src/annotator/anchoring/pdf.ts` | BSD-2-Clause | **Do not port.** Tied to the PDF.js viewer application. Its exact-suffix test passes a length where `slice` expects an end position. |
| PDF.js `src/display/editor/drawers/highlight.js` | Apache-2.0, 6.5.438 | **Optional.** Merges boxes into one outline; useful if a selected highlight needs a border. |
| EmbedPDF `packages/plugin/selection/src/handles.ts` | Apache-2.0, 3.10.0 | **Not now.** Good selection-handle geometry, relevant only with our own character-level selection. |
| [Submitty/pdf-annotate.js](https://github.com/Submitty/pdf-annotate.js) | MIT, 24.6.6 | **Not needed.** The original `instructure` repository no longer resolves. Its geometry was not reviewed. |
| `pdf-lib` | MIT, 1.17.1 (2021) | **Not now.** An export candidate, but its latest release is from 2021. |
| Zotero reader, KOReader, Readest | AGPL-3.0 | **Never copy.** |

**Written fresh:** the client-to-page conversion, span measurement and line
merging, the sort key, the overlay, area selection, the settled-selection
controller, the region renderer, and the page-text function. If any code is ported
after all, record its file, version and licence as the reuse policy requires.

### 3.2 Checklist for the prototype

PDFs. Names in code style are in PDF.js's `test/pdfs/` folder:

- [ ] Two-column paper: `tracemonkey.pdf`, and two more from other producers. A
      highlight stays in its column, and a cross-column one follows reading order.
- [ ] Justified text at 200%: write down how far word highlights miss the ink.
- [ ] Rotated pages: `rotation.pdf` (`/Rotate` 0 and 90 only), plus made pages with
      180 and 270.
- [ ] Cropped page, a page with a negative origin, and `issue19176.pdf`
      (`UserUnit` 72).
- [ ] CJK: `noembed-sjis.pdf` and a real Chinese paper; `vertical.pdf`.
- [ ] Right-to-left: `ArabicCIDTrueType.pdf` and a real document.
- [ ] Ligatures: `copy_paste_ligatures.pdf`; the saved quote contains "fi".
- [ ] Scanned file without text, and one mixing scanned and text pages.
- [ ] A 500-page file with 1,000 annotations: scrolling stays smooth, and memory
      settles.

Behaviour:

- [ ] Create at 80%, view at 100%, 137% and 250%, on pixel ratio 1, 1.25, 2 and
      3: movement under 1 pt.
- [ ] **Drag selection in current Chrome and Edge at pixel ratio 1, at every zoom
      from 80% to 200% in 5% steps, and at fit width.**
- [ ] Drags that end in the gutter, between lines, in the margin, on the next page
      and outside the window. No page-sized rectangle is ever saved.
- [ ] Overlay present after zoom, resize, and scrolling 20 pages away and back.
- [ ] Overlapping highlights, in both themes.
- [ ] Close the PDF, then select text elsewhere in the app: no error.
- [ ] Region image of a formula, a table and a scan: right area, readable, also on
      rotated and cropped pages.
- [ ] Highlight and area without a mouse; the list read by a screen reader.

Devices: iPhone Safari, iPad Safari, the installed iOS app, Android Chrome, and
the installed Android app.

- [ ] Long-press selects; both handles work across lines and columns.
- [ ] A swipe over text or over a highlight scrolls.
- [ ] The system menu does not cover Rainver's actions.
- [ ] Pinch zoom works while area selection is off, and an interrupted area drag
      leaves nothing behind.

## 4. Risks not resolved from sources

1. **Chromium loses the selection at some zooms.** In our bare page, on
   Playwright's Chromium 143 at pixel ratio 1, the same drag collapsed to nothing
   at zoom 0.9, 1.1, 1.15, 1.2 and 1.37. It worked at 1, 1.05, 1.25, 1.3, 1.45,
   1.5, 1.62 and 2. At zoom 1.2 it also failed at pixel ratio 1.25, but not at 2;
   Firefox and WebKit worked. Preventing PDF.js from moving its sentinel element
   did not help. We found neither cause nor report. PDF.js treats Chromium 148 and
   later differently, so current Chrome may be unaffected, and the cause may lie in
   our test page. Fit-width gives such fractional zooms, so check this **first**,
   in Rainver's own viewer.
2. **How often two-column papers have a bad text order.** One paper is no
   evidence. This decides whether character-level selection is needed.
3. **Real phones.** Nothing here was run on iOS or Android. For Android WebView
   and installed apps we found no usable source at all.
4. **Mapping the DOM selection to page text.** The text layer and
   `getTextContent` should give the same characters. Hypothesis tolerates
   whitespace and normalisation differences between them, so exact equality is not
   certain.
5. **When better text geometry ships.** The PDF.js option is merged but was not in
   a release we could install. Its effect on Rainver's build is unknown.
6. **Safari's blend modes** on current iOS, at high zoom.
7. **Threshold values** for merging lines, chosen by reasoning, not by data.
8. **Nutrient and Apryse** are closed source; only their documentation was read.
   Several tracker threads were read in part, and some search summaries were used
   only to find the pages cited.
