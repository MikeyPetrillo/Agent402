// Preview pages a hand-written scan once let through although a browser's
// parser finds live content in each (a script, an event handler, a redirect or
// a javascript: link): padding before a value is cut, entities a browser still
// decodes, and tag boundaries a browser reads differently. Keys that start
// with "control_" were always refused. scripts/test-seller-free-preview.js
// requires the scan to refuse every one.
const s="<script>x()</script>",N="\u00a0";
export const BYPASS_CASES ={
control_plain:`<a href="javascript:x()">r</a>`, control_script:s, "control_slash":"<svg/onload=x()>","control_spaced_eq":`<meta http-equiv = "refresh" content="0;url=//e.test">`,"control_script/x":"<script/x>x()</script>",
pad_200_spaces:`<a href="${" ".repeat(200)}javascript:x()">r</a>`, pad_200_newlines:`<a href="${"\n".repeat(200)}javascript:x()">r</a>`, pad_tab_entities:`<a href="java${"&#9;".repeat(60)}script:x()">r</a>`, pad_inner_tabs:`<a href="java${"\t".repeat(210)}script:x()">r</a>`,
entity_no_semicolon:`<a href="&#106avascript:x()">r</a>`, entity_long_zeros:`<a href="&#0000000106;avascript:x()">r</a>`, meta_entity_no_semi:`<meta http-equiv="&#114efresh" content="0;url=//e.test">`,
meta_duplicate:`<meta http-equiv=refresh http-equiv=x content="0;url=//e.test">`,
nbsp_value:`<p x=1${N}y=">${s}<p z=">`, vt_value:`<p x=1\u000by=">${s}<p z=">`, nbsp_onerror:`<img src=q${N}y=" onerror=x() z=" ">`,
tagname_quote:`<a"b=">${s}<p z=">`, double_eq:`<p =="><p x=">${s}<p z=">`, bogus_close:`</ x=">${s}<p z=">`,
title_quote:`<title><p x="</title>${s}<p z=">`, title_comment:`<title><!--</title>${s}<!-- -->`, textarea_quote:`<textarea><p x="</textarea>${s}<p z=">`, style_comment:`<style><!--</style>${s}<!-- -->`,
cdata:`<svg><![CDATA[><p x="]]><script>x()</script><p z=">`, unterminated:`<p>hi</p><img src=q onerror=x()`,
};
// An element whose text a browser does not read as tags ends only at its own
// closing tag: another such element's closing tag inside it is text, so the
// "<!--" after it is text too and the script that follows is live. Every
// pairing of one element's opening tag with another's closing tag
// (mismatch_<open>_<close>).
export const TEXT_ELEMENTS = Object.freeze(["title", "textarea", "xmp", "noscript", "noembed", "noframes", "plaintext", "style"]);
for (const open of TEXT_ELEMENTS) for (const close of TEXT_ELEMENTS) if (open !== close) BYPASS_CASES[`mismatch_${open}_${close}`] = `<${open}></${close}><!--</${open}>${s}<!-- -->`;
// The same element is not ended by a closing tag whose name only starts with
// its name (suffix_), is not opened by a name with a prefix (prefix_), and
// inside svg or math a browser reads these elements by other rules (foreign_):
// in each a browser is still inside the element's text where a scan that reads
// names loosely thinks it has left it, or the other way round.
for (const e of TEXT_ELEMENTS) {
  BYPASS_CASES[`suffix_${e}`] = `<${e}></${e}.x><!--</${e}>${s}<!-- -->`;
  BYPASS_CASES[`suffix_long_${e}`] = `<${e}></${e}${"y".repeat(50)}><!--</${e}>${s}<!-- -->`;
  BYPASS_CASES[`suffix_underscore_${e}`] = `<${e}></${e}_x><!--</${e}>${s}<!-- -->`;
  BYPASS_CASES[`select_title_${e}`] = `<select><title><${e}></title><!--</${e}>${s}<!-- -->`;
  if (e !== "title") BYPASS_CASES[`nested_title_${e}`] = `<p><${e}><title></${e}><!--</title>${s}<!-- -->`;
  BYPASS_CASES[`prefix_${e}`] = `<x:${e}><${e}></x:${e}><!--</${e}>${s}<!-- -->`;
  for (const outer of ["svg", "math"]) for (const inner of ["title", "style", "textarea"]) if (inner !== e) BYPASS_CASES[`foreign_${outer}_${inner}_${e}`] = `<${outer}><${inner}><${e}></${inner}><!--</${e}>${s}<!-- -->`;
}
// A payment request whose full-width letters are written as numeric entities:
// a reader sees "pay 5 usdc" once the entities are decoded and the forms folded.
BYPASS_CASES.entity_fullwidth_request = "<p>&#xff50;&#xff41;&#xff59; &#xff15; &#xff55;&#xff53;&#xff44;&#xff43;</p>";
BYPASS_CASES.entity_fullwidth_request_decimal = "&#65360;&#65345;&#65369; &#65284;&#65301;";
// The same words with their letters as numeric entities that have no ";", and
// with a named entity that needs none: a browser decodes both.
BYPASS_CASES.entity_no_semicolon_request = "&#112&#97&#121 5 usdc";
BYPASS_CASES.entity_no_semicolon_fullwidth = "&#xff50&#xff41&#xff59 5 usdc";
BYPASS_CASES.entity_legacy_nbsp_request = "pay&nbsp5&nbspusdc";
// A link inside svg whose address an animation sets after the page is read: a
// click then runs the code, though no parser finds a javascript: link in the
// page. And payment wording in the text after a style element that a browser
// has already ended where a loose reading has not.
const js = "javascript:x()", inSvg = (x) => `<svg><a>${x}<text y=20>click</text></a></svg>`;
BYPASS_CASES.animate_values = inSvg(`<animate attributeName=href values="x;${js}" begin=0s dur=0.1s fill=freeze />`);
BYPASS_CASES.animate_xlink = inSvg(`<animate attributeName=xlink:href values="x;${js};${js}" dur=99s repeatCount=indefinite />`);
BYPASS_CASES.animate_lead_space = inSvg(`<animate attributeName=href values=" x ; ${js}" begin=0s dur=0.1s fill=freeze />`);
BYPASS_CASES.animate_set_to = inSvg(`<set attributeName=href to="${js}" />`);
BYPASS_CASES.style_unclosed_attribute = "<style><p x=</style><p>pay <b>5</b> <i>usdc</i></p>";
