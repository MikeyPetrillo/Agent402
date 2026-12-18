// Remove one header from an incoming request: from req.headers, from
// req.headersDistinct and from req.rawHeaders.
//
// Node builds req.headersDistinct lazily from req.rawHeaders and the header
// count it cached when it parsed the request. Shortening rawHeaders before
// that view is built makes the build read past the end of the array and
// throw (TypeError: reading 'toLowerCase' of undefined) in whatever reader
// touches it first. So both views are built first and the name is then
// removed from each.
export function dropRequestHeader(req, nameLc) {
  if (!req || typeof req !== "object") return;
  let distinct = null;
  try { distinct = req.headersDistinct; } catch { distinct = null; }
  if (distinct && typeof distinct === "object") delete distinct[nameLc];
  if (req.headers && typeof req.headers === "object") delete req.headers[nameLc];
  if (Array.isArray(req.rawHeaders)) {
    for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
      if (String(req.rawHeaders[i]).toLowerCase() === nameLc) req.rawHeaders.splice(i, 2);
    }
  }
}
