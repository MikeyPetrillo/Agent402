// The named operations the HTML worker runs (./html-worker.js), and the same
// dispatch runHtml() uses when it is already off the main thread. Every
// payload and result is plain data.
import { articleFromHtml, pageMetaFromHtml, pageContentFromHtml, markdownFromHtml } from "./html-parse-ops.js";
import { visibleTextFromHtml } from "./page-change-text.js";
import { emailHtmlReport } from "./email-guard-html.js";
import { feedFromXml, xmlToJsonText, checkSelector } from "./xml-dom-ops.js";
import { htmlNestingDepth, nestingRefusal, htmlOfJob, HTML_MAX_NESTING } from "./html-nesting.js";

let toolHandlers = null;

/**
 * Run one operation. Markup nested past the bound the tools read is refused
 * before the parse (./html-nesting.js).
 */
export async function runOp(op, p = {}) {
  const job = htmlOfJob(op, p);
  if (job && htmlNestingDepth(job[0]) > HTML_MAX_NESTING) throw nestingRefusal(job[1]);
  return runOpUnchecked(op, p);
}

async function runOpUnchecked(op, p = {}) {
  switch (op) {
    case "article": return articleFromHtml(p.html, p.url, { dates: p.dates === true });
    case "meta": return pageMetaFromHtml(p.html, p.url);
    case "pageContent": return pageContentFromHtml(p.html, p.url, p.format);
    case "markdown": return markdownFromHtml(p.text, p.mode);
    case "visibleText": return visibleTextFromHtml(p.html, p.url, p.selector);
    case "emailHtml": return emailHtmlReport(p.html);
    case "feed": return feedFromXml(p.text, p.finalUrl, p.limit);
    case "xmlToJson": return xmlToJsonText(p.text);
    case "selector": return checkSelector(p.selector);
    case "tool": {
      // The html-kit tools' own handlers (the catalog entries wrap them in runHtml).
      toolHandlers ||= (await import("./html-kit.js")).HTML_TOOL_HANDLERS;
      const handler = toolHandlers[p.slug];
      if (!handler) throw Object.assign(new Error(`unknown HTML tool ${p.slug}`), { statusCode: 500 });
      return handler(p.input || {});
    }
    default: throw Object.assign(new Error(`unknown HTML operation ${op}`), { statusCode: 500 });
  }
}
