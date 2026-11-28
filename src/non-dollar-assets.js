// The accepted tokens whose base units are not dollars (CASHCAT on Robinhood
// Chain, src/cashcat-accept.js). Import-free, so any reader of an amount can
// ask before it derives a dollar figure from one: none is ever derived from
// such a token's amount.
export const NON_DOLLAR_ASSETS = Object.freeze({
  "eip155:4663": Object.freeze(["0x020bfc650a365f8bb26819deaabf3e21291018b4"]),
});
/** True when `asset` on `network` is a token whose base units are not dollars. Pure. */
export const isNonDollarAsset = (network, asset) => (NON_DOLLAR_ASSETS[String(network || "")] || []).includes(String(asset || "").toLowerCase());
