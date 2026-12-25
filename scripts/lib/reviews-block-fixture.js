// A clean required-reviews block for the tests that run merge-on-green.sh
// against stubs (scripts/lib/required-reviews.js holds the format).
import { REQUIRED_REVIEWS } from "./required-reviews.js";
export const reviewsBlock = (head, { drop = [], verdict = {} } = {}) =>
  ["REVIEWS-SUMMARY-BEGIN", `Head: ${head}`, ...REQUIRED_REVIEWS.filter((n) => !drop.includes(n)).map((n) => `${n}: ${verdict[n] || "SHIP | To fix before merging: 0"}`), "REVIEWS-SUMMARY-END"].join("\n");
export const reviewsComment = (head, opts) => ({ id: 2, author_association: "MEMBER", created_at: "2026-11-12T10:30:00Z", user: { login: "member" }, body: reviewsBlock(head, opts) });
