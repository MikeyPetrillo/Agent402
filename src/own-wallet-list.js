// Our own wallets' public addresses: the one list every reader starts from
// when its variable (OUR_WALLETS, OUR_SOLANA_WALLETS) is unset: the server
// (src/revenue-live.js) and the revenue scans (scripts/revenue-scan.js,
// scripts/revenue-scan-solana.js). An address is listed only on proof that we
// hold its key.
export const OWN_EVM_WALLETS = Object.freeze([
  "0xfeda7403aabe9a492ed70e810b396d8548a4a022",
  "0x902dcf34e53695bdea2ffb354b1a2e58bd598256",
  "0x77065d81e18ad403bcd6e9a0616b288e16744121",
  "0x24e6a249111ae0cc8ea09f487a114f7e7ef15e12",
  "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0",
  "0xaf13aa07e7360cc56b3dabf649ffef087c0cd5a6",
  "0x130ce484c8046988ae8e2804289eaf4c7c67f30d",
  "0x80665a362793b4b67b2ec58f5dd8f0006e5560c7",
  "0x606fe24fd9c26d0859b565ed5922eeb8afc513bb",
  "0x406677314cd41770d9800dc2c19883cbd0ab2bd4",
]);
export const OWN_SOLANA_WALLETS = Object.freeze([
  "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o",
  "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg",
  "8KqQG8MefNvQEQmp9gBjov39DXcWsUpSeqjL9pPCGKKE",
]);
