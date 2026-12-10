// The committed lists the wallet tools read (wallet-positions, wallet-pnl,
// src/tools/wallet-portfolio-kit.js): per chain, the tokens whose balances
// are read, the quote token prices are taken in, and the protocol contracts
// read by plain eth_call. Nothing here is fetched: each address was read on
// chain (symbol(), decimals(); the factory's getPool; the lending pool's
// getUserAccountData; the position manager's factory(); the Compound v3
// market's baseToken()), and the offline
// suite (scripts/test-wallet-portfolio.js) checks every entry against the
// recorded answers in scripts/fixtures/wallet-evm-list-reads.json.
//
// Dependency-free.

// Multicall3: the same address on every chain listed here.
export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";

// [symbol, address, decimals]. The first row of each chain is its USDC, the
// quote every price is taken in; `wrappedNative` prices the native coin.
// `chainSymbol` is what symbol() answers when it differs from the label shown
// (bridged USDC answers "USDC"; the label keeps the two apart).
const T = (symbol, address, decimals, chainSymbol = symbol) => Object.freeze({ symbol, address: address.toLowerCase(), decimals, chainSymbol });

export const WALLET_CHAINS = Object.freeze({
  base: Object.freeze({
    chainId: 8453, native: "ETH",
    usdc: T("USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6),
    wrappedNative: "0x4200000000000000000000000000000000000006",
    tokens: Object.freeze([
      T("USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6),
      T("WETH", "0x4200000000000000000000000000000000000006", 18),
      T("cbBTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
      T("USDbC", "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", 6),
      T("DAI", "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", 18),
      T("EURC", "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", 6),
      T("cbETH", "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", 18),
      T("wstETH", "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", 18),
      T("AERO", "0x940181a94A35A4569E4529A3CDfB74e38FD98631", 18),
    ]),
    v3Factory: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
    v3PositionManager: "0x03a520b32c04bf3beef7beb72e919cf822ed34f1",
    aaveV3Pool: "0xa238dd80c259a72e81d7e4664a9801593f98d1c5",
    compoundV3: Object.freeze({ comet: "0xb125e6687d4313864e53df431d5425969c15eb2f", baseToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }),
  }),
  ethereum: Object.freeze({
    chainId: 1, native: "ETH",
    usdc: T("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6),
    wrappedNative: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    tokens: Object.freeze([
      T("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6),
      T("USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6),
      T("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18),
      T("WBTC", "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8),
      T("cbBTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
      T("DAI", "0x6B175474E89094C44Da98b954EedeAC495271d0F", 18),
      T("wstETH", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", 18),
      T("LINK", "0x514910771AF9Ca656af840dff83E8264EcF986CA", 18),
      T("UNI", "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", 18),
      T("AAVE", "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", 18),
    ]),
    v3Factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    v3PositionManager: "0xc36442b4a4522e871399cd717abdd847ab11fe88",
    aaveV3Pool: "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2",
    compoundV3: Object.freeze({ comet: "0xc3d688b66703497daa19211eedff47f25384cdc3", baseToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" }),
  }),
  arbitrum: Object.freeze({
    chainId: 42161, native: "ETH",
    usdc: T("USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6),
    wrappedNative: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    tokens: Object.freeze([
      T("USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6),
      T("USDC.e", "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", 6, "USDC"),
      T("USDT0", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6, "USD\u20ae0"),
      T("WETH", "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", 18),
      T("WBTC", "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", 8),
      T("ARB", "0x912CE59144191C1204E64559FE8253a0e49E6548", 18),
      T("DAI", "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", 18),
      T("LINK", "0xf97f4df75117a78c1A5a0DBb814Af92458539FB4", 18),
      T("GMX", "0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a", 18),
    ]),
    v3Factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    v3PositionManager: "0xc36442b4a4522e871399cd717abdd847ab11fe88",
    aaveV3Pool: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
    compoundV3: Object.freeze({ comet: "0x9c4ec768c28520b50860ea7a15bd7213a9ff58bf", baseToken: "0xaf88d065e77c8cc2239327c5edb3a432268e5831" }),
  }),
  optimism: Object.freeze({
    chainId: 10, native: "ETH",
    usdc: T("USDC", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6),
    wrappedNative: "0x4200000000000000000000000000000000000006",
    tokens: Object.freeze([
      T("USDC", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6),
      T("USDC.e", "0x7F5c764cBc14f9669B88837ca1490cCa17c31607", 6, "USDC"),
      T("USDT", "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", 6),
      T("WETH", "0x4200000000000000000000000000000000000006", 18),
      T("OP", "0x4200000000000000000000000000000000000042", 18),
      T("DAI", "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", 18),
      T("WBTC", "0x68f180fcCe6836688e9084f035309E29Bf0A2095", 8),
      T("wstETH", "0x1F32b1c2345538c0c6f582fCB022739c4A194Ebb", 18),
    ]),
    v3Factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    v3PositionManager: "0xc36442b4a4522e871399cd717abdd847ab11fe88",
    aaveV3Pool: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
    compoundV3: Object.freeze({ comet: "0x2e44e174f7d53f0212823acc11c01a11d58c5bcb", baseToken: "0x0b2c639c533813f4aa9d7837caf62653d097ff85" }),
  }),
  polygon: Object.freeze({
    chainId: 137, native: "POL",
    usdc: T("USDC", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6),
    wrappedNative: "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270",
    tokens: Object.freeze([
      T("USDC", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6),
      T("USDC.e", "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", 6, "USDC"),
      T("USDT0", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", 6),
      T("WETH", "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", 18),
      T("WPOL", "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", 18),
      T("WBTC", "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6", 8),
      T("DAI", "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", 18),
      T("LINK", "0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39", 18),
      T("AAVE", "0xD6DF932A45C0f255f85145f286eA0b292B21C90B", 18),
    ]),
    v3Factory: "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    v3PositionManager: "0xc36442b4a4522e871399cd717abdd847ab11fe88",
    aaveV3Pool: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
    compoundV3: Object.freeze({ comet: "0xf25212e676d1f7f89cd72ffee66158f541246445", baseToken: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174" }),
  }),
});

export const WALLET_CHAIN_NAMES = Object.freeze(Object.keys(WALLET_CHAINS));

// The Uniswap v3 fee tiers a token's USDC pool is looked up in.
export const PRICE_FEE_TIERS = Object.freeze([100, 500, 3000, 10000]);
