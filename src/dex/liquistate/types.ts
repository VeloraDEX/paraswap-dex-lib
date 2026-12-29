import { Address } from '../../types';

// Mirrors BondingCurve.QuoteType. Only ETH and USDC curves are routed here;
// STOCK curves depend on an external price feed for every trade.
export enum QuoteType {
  ETH = 0,
  USDC = 1,
  STOCK = 2,
}

// Values that never change for a curve after deployment.
export type CurveInfo = {
  curve: Address;
  coin: Address;
  quoteType: QuoteType;
  // ETHER_ADDRESS for ETH-quoted curves
  quoteToken: Address;
  virtualQuote: bigint;
  launchedAt: number;
  // Graduation threshold (USD, 18 decimals) and launch supply, used to
  // tell whether a buy graduates the curve. Missing if the curve does not
  // expose them; buys are then quoted with the graduating-buy gas.
  gradMcapUsd?: bigint;
  launchSupply?: bigint;
};

// Mutable curve state, kept in sync from the curve's events.
export type PoolState = {
  realQuote: bigint;
  tokenReserve: bigint;
  feeBps: number;
  graduated: boolean;
};

export type LiquistateData = {
  // BondingCurve address
  exchange: Address;
};

export type DexParams = {
  factory: Address;
  // Curves younger than this are not priced (opening fee window is 5s).
  minCurveAgeSec: number;
};
