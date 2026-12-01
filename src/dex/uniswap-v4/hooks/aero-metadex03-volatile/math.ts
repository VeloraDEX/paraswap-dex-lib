import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';

export const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;
export const MAX_BPS = 10_000n;
export const INT128_MAX = (1n << 127n) - 1n;

export type AeroMetaDEX03VolatileState = {
  reserves: readonly [bigint, bigint];
  poolFeeBps: bigint;
  feePips: bigint;
  protocolFees: readonly [bigint, bigint];
};

function mulDivRoundingUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const product = a * b;
  return product === 0n ? 0n : (product - 1n) / denominator + 1n;
}

/**
 * Mirrors AeroMetaDEX03VolatileAggregator._order (exact-in),
 * Aerodrome MetaDEX03 VolatilePool.getAmountOutWithTotalFee, and BaseAggregatorHook._innerQuote.
 * Returns null if the swap would revert on-chain.
 */
export function quoteExactInput(
  state: AeroMetaDEX03VolatileState,
  zeroForOne: boolean,
  amountIn: bigint,
): bigint | null {
  const [rin, rout] = zeroForOne
    ? state.reserves
    : [state.reserves[1], state.reserves[0]];
  if (rin <= 0n || rout <= 0n || amountIn <= 0n || amountIn > INT128_MAX) {
    return null;
  }
  if (
    state.poolFeeBps < 0n ||
    state.poolFeeBps >= MAX_BPS ||
    state.feePips < 0n ||
    state.feePips >= PIPS
  ) {
    return null;
  }

  const amountInAfterFee = amountIn - (amountIn * state.poolFeeBps) / MAX_BPS;
  if (amountInAfterFee <= 0n) return null;

  const gross = (amountInAfterFee * rout) / (rin + amountInAfterFee);
  if (gross === 0n) return null;

  const fee = (gross * state.feePips) / PIPS;
  let output = gross - fee;

  const protocolFee = state.protocolFees[zeroForOne ? 0 : 1];
  if (protocolFee > 0n) {
    if (protocolFee >= PIPS) return null;
    const protocolFeeAmount = mulDivRoundingUp(output, protocolFee, PIPS);
    if (protocolFeeAmount > output) return null;
    output -= protocolFeeAmount;
  }

  return output > INT128_MAX ? null : output;
}

/**
 * Mirrors AeroMetaDEX03VolatileAggregator._order (exact-out),
 * Aerodrome MetaDEX03 VolatilePool.getAmountInWithTotalFee, and BaseAggregatorHook._innerQuote.
 * Returns null if the swap would revert on-chain.
 */
export function quoteExactOutput(
  state: AeroMetaDEX03VolatileState,
  zeroForOne: boolean,
  amountOut: bigint,
): bigint | null {
  const [rin, rout] = zeroForOne
    ? state.reserves
    : [state.reserves[1], state.reserves[0]];
  if (
    rin <= 0n ||
    rout <= 0n ||
    amountOut <= 0n ||
    amountOut >= rout ||
    amountOut > INT128_MAX
  ) {
    return null;
  }
  if (
    state.poolFeeBps < 0n ||
    state.poolFeeBps >= MAX_BPS ||
    state.feePips < 0n ||
    state.feePips >= PIPS
  ) {
    return null;
  }

  // Smallest gross satisfying gross - floor(gross * feePips / PIPS) == amountOut.
  const gross = ((amountOut - 1n) * PIPS) / (PIPS - state.feePips) + 1n;
  if (gross >= rout) return null;

  const amountInAfterFee = mulDivRoundingUp(rin, gross, rout - gross);
  if (amountInAfterFee === 0n) return null;

  let input =
    amountInAfterFee +
    (state.poolFeeBps * (amountInAfterFee - 1n)) / (MAX_BPS - state.poolFeeBps);
  if (input === 0n) return null;

  // Guard against 1-wei rounding shortfall in exact-out fee inversion.
  const checkAfterFee = input - (input * state.poolFeeBps) / MAX_BPS;
  const checkGross = (checkAfterFee * rout) / (rin + checkAfterFee);
  if (checkGross < gross) {
    input += 1n;
  }

  const protocolFee = state.protocolFees[zeroForOne ? 0 : 1];
  if (protocolFee > 0n) {
    if (protocolFee >= PIPS) return null;
    const protocolFeeAmount = mulDivRoundingUp(
      input,
      protocolFee,
      PIPS - protocolFee,
    );
    input += protocolFeeAmount;
  }

  return input > INT128_MAX ? null : input;
}
