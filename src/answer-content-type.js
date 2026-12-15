// Whether a route's answer is text or bytes, read from its content type: the
// one rule the connector's loopback (src/mcp-mpp.js) and the async job store
// (src/async-jobs.js) share. Text (JSON, text/*, XML, JavaScript, NDJSON,
// YAML; no type at all) is read as UTF-8; everything else (any image, an SVG
// included as before, audio, video, a zip, a PDF, octet-stream) is kept as
// bytes, since decoding a zip as UTF-8 garbles it. No imports.
export function isTextualContentType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!type) return true;
  if (/^(image|audio|video)\//.test(type)) return false;
  return /^text\//.test(type) || /(^|\+|\/)(json|xml)$/.test(type) || /^application\/(javascript|x-ndjson|ndjson|yaml|x-yaml)$/.test(type);
}
