import { Address } from '../../types';

// OSwapPoolState is the state of the event subscriber. It is the minimum
// set of parameters required to compute pool prices.
export type OSwapPoolState = {
  traderate0: string;
  traderate1: string;
  balance0: string;
  balance1: string;
  withdrawsQueued: string;
  withdrawsClaimed: string;
  // Multi-asset ARM state; balances returned by getReserves are already net of LP claims.
  buyPrice?: string;
  sellPrice?: string;
  buyLiquidityRemaining?: string;
  sellLiquidityRemaining?: string;
  peggedToLiquidityAsset?: boolean;
  adapter?: Address;
  paused?: boolean;
  // ERC4626 vault state (only for pools that use ERC4626 conversion)
  totalAssets?: string;
  totalShares?: string;
};

export type OSwapERC4626Config = {
  assetToken: Address;
  vaultToken: Address;
};

// OSwapPoolState is the state of the event subscriber. It is the minimum
// set of parameters required to compute pool prices.
export type OSwapData = {
  pool: Address;
  path: Address[];
};

// Each pool has a contract address and token pairs.
export type OSwapPool = {
  id: string;
  address: Address;
  token0: Address;
  token1: Address;
  erc4626?: OSwapERC4626Config;
  multiAsset?: boolean;
  token0Decimals?: number;
  token1Decimals?: number;
};

export type DexParams = {
  pools: OSwapPool[];
};
