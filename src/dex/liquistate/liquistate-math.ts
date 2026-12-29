import { BPS_DENOM } from './config';
import { CurveInfo, PoolState } from './types';

// Exact port of BondingCurve.quoteBuy / _buy once the opening fee is over
// (snipeBps() == 0): the regular fee is taken from the input, the rest is
// priced on the virtual constant-product curve, rounded down.
export function getBuyOutput(
  info: Pick<CurveInfo, 'virtualQuote'>,
  state: PoolState,
  quoteIn: bigint,
): bigint {
  if (state.graduated || quoteIn <= 0n) return 0n;
  const fee = (quoteIn * BigInt(state.feeBps)) / BPS_DENOM;
  const net = quoteIn - fee;
  if (net <= 0n) return 0n;
  const quoteRes = info.virtualQuote + state.realQuote;
  return (state.tokenReserve * net) / (quoteRes + net);
}

// Exact port of BondingCurve.sell. Returns 0 where the contract reverts
// (gross == 0 or gross > realQuote).
export function getSellOutput(
  info: Pick<CurveInfo, 'virtualQuote'>,
  state: PoolState,
  tokenIn: bigint,
): bigint {
  if (state.graduated || tokenIn <= 0n) return 0n;
  const quoteRes = info.virtualQuote + state.realQuote;
  const gross = (quoteRes * tokenIn) / (state.tokenReserve + tokenIn);
  if (gross === 0n || gross > state.realQuote) return 0n;
  const fee = (gross * BigInt(state.feeBps)) / BPS_DENOM;
  return gross - fee;
}

// Mirrors BondingCurve.marketCapUsd() after a buy of quoteIn (opening fee
// over): mcap = (quoteRes * px / 10^dec) * launchSupply / tokenReserve,
// each step rounded down. Returns 0 when the buy would revert.
export function marketCapUsdAfterBuy(
  info: Pick<CurveInfo, 'virtualQuote'> & { launchSupply: bigint },
  state: PoolState,
  quoteIn: bigint,
  quoteUsdPrice: bigint,
  quoteDecimals: number,
): bigint {
  const tokenOut = getBuyOutput(info, state, quoteIn);
  if (tokenOut === 0n) return 0n;
  const fee = (quoteIn * BigInt(state.feeBps)) / BPS_DENOM;
  const net = quoteIn - fee;
  const quoteRes = info.virtualQuote + state.realQuote + net;
  const tokenReserve = state.tokenReserve - tokenOut;
  if (tokenReserve <= 0n) return 0n;
  const quoteUsd = (quoteRes * quoteUsdPrice) / 10n ** BigInt(quoteDecimals);
  return (quoteUsd * info.launchSupply) / tokenReserve;
}

// True when a buy of quoteIn reaches the graduation market cap, so the
// same call also opens the Uniswap v4 pool and uses much more gas.
// quoteUsdPrice is inflated by marginBps to cover oracle moves between
// refreshes; unknown inputs return true so the higher gas is quoted.
export function buyGraduates(
  info: Pick<CurveInfo, 'virtualQuote'> &
    Partial<Pick<CurveInfo, 'launchSupply' | 'gradMcapUsd'>>,
  state: PoolState,
  quoteIn: bigint,
  quoteUsdPrice: bigint | undefined,
  quoteDecimals: number,
  marginBps: number,
): boolean {
  if (
    !info.launchSupply ||
    !info.gradMcapUsd ||
    !quoteUsdPrice ||
    quoteUsdPrice <= 0n
  )
    return true;
  const stressed = (quoteUsdPrice * BigInt(10_000 + marginBps)) / 10_000n;
  const mcap = marketCapUsdAfterBuy(
    { virtualQuote: info.virtualQuote, launchSupply: info.launchSupply },
    state,
    quoteIn,
    stressed,
    quoteDecimals,
  );
  return mcap >= info.gradMcapUsd;
}
