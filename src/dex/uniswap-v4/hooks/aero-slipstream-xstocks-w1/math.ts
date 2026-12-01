import { BI_MAX_UINT256 } from '../../../../bigint-constants';
import { BitMath } from '../../../uniswap-v3/contract-math/BitMath';
import { FullMath } from '../../../uniswap-v3/contract-math/FullMath';
import { LiquidityMath } from '../../../uniswap-v3/contract-math/LiquidityMath';
import { SwapMath } from '../../../uniswap-v3/contract-math/SwapMath';
import { TickMath } from '../../../uniswap-v3/contract-math/TickMath';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';

export type AeroSlipstreamState = {
  sqrtPriceX96: bigint;
  tick: bigint;
  liquidity: bigint;
  fee: bigint;
  tickSpacing: bigint;
  authorFeePips: bigint;
  balances: readonly [bigint, bigint];
  protocolFees: readonly [bigint, bigint];
};

export const MAX_INPUT = (1n << 127n) - 1n;
const MAX_CROSSES = 32;
const MAX_STEPS = 64;
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;
const MIN_SQRT_RATIO_ADJ = TickMath.MIN_SQRT_RATIO + 1n;
const MAX_SQRT_RATIO_ADJ = TickMath.MAX_SQRT_RATIO - 1n;

async function nextInitializedTickWithinOneWord(
  getBitmapWord: (wordPos: number) => Promise<bigint>,
  tick: bigint,
  tickSpacing: bigint,
  lte: boolean,
): Promise<{ next: bigint; initialized: boolean }> {
  let compressed = tick / tickSpacing;
  if (tick < 0n && tick % tickSpacing !== 0n) {
    compressed -= 1n;
  }

  if (lte) {
    const wordPos = Number(compressed >> 8n);
    const bitPos = compressed & 0xffn;
    const mask = (1n << bitPos) - 1n + (1n << bitPos);
    const word = await getBitmapWord(wordPos);
    const masked = word & mask;
    const initialized = masked !== 0n;
    const next = initialized
      ? (compressed - (bitPos - BitMath.mostSignificantBit(masked))) *
        tickSpacing
      : (compressed - bitPos) * tickSpacing;
    return { next, initialized };
  }

  const compressedPlus1 = compressed + 1n;
  const wordPos = Number(compressedPlus1 >> 8n);
  const bitPos = compressedPlus1 & 0xffn;
  const mask = BI_MAX_UINT256 ^ ((1n << bitPos) - 1n);
  const word = await getBitmapWord(wordPos);
  const masked = word & mask;
  const initialized = masked !== 0n;
  const next = initialized
    ? (compressedPlus1 + (BitMath.leastSignificantBit(masked) - bitPos)) *
      tickSpacing
    : (compressedPlus1 + (255n - bitPos)) * tickSpacing;
  return { next, initialized };
}

export async function quoteExactInput(
  state: AeroSlipstreamState,
  getBitmapWord: (wordPos: number) => Promise<bigint>,
  getTickLiquidityNet: (tick: bigint) => Promise<bigint>,
  zeroForOne: boolean,
  amount: bigint,
): Promise<{ output: bigint; crosses: number } | null> {
  if (amount <= 0n || amount > MAX_INPUT) return null;

  const inputIndex = zeroForOne ? 0 : 1;
  const sqrtPriceLimitX96 = zeroForOne
    ? MIN_SQRT_RATIO_ADJ
    : MAX_SQRT_RATIO_ADJ;

  if (
    zeroForOne
      ? sqrtPriceLimitX96 >= state.sqrtPriceX96
      : sqrtPriceLimitX96 <= state.sqrtPriceX96
  ) {
    return null;
  }

  let { sqrtPriceX96, tick, liquidity } = state;
  let amountSpecifiedRemaining = amount;
  let gross = 0n;
  let crosses = 0;
  let steps = 0;

  while (amountSpecifiedRemaining > 0n && sqrtPriceX96 !== sqrtPriceLimitX96) {
    if (++steps > MAX_STEPS) return null;

    const sqrtPriceStartX96 = sqrtPriceX96;
    const { next: rawTickNext, initialized } =
      await nextInitializedTickWithinOneWord(
        getBitmapWord,
        tick,
        state.tickSpacing,
        zeroForOne,
      );

    let tickNext = rawTickNext;
    if (tickNext < TickMath.MIN_TICK) {
      tickNext = TickMath.MIN_TICK;
    } else if (tickNext > TickMath.MAX_TICK) {
      tickNext = TickMath.MAX_TICK;
    }

    const sqrtPriceNextX96 = TickMath.getSqrtRatioAtTick(tickNext);
    const sqrtPriceTargetX96 = (
      zeroForOne
        ? sqrtPriceNextX96 < sqrtPriceLimitX96
        : sqrtPriceNextX96 > sqrtPriceLimitX96
    )
      ? sqrtPriceLimitX96
      : sqrtPriceNextX96;

    const step = SwapMath.computeSwapStep(
      sqrtPriceX96,
      sqrtPriceTargetX96,
      liquidity,
      amountSpecifiedRemaining,
      state.fee,
    );

    sqrtPriceX96 = step.sqrtRatioNextX96;
    amountSpecifiedRemaining -= step.amountIn + step.feeAmount;
    gross += step.amountOut;

    if (sqrtPriceX96 === sqrtPriceNextX96) {
      if (initialized) {
        crosses++;
        if (crosses > MAX_CROSSES) return null;
        let liquidityNet = await getTickLiquidityNet(tickNext);
        if (zeroForOne) {
          liquidityNet = -liquidityNet;
        }
        liquidity = LiquidityMath.addDelta(liquidity, liquidityNet);
        if (liquidity < 0n) return null;
      }
      tick = zeroForOne ? tickNext - 1n : tickNext;
    } else if (sqrtPriceX96 !== sqrtPriceStartX96) {
      tick = TickMath.getTickAtSqrtRatio(sqrtPriceX96);
    }
  }

  // AeroSlipstreamAggregator reverts with PartialFill() if the full input is not consumed.
  if (amountSpecifiedRemaining !== 0n || gross === 0n || gross > MAX_INPUT) {
    return null;
  }

  const authorFee = (gross * state.authorFeePips) / PIPS;
  const afterAuthor = gross - authorFee;
  const protocolFee = state.protocolFees[inputIndex];
  const net =
    protocolFee > 0n
      ? afterAuthor - FullMath.mulDivRoundingUp(afterAuthor, protocolFee, PIPS)
      : afterAuthor;

  return net > 0n ? { output: net, crosses } : null;
}
