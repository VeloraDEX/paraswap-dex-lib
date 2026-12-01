import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';

export const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;
export const PAIR_FEE_DENOMINATOR = 10_000n;
export const UINT112_MAX = (1n << 112n) - 1n;
export const INT128_MAX = (1n << 127n) - 1n;

export type PancakeV2State = {
  reserves: readonly [bigint, bigint];
  pairFeeNumerator: bigint;
  feePips: bigint;
  protocolFees: readonly [bigint, bigint];
};

function mulDivRoundingUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const product = a * b;
  return product === 0n ? 0n : (product - 1n) / denominator + 1n;
}

/**
 * Mirrors UniswapV2FeeAggregator._order (exact-in) and BaseAggregatorHook._innerQuote.
 * Returns null if the swap would revert on-chain.
 */
export function quoteExactInput(
  state: PancakeV2State,
  zeroForOne: boolean,
  amountIn: bigint,
): bigint | null {
  const [rin, rout] = zeroForOne
    ? state.reserves
    : [state.reserves[1], state.reserves[0]];
  if (rin <= 0n || rout <= 0n || amountIn <= 0n) return null;
  if (amountIn > UINT112_MAX - rin) return null;

  const adjusted = amountIn * state.pairFeeNumerator;
  const gross = (adjusted * rout) / (rin * PAIR_FEE_DENOMINATOR + adjusted);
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
 * Mirrors UniswapV2FeeAggregator._order (exact-out) and BaseAggregatorHook._innerQuote.
 * Returns null if the swap would revert on-chain.
 */
export function quoteExactOutput(
  state: PancakeV2State,
  zeroForOne: boolean,
  amountOut: bigint,
): bigint | null {
  const [rin, rout] = zeroForOne
    ? state.reserves
    : [state.reserves[1], state.reserves[0]];
  if (rin <= 0n || rout <= 0n || amountOut <= 0n || amountOut >= rout) {
    return null;
  }
  if (state.feePips >= PIPS) return null;

  // Smallest gross satisfying gross - floor(gross * feePips / PIPS) == amountOut.
  const gross = ((amountOut - 1n) * PIPS) / (PIPS - state.feePips) + 1n;
  if (gross >= rout) return null;

  const denominator = (rout - gross) * state.pairFeeNumerator;
  let input = (rin * gross * PAIR_FEE_DENOMINATOR - 1n) / denominator + 1n;
  if (input > UINT112_MAX - rin) return null;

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
