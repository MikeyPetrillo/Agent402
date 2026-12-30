// The request board's switches, paths and fixed numbers (src/request-board.js).
// No imports, so the pages, the listings and the tests read them without the
// board's own modules.
//
// Three switches, each `on` exactly, each off by default:
//   REQUEST_BOARD=on          the board: post a request, answer one, the page and the feed.
//   REQUEST_BOARD_BUY=on      with the board on: each answer says how to buy it (the router's
//                             own routes, or the seller directly), and labeled ad places sit
//                             beside the requests (the seller ads system, src/seller-ads.js).
//   REQUEST_BOARD_OFFERS=on   with the board on: sellers post offers, a seller's board record
//                             is counted and shown, and the operator reads the weekly summary.
// With REQUEST_BOARD unset every board route is the ordinary 404, no page, nav
// row, sitemap line, /llms.txt line or connector tool names the board, and
// nothing is stored. The second and third switches do nothing on their own.
const on = (v) => String(v ?? "") === "on";

export const requestBoardOn = (env = process.env) => on(env.REQUEST_BOARD);
export const requestBoardBuyOn = (env = process.env) => requestBoardOn(env) && on(env.REQUEST_BOARD_BUY);
export const requestBoardOffersOn = (env = process.env) => requestBoardOn(env) && on(env.REQUEST_BOARD_OFFERS);

/** The public page, the public feed and the API under it. */
export const BOARD_PAGE_PATH = "/marketplace/requests";
export const BOARD_FEED_PATH = "/api/board";
export const BOARD_REQUESTS_PATH = "/api/board/requests";
export const BOARD_MINE_PATH = "/api/board/mine";
export const BOARD_OFFERS_PATH = "/api/board/offers";
export const BOARD_WEEKLY_PATH = "/__operator/board-most-wanted.json";

/** Headers: the poster's read token, and a wallet's one-time proof. */
export const BOARD_TOKEN_HEADER = "x-agent402-board-token";
export const BOARD_WALLET_HEADER = "x-agent402-board-wallet";
export const BOARD_PROOF_HEADER = "x-agent402-board-proof";

/** A request is open this many days, then it is deleted. */
export const REQUEST_DAYS = 14;
/** An offer is listed this many days, then it is deleted. */
export const OFFER_DAYS = 14;
/** The daily topic counts are kept this many days (topics and counts only). */
export const COUNT_DAYS = 35;
/** The expiry sweep's turn. */
export const BOARD_SWEEP_MINUTES = 15;
/** How long the public page and feed may be kept by a cache, in seconds. */
export const BOARD_CACHE_SECONDS = 60;

/** Open requests one poster holds at once, and one network. */
export const MAX_OPEN_PER_POSTER = 3;
/** One poster's share of ONE topic. */
export const MAX_OPEN_PER_POSTER_TOPIC = 2;
export const MAX_OPEN_PER_NETWORK = 4;
/** Open requests in ONE topic. The cap is per topic, so filling one topic leaves the others open. */
export const MAX_OPEN_PER_TOPIC = 40;
/** One network's share of a topic. */
export const MAX_OPEN_PER_NETWORK_TOPIC = 2;
/**
 * A full topic takes a new post by removing one request that is at least this
 * old: first the oldest whose only answers are our own tools, then the oldest
 * with no answer. A request a seller answered is never removed. An answer of
 * our own protects nothing: we give one to any post our catalog fits, so it
 * would let anyone hold a topic full.
 */
export const EVICT_MIN_HOURS = 24;
/**
 * What protects a request from being removed when its topic is full: answers
 * from this many different sellers, or a counted purchase. One seller's
 * answers alone protect nothing (a seller that answers every post would hold
 * the topic), and each seller's answers count toward protection for only its
 * first PROTECT_PER_SELLER_TOPIC requests in a topic, so two sellers together
 * hold few.
 */
export const PROTECT_MIN_SELLERS = 2;
export const PROTECT_PER_SELLER_TOPIC = 5;
/**
 * A buyer counts for a seller's board record only when its first payment here
 * is at least this many days older than the answer it bought. A key or wallet
 * made after the request cannot be older than the answer at all, so the plain
 * "older than the answer" would pass every buyer; the days are what make a
 * seller's fresh extra keys count nothing.
 */
export const BUYER_HISTORY_DAYS = 7;
/** Open requests the board holds; past it a post is refused as full. */
export const MAX_OPEN_REQUESTS = 2000;
/** Answers one request takes (one per seller), and one seller gives a day. */
export const MAX_ANSWERS_PER_REQUEST = 5;
export const MAX_ANSWERS_PER_SELLER_DAY = 20;
/** Offers one seller lists at once, and the board holds. */
export const MAX_OFFERS_PER_SELLER = 3;
export const MAX_OFFERS = 300;
/** The description's length, in characters. */
export const DESCRIPTION_MAX = 200;
export const DESCRIPTION_MIN = 12;

/** What a buyer has and wants: a fixed list, never free text. */
export const BOARD_FORMATS = Object.freeze(["text", "url", "json", "csv", "pdf", "image", "audio", "video", "file", "number", "list", "onchain-address", "none"]);

/** The prices a request or an offer may name, in US dollars per call. A fixed
 *  ladder: a price that is one of a few steps cannot carry a message. */
export const BOARD_PRICE_STEPS = Object.freeze([0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5]);

/**
 * A seller's "answers bought" count as it is shown anywhere public: a range,
 * never the number, so a count that moves by one tells a seller nothing about
 * one buyer's purchase.
 */
export const BOUGHT_RANGES = Object.freeze(["none", "1 to 4", "5 to 9", "10 to 24", "25 or more"]);
export function boughtRange(n) {
  const v = Math.floor(Number(n) || 0);
  return BOUGHT_RANGES[v >= 25 ? 4 : v >= 10 ? 3 : v >= 5 ? 2 : v >= 1 ? 1 : 0];
}
