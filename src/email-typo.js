// "Did you mean ann@gmail.com?" for a mail address whose domain is a slip of the
// keyboard away from one of the large providers. A closed list, so a real domain
// that only looks close is never questioned. It reads the typed text alone and
// says nothing about any list. The person may always keep what they typed.
const SLIPS = {
  "gmail.com": ["gmial.com", "gmai.com", "gamil.com", "gmal.com", "gmil.com", "gnail.com", "gmaill.com", "gmali.com", "gmail.co", "gmail.con", "gmail.cm", "gmail.om", "gmail.cmo", "gmail.comm", "gmaik.com", "gmsil.com"],
  "hotmail.com": ["hotmial.com", "hotmal.com", "hotmai.com", "hotnail.com", "hotmail.co", "hotmail.con", "hotmail.cm"],
  "yahoo.com": ["yaho.com", "yahooo.com", "yhaoo.com", "yahoo.co", "yahoo.con", "yahoo.cm"],
  "outlook.com": ["outlok.com", "outloook.com", "outllok.com", "outlook.co", "outlook.con"],
  "icloud.com": ["iclod.com", "icoud.com", "iclould.com", "icloud.co", "icloud.con"],
};
const MEANT = new Map(Object.entries(SLIPS).flatMap(([to, from]) => from.map((d) => [d, to])));
/** The address this one was probably meant to be, or "". */
export function meantEmail(email) {
  const m = /^\s*([^\s@]{1,64})@([^\s@]{1,253})\s*$/.exec(typeof email === "string" ? email.slice(0, 320) : "");
  const to = m && MEANT.get(m[2].toLowerCase());
  return to ? `${m[1]}@${to}` : "";
}
