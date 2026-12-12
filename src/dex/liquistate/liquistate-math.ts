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
