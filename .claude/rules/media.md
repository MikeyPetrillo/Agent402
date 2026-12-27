---
paths:
  - "src/tools/pdf*.js"
  - "src/tools/office-*.js"
  - "src/tools/ocr-kit.js"
  - "src/caller-turns.js"
  - "src/caller-places.js"
  - "src/tools/media-kit.js"
  - "src/tools/video-join-kit.js"
  - "src/tools/render.js"
  - "src/tools/render-static.js"
  - "src/tools/render-expand.js"
  - "src/tools/frame-diff.js"
  - "src/tools/child-env.js"
  - "src/tools/image-*.js"
  - "src/tools/picture-input.js"
  - "src/tools/page-images.js"
  - "src/tools/room-rows.js"
  - "src/inline-image.js"
  - "src/tools/markdown-*.js"
  - "src/tools/edgar-offthread.js"
  - "src/tools/edgar-parse-worker.js"
  - "src/tools/edgar-xml.js"
  - "scripts/fetch-tessdata.js"
  - "Dockerfile"
---

# Media and documents

Loaded when a media, document or worker-pool tool file is read.

- **Media and documents:** the OCR language data is baked into the image at build
  (`scripts/fetch-tessdata.js`, pinned and hash-checked; `OCR_TESSDATA_DIR` overrides the
  directory), so `image-ocr` never fetches a model at request time; an engine that does not
  start within `OCR_INIT_TIMEOUT_MS` (default 30000) answers 503. **OCR turns:** one image
  over `OCR_LARGE_PIXELS` (16 MP) is in an engine at a time, in an engine of its own that is
  terminated when the image is done; smaller images run one at a time on their language's worker;
  at most `OCR_WORKER_MAX` (3) engines run at once. Turns are fair across callers
  (`src/caller-turns.js`; a caller is `ocrCallerOf`: signed payer, credits key, Tempo sender, else
  the client address, every key counted): images are read in arrival order, a caller's later
  images standing where its earlier one left the engine, so one caller's run of images (from one
  wallet, several wallets behind one address, or one wallet from several addresses) waits behind
  what other callers sent meanwhile. An image holds its engine `OCR_RUN_MAX_MS` (120 s) at most
  and never past the time its call can be answered and settled (the CDN window, the payment
  authorization's life; 422 `image-too-slow`), `OCR_TURN_MS` (30 s) once
  another caller's image waits for that engine when its own caller has used an engine in the last
  `OCR_FRESH_WINDOW_MS` (ten minutes, every key, answered or not; it gives way with a retryable
  503; a caller's first image in that window is never asked to give way), and only while its
  caller's connection is open (499). Engine time that ends without an answer counts
  `OCR_UNPAID_WEIGHT` (4) times against that caller's place in line. A call waits in line
  `OCR_LARGE_WAIT_MS` (one whole run and the engine's retirement, 135 s, never past its own
  call's time), then a 503 with Retry-After,
  and keeps its place for the retry (a ticket, two minutes, renewed by each retry); no call that
  arrives later is read ahead of it. The line holds `OCR_QUEUE_MAX` (64) images, `OCR_LARGE_QUEUE_MAX` (8) of them
  large, and `OCR_QUEUE_MAX_BYTES` (96 MB). At that bound a caller that already holds a place is
  the one refused (a 503 that says its own images wait), and a caller holding nothing is admitted
  over it, nobody giving way, up to the hard bound: `OCR_QUEUE_HARD_MAX` (128) images,
  `OCR_LARGE_QUEUE_HARD_MAX` (16) large, `OCR_QUEUE_HARD_MAX_BYTES` (144 MB, the most the waiting
  images hold in memory). Only at the hard bound does a caller holding nothing take a place: the
  newest of the party holding the most (the caller whose own key holds the most, then the address
  holding the most, while one holds several; never from a caller holding one place while another
  party holds several), then whatever stands behind its kept place; with one place each nobody
  gives way and the caller arriving is refused (`src/caller-places.js` `admit`). A buyer is never
  answered busy for sharing an address with other buyers short of the hard bound. A request that names no caller (unsigned, behind a CDN edge with no
  proof of its client: `ANONYMOUS_CALLER`, `src/dispatch-caller.js`) shares one key. On the
  free tier the caller is the client address. Suite: `scripts/test-ocr-crash.js`. PDF transforms
  (`src/tools/pdf-ops.js`) run in a fresh worker thread per call (`pdf-offthread.js`,
  `pdf-worker.js`) with a heap limit, a decoded-stream cap and a deadline that terminates it
  (422). PDF text extraction (`pdfToText`: pdf, pdf-to-markdown, pdf-summarize) runs pdf.js in
  a pool of its own (`runPdfText`, `pdf-text-worker.js`): up to `PDF_TEXT_WORKERS_MAX` (4)
  long-lived workers, started on first use with pdf-parse loaded once each, idle ones retired
  after 60 s except the last; its own admission budget (64 waiting soft, 128 and 640 MB hard,
  per caller as above); each job under the heap limit, the transforms' decoded-stream cap and a 30 s
  deadline that terminates its worker (422), which the next job replaces. The cap is one constant
  and one wrapper (`src/tools/pdf-decode-cap.js`, `PDF_DECODE_CAP_BYTES`, 128 MiB) around each
  library's `DecodeStream.prototype.ensureBuffer`: pdf-lib's in `pdf-worker.js`, and pdf.js's in
  `pdf-text-worker.js`, whose load hook (that thread only) adds the class to pdf.js's worker module
  exports and sets it as `globalThis.pdfjsWorker`; a pdf.js build without the class answers 500,
  never an uncapped parse. images-to-pdf holds a call's PNG pixels together to
  `IMAGES_TO_PDF_MAX_PNG_PIXELS` (`src/tools/pdf-ops.js`; pdf-lib decodes each PNG to RGBA and keeps
  it to the save), counted from the headers as each image is read and again before the first decode
  (413); JPEG pages are embedded as sent and not counted. A document that makes pdf.js spin never holds the
  event loop; no pdf.js or pdf-parse code runs on the main thread. Suite:
  `scripts/test-pdf-text-offthread.js`. The Office builders (`xlsx-create`, `docx-create`, `pptx-create`; `src/tools/office-ops.js`)
  run in a small worker pool (`office-pool.js`, `office-worker.js`): `OFFICE_WORKERS_MAX` workers
  (default 2), at most `OFFICE_QUEUE_MAX` calls waiting (default 16; past it a 503 with
  Retry-After), a 15 s deadline that terminates the worker (422), idle workers retired after 30 s.
  ffmpeg and ffprobe pass an audio-only `-codec_whitelist` before `-i`, so no video decoder
  opens. The transcription tools' header probe (`src/tools/audio-probe.js`) counts a WAV, AIFF, FLAC
  or MP4 file's chunk, block and box headers first (`CONTAINER_HEADERS_MAX`, 65,536) and never parses
  one past it; the parse runs in a pool of two long-lived workers (`audio-probe-worker.js`, started on
  first use, retired after 60 s idle, the restricted thread env and a heap limit), the bytes copied in
  2 MB slices between turns and transferred, under a 5 s deadline from the call: a probe waits for a
  worker inside it, and one still parsing at it answers null and its worker is terminated (the next
  probe starts a fresh one). A refused or timed-out probe answers null and the file is measured by
  decoding. Suite: `scripts/test-audio-probe-bound.js`. Filer-written EDGAR documents: a 13F information table
  is refused past `EDGAR_13F_MAX_BYTES` (64 MB; from index.json's size, Content-Length, then the
  count) and parsed in a two-worker pool (`edgar-offthread.js`, `edgar-parse-worker.js`; the
  restricted thread env, a heap limit, 200,000 rows at most, rows back 2,000 per message) under
  `EDGAR_PARSE_DEADLINE_MS` (8 s) from the call; the dossier's and filing watch's document text
  run there too. Every other form read is capped at `EDGAR_XML_MAX_BYTES` (4 MB) and read with the
  linear readers in `edgar-xml.js`, never a lazy `[\s\S]*?` expression. Suite:
  `scripts/test-edgar-xml-bounds.js`. html-frames runs in its own jitless browser; a payer's failed documents are bounded to
  `HTML_FRAMES_FAIL_MAX` (default 5, per replica) per `HTML_FRAMES_FAIL_WINDOW_MS` (10 minutes),
  then a 429 with Retry-After. ffmpeg, ffprobe and Chromium start with `childEnv()`
  (`src/tools/child-env.js`), an allowlist of environment variables, so no key reaches a child
  process (defense in depth: a same-user child can still read its parent's environment).
- **Join clips (`video-join`, `src/tools/video-join-kit.js`):** 2 to 8 https H.264 MP4 clips read through the fetch
  guard (12 MB each, 24 MB and 60 s together, one picture size), each remuxed by stream copy (demuxer `mov` named,
  `AUDIO_DECODERS` before every `-i`, `-c:v copy`, picture mapped first) into an MP4 segment of its own on one 90 kHz
  timescale (each held to its clip's length and to what is left of the answer cap), the segments read in order by
  the concat demuxer (an ffconcat list of relative names written through the private-file helper, safe mode on,
  formats held to `concat,mov`; its auto_convert puts each segment's own SPS and PPS in band, so clips from different
  encoders join) and muxed once into an MP4 (`-fs` one past its 48 MB answer cap, sized before it is read). Clip sound
  is copied when every clip's AAC has one sample rate and channel count (the demuxer needs one time base per stream),
  else encoded once to 48 kHz stereo AAC. Never MPEG-TS: ffmpeg 5.1 (the production image's) learns a TS stream's
  picture size only by decoding, which the list refuses ("dimensions not set"). A failed run reports ffmpeg's cause
  (`ffmpegCause`: the first line past the decoder refusals), never only the bare last line. No video decoder
  opens on that path (`scripts/test-ffmpeg-novideo.js` reads its three runs). A voiceover runs the `tts-lite`
  handler in process after every clip is read and checked, so its settle point comes after the buyer's own checks;
  captions are a WebVTT sidecar, a `mov_text` track (`soft`), or burned in (`burn`, off unless `VIDEO_JOIN_BURN=on`:
  the one run that decodes, `BURN_DECODERS` h264 and png, captions drawn by Jimp's bitmap fonts, libx264 re-encode,
  30 s at most). Clips are read before the join slot, all of a run's within 20 s (`READ_BUDGET_MS`; a dripping host is cut
  there, 422), each run holding one clip's bytes against `READ_INFLIGHT_MAX_BYTES` and the large-body budget, at most
  `READS_PER_CALLER` (2) runs reading or waiting per caller key (else 503). Past the eight read places a run waits
  for one (`READ_WAIT_MS`, 25 s) in fair turns (`src/caller-places.js` `admit`, `READ_QUEUE_MAX` 8, hard 16): at the
  line's bound a caller already holding a place is answered busy and a newcomer is queued over it; a freed place goes
  to the waiter with the fewest places under any key, an address counted under its own key and its wider networks (`withNetworkKeys`, `networkGroupKeys` in `src/dispatch-caller.js`: an IPv6 /64's /56 and /48, an IPv4 /24), so one delegation is one party for that order and at the hard bound. The slot holds only the ffmpeg work: one join at a time
  per process, in fair turns across callers (`src/caller-turns.js`), four waiting 20 s at most, then 503 with
  Retry-After. Each clip's copy is held to its own length (`-t`) and what is left of the answer cap (`-fs`), sized
  and appended by stream (`scripts/lib/mp4-repeat-frame-clip.js` builds the clip that repeats one frame). Example clips: `assets/fixtures/sample-clip-*.mp4`
  (`scripts/build-clip-fixtures.js`). Suite: `scripts/test-video-join.js`.
- **Answer size:** a tool that answers with bytes a converter wrote holds them to its cap in
  `src/tools/answer-cap.js` (`ANSWER_CAPS`: the audio tools 60 MB, the PDF tools 40 MB, images the
  bound their pixel cap sets; a tool with a cap of its own is in `ANSWER_CAPS_ELSEWHERE`), checked
  before the bytes are read or turned into base64; past it the answer is a 413 naming the limit.
  `audio-convert` and `audio-normalize` read the declared length first (ffprobe) and refuse before
  the encode a file whose MP3 would pass the cap, projected at the bitrate the encoder writes for
  the file's sample rate; ffmpeg gets `-fs` one byte past the cap and the output is sized
  (`readFileWithin`) before it is read, which holds a file whose headers understate its length. A
  new converter tool gets a row in one of the two tables. Suite: `scripts/test-answer-cap.js`.
- **Render without a browser:** `src/tools/render-static.js` fetches the page through `safeFetch`
  (8 s) and answers from its served HTML (`rendered: false`) when the verdict allows it: at least
  `STATIC_MIN_WORDS` (50) words, no empty single-page-app mount, no hydrated components, no
  noscript JavaScript notice beside under 300 words. Every other outcome, a refused or failed
  fetch included, runs the browser path unchanged. The markers are read from the first
  `STATIC_SCAN_MAX_CHARS` (256 KB) with bounded attribute reads, so a crafted page cannot hold the
  serving thread (`scripts/test-render-static.js` times it). `RENDER_STATIC_READ=off` (unset = on)
  sends every page to the browser.
- **Render's expand option:** `expand: true` (`src/tools/render-expand.js`) always takes the browser
  and, before the read, opens closed details, clicks tabs, `aria-expanded="false"` controls and
  buttons or links named by `EXPAND_WORDS` (whole words), reads each revealed panel (its
  aria-controls target, a dialog that opened, else the lines that appeared), and closes a dialog
  it opened (Escape, then its close control). It runs in an isolated world; a link that leaves the
  page or opens a window and a form's submit are never clicked; while it runs the main frame's
  navigation is answered 204 (the page stays), a request that is not GET or HEAD is refused, and
  every other request a click starts still meets the context guard and the egress proxy. Bounds:
  `EXPAND_LIMITS` (60 clicks, at most 20 s and never past the run's deadline less a 10 s reserve,
  three scans, a cap per panel and on all revealed text); `expanded` reports clicks, panels,
  skipped (with reasons) and truncated. Suite: `scripts/test-render-expand.js`.
- **Markdown:** one renderer configuration (`src/tools/markdown-render.js`: heading ids) serves
  `markdown-to-html`, the guide pages and the docs pages, so a document renders to the same bytes
  everywhere. The tool renders a document of up to `MARKDOWN_INLINE_MAX_CHARS` (2,500) characters
  on the serving thread and a longer one in its own two-worker pool (`markdown-pool.js`,
  `markdown-worker.js`), never in the HTML pool: one lane for ordinary documents, one for those a
  one-pass estimate reads as costly, each with its own waiting room (512 ordinary documents; a
  costly one is admitted only while the renders ahead of it fit in 30 s, else a 503 with
  Retry-After for that lane alone). The estimate is only a first sort: a render that started as
  ordinary gets `ORDINARY_BUDGET_MS` (1 s from the worker's start signal); past it the worker is
  ended and the document moves to the costly lane and starts again there (a 503 with Retry-After
  when that room is full), and the ordinary lane takes a spare worker kept started for it (a loaded one first; one spare
  per budget the slowest of the last four loads took, plus one, at most `SPARES_MAX` (4), since a
  busy host can take longer than the budget to load a worker; `scripts/test-markdown-spares.js`). The
  ordinary room is fair by caller (`req.ip`, which the handler passes): the next document comes
  from the caller that has used the least worker time, level callers take turns, and one address
  holds at most `ORDINARY_CALLER_MAX` (128) places. A costly render gets 10 s from its start
  signal; past it the worker is terminated and the answer is a 400 that names the deadline.
- **Image headers:** the source-pixel cap is read from the container header, so
  `src/tools/image-headers.js` holds each format to the field its decoder sizes from: one PNG
  IHDR, and it comes first; one JPEG frame header on the marker chain, with the cap also handed
  to the JPEG decoder (`maxResolutionInMP`), which applies it to whichever frame header it acts
  on; GIF frame 0 inside its screen, checked and decoded by one reader of ours
  (`src/tools/gif-first-frame.js`: nothing past the first image is read, and a code its table does not
  define or a minimum code size past 8 is refused).
  `assertInflateWithinDeclared` runs in the worker and bounds the inflate of an interlaced PNG.
  No WebP decoder is installed. The pool's call (`mainThread`) holds its own work to a fixed
  budget (4,096 TIFF entries and strip rows, a 256 KB GIF, no per-chunk state for a PNG) and leaves a larger file
  to the worker, which runs the whole check before it decodes. `scripts/test-image.js` ends
  with a seeded fuzz of every format (300 mutated files each, about a second).
- **Picture input:** a tool that takes one picture from a caller reads it through `src/tools/picture-input.js`
  (`pictureInput`, or `pictureSourceOf` then `readPicture`): base64, a data: URL, an https URL read by `safeFetch` under
  the byte cap (counted after decompression), or an MCP image block, embedded resource or https resource link; PNG or
  JPEG from the bytes, one header, sides and pixels inside the caller's caps, never decoded. `v1-images-edit` reads its
  references this way (a URL is read in the handler, after the key check and before the first link, so a bad URL is the
  caller's 4xx), and so does `image-animate` (its pixel-data check, `assertAnimatePixelsReadable`, rides in `check`); a
  tool's own extra check rides in `check` (`scripts/test-picture-input.js`).
- **Video links** (`src/tools/llm-images-fast-kit.js` `VIDEO_LINKS`): each model makes only its listed lengths and shapes
  (`durations`, `aspects`), priced from its own per-second rows (`videoRateKey`, `videoImageKey`; the default 4 s silent
  clip on the first model keeps its own rows). The next model is tried only after a submit 4xx other than 401, 402 or 403
  (never billed); a 5xx, a network error or a failed job ends the call. An animated picture keeps its shape where a model
  makes it, else the nearest, named in `aspect_note`. `v1-videos-clip-lite` (`VIDEOS_CLIP_LITE_LINK`) is a link of its own outside that list:
  one model at 480p on its own per-second row (`VIDEOS_CLIP_LITE_COST_KEY`), no failover, so a failure is an error and never a dearer
  model. Suites: `scripts/test-video-options.js`, `scripts/test-clip-lite.js`.
- **Image codecs:** the image tools use the Jimp class in `src/tools/image-codecs.js` (`loadJimp`), never
  `import "jimp"`: it keeps our GIF reader and the jpeg-js codec, since jimp's own JPEG codec (2.2 on)
  halves color resolution below quality 90. `scripts/test-jimp-zod.js` pins the output bytes.
- **HEIC:** off unless `HEIC_DECODE=on` and the decoder package is installed (`libheif-js`
  is an optional dependency: `npm ci --omit=optional` leaves the HEVC decoder out, and the
  switch then reads off; the image keeps it, since `--omit=optional` would also drop the
  platform binaries other packages need and the switch is flipped without a rebuild)
  (`src/heic-switch.js`, read only through
  `heicDecodeEnabled()`; `withHeic()` adds "heic" to a kit's inline formats). Off, a HEIC photo
  sent to a tool that decodes pixels answers 415 from `decodableImage` / `decodeHeic` before the
  decoder module or a thread is loaded, asking the caller to convert it to JPEG or PNG on their
  own device (this server never converts it), and no description, schema or changelog line
  offers HEIC (the changelog entry has `shownWhen`). image-exif reads HEIC EXIF either way. On:
  `src/tools/image-heif.js` reads a HEIF file's boxes on the main thread (bounded box,
  item and extent counts, every length against the file) and refuses before any decode: a primary
  image that is not HEVC (`hvc1`) or a grid of HEVC tiles (415), a declared size past the tool's
  caps for the primary, the grid's output and every other image item (413), a grid whose tiles
  do not cover its canvas the way the format lays them out (413) or do not match its layout (400),
  and coded data outside the file (400). The decode (`image-heif-worker.js`, libheif and libde265
  compiled to WebAssembly, the `libheif-js` package, LGPL-3.0, notice in THIRD_PARTY_NOTICES.txt)
  runs in a fresh worker thread per image with a fresh decoder instance (nothing one image left in
  the decoder's memory reaches the next), its linear memory held to 48 MB plus 8 bytes a declared
  pixel (512 MB at most; a grow past it fails the decode, 422), a 15 s deadline that terminates
  the thread (422), a total per decode of that ceiling plus 9 bytes a declared pixel (the
  encoder's rows and output, `heicDecodeMemoryBytes`) refused 413 past 960 MB and running decodes
  held together to the same 960 MB, the decoded plane encoded in place and the output transferred,
  not copied; at most two at once and the per-caller admission of the
  other pools (8 waiting, 12 at the hard bound, 503 with Retry-After past it). One call that
  decodes several photos (images-to-pdf) passes one `heicCallBudget()` to each decode: together
  they hold a slot `HEIC_CALL_BUDGET_MS` (30 s) at most, each decode's run cut to what is left and
  to the run's ceiling (422 naming the bound; a ceiling cut is a 504), and each photo queues behind
  jobs already waiting. A caller whose connection closed and whose call is no longer charged
  (`currentCallerLeftSignal`) leaves the line and its running decode ends (499). It answers PNG
  (JPEG for images-to-pdf), which the tool reads under its own caps; `decodableImage`
  (`src/inline-image.js`) is the one call a tool makes. image-exif reads the EXIF item from the
  boxes (`heifExifBuffer`) and decodes nothing. The decode runs on a paid call only:
  `decodableImage` reads `currentCallUnpaid()` itself, so a proof-of-work, trial or free
  connector call and a first-call allowance grant answer 415 (`heic-needs-paid-call`) on every
  tool, and a route in `HEIC_DECODING_SLUGS` (`src/heic-switch.js`) takes no allowance grant while
  the switch is on; a tool that gains a HEIC decode is added to that list. The decoder is not
  ffmpeg (whose whitelist stays audio-only). Suites: `scripts/test-image-heic.js` (switch on),
  `scripts/test-heic-switch.js` (off), `scripts/test-heic-free-paths.js` (no free path decodes).
- **TIFF:** the tools use the first image, so `tiffLayout` reads that one directory the way the
  decoder does and bounds it (pixels, sample bytes, tile, tag value counts against the file's
  length), and the decoder is given `tiffDecoderView`: a copy of the file in which that
  directory is the only one, sub-directory and maker-note tags carry an unused tag number
  (stored, never followed), and byte counts stop at the end of the file. Those edits land in
  the directory, which a file can also point its own values at, so `tiffSettledView` checks
  the view again as the decoder will read it and refuses one that does not settle. Multi-page files,
  maker notes and raw-sensor pages decode to the same pixels as before. In the worker,
  a strip table may list no more strips than the page's rows hold, nor more bytes than twice
  the file; `assertTiffStreams` inflates each deflate strip under its own rows and all of them
  under the page, stops at the first strip that does not inflate (a failed inflate keeps its
  zlib buffer until the next collection), and caps every frame
  header an embedded-JPEG decoder could read (compression 6, 7, 34892; a raw byte scan of the
  ranges the decoder copies). CCITT pages (2, 3, 4) are decoded in a one-shot child process
  (`image-child.js`, started with `childEnv()`, a 96 MB heap ceiling and a deadline inside the
  job's): that decoder's row buffer grows with the data, so only the ceiling bounds it, and
  reaching it ends the child alone (400). Compressions 9 and 34316 answer 400: their decoders
  size buffers from fields inside their own stream. A new decoder path gets a reader that
  follows the decoder, a small-file test and a decode of the format's ordinary shapes
  (`scripts/test-image.js`).
- **Transcription length:** the per-tier cap of `transcribe` and `transcribe-pro` holds the longer of the duration a
  file's headers declare and the length its audio measures. `measureAudio` (`src/tools/media-kit.js`) decodes the first
  audio stream to nowhere with ffmpeg (audio-only whitelist) and answers `{ seconds }`, `{ undecodable }` or
  `{ unavailable }`. Its pool holds one decode per CPU the process may use (`os.availableParallelism()`, held to 2..8;
  `AUDIO_DECODE_SLOTS`, 1 to 64, overrides it). Its queue follows the OCR line's two-bound rule (`src/caller-places.js`):
  `MEASURE_QUEUE_PER_SLOT` (4) waiters a slot holding at most 200 MB, where a caller that already holds a slot or a place
  is the one answered busy and a caller holding nothing is queued over the bound; the hard bound is
  `MEASURE_QUEUE_HARD_PER_SLOT` (8) a slot and one and a half times the bytes (300 MB at most), and only there does the
  newest place of the party holding the most go to a newcomer (`scripts/test-media-input-args.js`).
  A transcription call passes `deadlineAt` (`decodeDeadlineAt` in
  `src/tools/stt-kit.js`: the route's payment-window budget, the CDN answer window and the payment authorization,
  whichever ends first, less the upstream's whole cap, 60 s or 120 s diarized): it waits for a slot while that still
  leaves a 10 s decode, and its decode may run to it (at most 60 s). A caller without one waits 5 s and decodes for 10 s.
  A PCM WAV (PCM, float, A-law, mu-law; one fmt chunk whose fields agree, 8 kHz or more) whose bytes over 8,000 a
  second fit the cap is sent as it came with no decode (`pcmWavMaxSeconds`); every compressed codec can hold silence in
  a few bytes, so its bytes bound nothing and it is always decoded. `prepareAudioWithinCap` (`src/tools/stt-kit.js`): a
  measured file inside the cap goes byte for byte when its container is on the upstream's list (flac, mp3, mp4/m4a,
  ogg, wav, webm), else as 16 kHz mono FLAC (`transcodeSpeech`, same pool and deadline). Unmeasured, a lossy audio-only
  file whose bytes alone play past the cap is the 422 (`byteFloorApplies`); any other file is cut at the cap with
  `-t`, and a cut that reached the cap is what is sent, the answer carrying `trimmedToCapSeconds` and
  `durationUnconfirmed: true`. A file ffmpeg cannot decode is a 400 (format unreadable, no upstream call); a decoder that
  cannot run (no slot in the time the budget leaves, deadline, no ffmpeg) is a retryable 503 with no upstream call. The unmeasured count since boot
  is `transcriptionUnmeasured.sinceBoot` on `/__operator/tool-failures.json`. Suite: `scripts/test-stt-cap.js`.
- **Subtitles (`format: "srt"`):** every transcribe route takes `format` (`json` default, `srt`; a form field on the
  multipart wire; any other value is a 400 before the audio is fetched). `srt` is served on the word-timestamp path, as
  `diarize:true` is (not with a named `model`), and the JSON answer also carries `srt`, cut from `words` by
  `src/tools/srt-cues.js` (pure code: a cue ends at a pause, a sentence end, a speaker change, two lines of 42 or seven
  seconds). One upstream call behind the same settle point; price and published example unchanged. A change to a
  flagship tool's schema or description regenerates `mcp/server.json` (`node scripts/mcp-registry-tools.js --write`).
  Suite: `scripts/test-stt-srt.js`.
- **Thirty-minute tier (`transcribe-long`, `POST /api/transcribe-long`):** listed and served only with
  `TRANSCRIBE_LONG=on` (off by default; `src/tools/stt-kit.js` `sttLongEnabled`, env-gated in
  `scripts/published-slugs.js`). An audio URL only (a job replays a JSON body). Its price is the margin rule's
  (the cent at or above 30 minutes at the dearer model's rate over `STT_MARGIN`, pinned by test-stt-cap). A
  converted file goes as 16 kHz mono Opus in Ogg (`SPEECH_CODECS`, `src/tools/media-kit.js`): thirty minutes of
  FLAC can pass the 25 MB upload limit. Its upstream cap is 140 s per path (`sttUpstreamCapMs`), its run budget
  230 s (`EVM_RUN_SECONDS`, the fetch, the decode and that cap), and it is long-running (EVM exact only,
  `LONG_RUNNING_SLUGS`); past the CDN answer window it runs as a job. The other tiers' over-cap refusal and the
  pro description name it only while the switch is on. The upstream's time on a thirty-minute file is measured
  by one supervised paid run before the switch goes on.
- **Image generation moderation:** the three GPT Image tiers (`src/tools/image-gen-kit.js`) send
  `moderation: "low"` unless the caller sends `"auto"` (any other value is a 400 naming the field).
  A 400 whose OpenAI error names the `moderation` parameter (`error.param`, or an
  unknown/unsupported-parameter code quoting it) sends the same request once more without the
  field (never a loop; one console line per boot). A content-check refusal (`moderation_blocked`
  or a "safety system" message) is a 400 with a plain rephrase message, never retried and never
  sent to another model or provider. Renders and refusals by level and the fallback count since
  boot are `imageGenModeration.sinceBoot` on `/__operator/tool-failures.json` (counts only). The
  `/v1/images/*` routes ride the OpenRouter image links and do not send this parameter.
  Suite: `scripts/test-image-gen-kit.js`.
- **Image questions and page images:** `image-describe` (`src/tools/image-describe-kit.js`) makes one v1-chat call a
  picture, priced per picture; every picture is read and checked (robots.txt, the fetch guard, bytes, declared pixels)
  before the first model call, only `VISION_MODELS` are tried (the tier's failover can end on a model that reads no
  images), and a reply flagged `identifiesPerson` is withheld. A failed picture is a named row, left out of an `upto` or
  credits charge (`setActualCharge` with `credits: true`). `page-images` (`src/tools/page-images.js`) reads the page from
  an isolated world, and while it clicks the page may neither navigate nor send anything but GET and HEAD; each bound it
  meets is named in `notReached`. The `room-types` pack adds rows in the page's own words (`src/tools/room-rows.js`,
  "not listed" otherwise). Suites: `scripts/test-image-describe.js`, `scripts/test-page-images.js`.
