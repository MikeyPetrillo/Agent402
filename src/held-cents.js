/** What a balance holds, in whole cents and never more than it holds: $1.996 reads "1.99".
 *  A file of its own: src/credits-figures.js is pinned with the words of /terms and /privacy. */
export const heldCents = (n) => (Math.floor(Number(n || 0) * 100 + 1e-6) / 100).toFixed(2);
