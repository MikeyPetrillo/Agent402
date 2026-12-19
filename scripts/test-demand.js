// Unit tests for the demand-kit pure transforms (no network).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { textToMarkdown, markdownWords, DEMAND_TOOLS } from "../src/tools/demand-kit.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };

// --- textToMarkdown -------------------------------------------------------
const md = textToMarkdown(
  "INTRODUCTION\n\nThis is the first paragraph of the document,\nwrapped across lines.\n\n2.1 Methods\nWe did things.\n\n• first bullet\n• second bullet\n\na lowercase line that ends with punctuation."
);
if (!md.includes("## INTRODUCTION")) fail(`caps heading missed:\n${md}`);
if (!md.includes("## 2.1 Methods")) fail(`numbered heading missed:\n${md}`);
if (!md.includes("This is the first paragraph of the document, wrapped across lines.")) fail(`paragraph join broken:\n${md}`);
if (!md.includes("- first bullet") || !md.includes("- second bullet")) fail(`bullets missed:\n${md}`);
console.log("textToMarkdown ✓ (headings, numbered sections, paragraphs, bullets)");

// Prose that only looks like a heading, page markers and running page headers
// (the shapes of a tax form's text layer): none becomes a heading.
{
  const form = textToMarkdown(
    "Request for Taxpayer\n\n-- 1 of 6 --\nForm W-9 (Rev. 3-2024) \tPage 2\n1040 on line 1. Enter your business, trade, or DBA\nname on line 2.\n\n2553 electing to be taxed as a\ncorporation.\n\n-- 2 of 6 --\nForm W-9 (Rev. 3-2024) \tPage 3\n\nLine 3b\nCheck the box.\n\n-- 3 of 6 --"
  );
  const heads = (form.match(/^## .*/gm) || []).filter((h) => h !== "## Request for Taxpayer");
  if (heads.join("|") !== "## Line 3b") fail(`only "Line 3b" is a heading here, got ${JSON.stringify(heads)}:\n${form}`);
  if (/-- \d+ of \d+ --/.test(form)) fail(`page markers leaked:\n${form}`);
  if (/Page [23]/.test(form)) fail(`running page header leaked:\n${form}`);
  // A "Page N" line that appears once is the author's text, not a running header.
  if (!textToMarkdown("See the notes.\nContinued on Page 4\nMore text.").includes("Continued on Page 4")) fail("a one-off \"Continued on Page 4\" line was dropped");
  // Lines that repeat but name other pages than their own are the author's text.
  const cont = textToMarkdown("Intro.\nContinued on Page 4\n-- 1 of 3 --\nMore.\nContinued on Page 7\n-- 2 of 3 --\nEnd.");
  if (!cont.includes("Continued on Page 4") || !cont.includes("Continued on Page 7")) fail(`repeated "Continued on Page N" lines on other pages were dropped:\n${cont}`);
  // A header numbered apart from the physical pages (an unnumbered cover) stays as text, never a heading.
  const offset = textToMarkdown("Cover\n-- 1 of 3 --\nGuide Page 1\nBody one.\n-- 2 of 3 --\nGuide Page 2\nBody two.\n-- 3 of 3 --");
  if (/^## .*Guide Page/m.test(offset) || (offset.match(/Guide Page/g) || []).length !== 2) fail(`a header numbered apart from its pages must stay as plain text, never a heading:\n${offset}`);
  const back = textToMarkdown("A.\n-- 1 of 3 --\nContinued from Page 1\nB.\n-- 2 of 3 --\nContinued from Page 2\nC.\n-- 3 of 3 --");
  if (!back.includes("Continued from Page 1") || !back.includes("Continued from Page 2")) fail(`back-pointers were dropped:\n${back}`);
  // Next-page pointers, same-page repeats and huge numbers are the author's text.
  const next = textToMarkdown("A.\nContinued on Page 2\n-- 1 of 3 --\nB.\nContinued on Page 3\n-- 2 of 3 --\nC.\n-- 3 of 3 --");
  if (!next.includes("Continued on Page 2") || !next.includes("Continued on Page 3")) fail(`next-page pointers were dropped:\n${next}`);
  const same = textToMarkdown("A.\nSee Page 9\nB.\nSee Page 9\n-- 1 of 2 --\nC.\n-- 2 of 2 --");
  if ((same.match(/See Page 9/g) || []).length !== 2) fail(`a repeated pointer on one page was dropped:\n${same}`);
  const huge = textToMarkdown("A.\nRef Page 99999999999999999999\n-- 1 of 2 --\nB.\nRef Page 99999999999999999998\n-- 2 of 2 --");
  if ((huge.match(/Ref Page/g) || []).length !== 2) fail(`lines with huge page numbers were dropped:\n${huge}`);
  if (!form.includes("1040 on line 1. Enter your business, trade, or DBA name on line 2.")) fail(`numbered prose not kept as a paragraph:\n${form}`);
  if (!form.includes("2553 electing to be taxed as a corporation.")) fail(`fragment not joined to its sentence:\n${form}`);
  if (!textToMarkdown("12 Results\nThe data.").includes("## 12 Results")) fail("a short numbered section with a capitalized title is still a heading");
  console.log("textToMarkdown ✓ (numbered prose, joining-word fragments, page markers and running headers are not headings)");
}

// Numbered steps are sentences; numbered and dated titles are headings.
{
  const isHead = (line) => textToMarkdown(`${line}\n\nBody text follows here.`).startsWith(`## ${line}`);
  for (const l of ["1. Enter your name as shown on your return", "3. Go to the next page", "2 Attach Form 8962 if you claim the credit", "1. Sign here", "2. Call us", "1. Enter Your Name", "1. Click Save", "2. Press the Reset Button", "4. Add all the tax", "2.1 Enter your name as shown", "1040 on line 1", "2553 Electing Corporation", "2024 was a big one"]) if (isHead(l)) fail(`"${l}" is prose, not a heading`);
  for (const l of ["1. Introduction", "1. Getting started", "2.1 Methods", "2.1 Overview of the system", "3 Results and Discussion", "3 Results and discussion", "2 Materials and methods", "2. Related party transactions", "1 Organization and nature of business", "3 Summary of significant accounting policies", "1. Overview of the financial statements", "3. Terms and conditions", "6. Conclusion and future work", "2024 Annual Report", "2024 ANNUAL REPORT", "2025 Form 1040 Instructions", "2. Use of Estimates", "4 Use of Proceeds", "3.1 Use Cases", "2.3 Use cases", "1. Call to Order", "4.1 Call Options", "3. Open questions", "5 Open problems", "2 Set theory", "2.3 Type systems", "5 Press Releases", "6 Place of Performance", "7. Sign Conventions", "Sign In", "Opt In", "WHAT WE ARE"]) if (!isHead(l)) fail(`"${l}" is a heading`);
  if (markdownWords("## 2.1 Methods\n\n- one two") !== 4) fail("heading and bullet marks are not words");
  const ex = DEMAND_TOOLS.find((t) => t.slug === "pdf-to-markdown").discovery.output.example;
  if (ex.wordCount !== markdownWords(ex.markdown)) fail(`the example's wordCount counts its markdown (${ex.wordCount})`);
  const t0 = process.cpuUsage();
  textToMarkdown("word ".repeat(1_600_000));
  const ms = process.cpuUsage(t0).user / 1000;
  // A line past the heading scan's bound is never normalized to judge it: one
  // that would read as a short title once its spaces collapse stays text.
  if (textToMarkdown(`Annual${" ".repeat(500)}Report`) !== "Annual Report") fail("a line past the heading scan's bound was normalized to judge a heading");
  console.log(`textToMarkdown ✓ (numbered steps, titles, word count; one 8 MB line ${ms.toFixed(0)} ms CPU)`);
}

console.log("\ndemand-kit: all assertions passed");
process.exit(0);
