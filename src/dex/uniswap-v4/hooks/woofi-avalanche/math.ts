import { Address, Logger } from '../../../../types';
import { PoolState } from '../../../woo-fi-v2/types';
import { WooFiV2Math } from '../../../woo-fi-v2/woo-fi-v2-math';

export const PIPS = 1_000_000n;
export const WOO_FEE_DENOM = 100_000n;
export const INT128_MAX = (1n << 127n) - 1n;

export type WooFiAvalancheState = {
  quoteToken: Address;
  wooState: PoolState;
  balances: Record<Address, bigint>;
  feePips: bigint;
  protocolFees: Record<string, readonly [bigint, bigint]>;
  initializedPools: ReadonlySet<string>;
  staleDuration?: bigint;
  blockTimestamp?: bigint;
};

function isOracleStale(state: WooFiAvalancheState): boolean {
  if (state.staleDuration === undefined || state.blockTimestamp === undefined) {
    return false;
  }
  return (
    state.blockTimestamp > state.wooState.oracleTimestamp + state.staleDuration
  );
}

function isTokenFeasible(state: WooFiAvalancheState, token: Address): boolean {
  if (token === state.quoteToken) return true;
  const tokenState = state.wooState.tokenStates[token];
  return Boolean(tokenState && tokenState.woFeasible && tokenState.price > 0n);
}

export function getPoolReserves(
  state: WooFiAvalancheState,
  poolId: string,
  token0: Address,
  token1: Address,
): readonly [bigint, bigint] | null {
  if (
    state.wooState.isPaused ||
    !state.initializedPools.has(poolId) ||
    isOracleStale(state)
  ) {
    return null;
  }
  if (!isTokenFeasible(state, token0) || !isTokenFeasible(state, token1)) {
    return null;
  }

  const info0 = state.wooState.tokenInfos[token0];
  const info1 = state.wooState.tokenInfos[token1];
  const bal0 = state.balances[token0];
  const bal1 = state.balances[token1];
  if (!info0 || !info1 || bal0 === undefined || bal1 === undefined) {
    return null;
  }

  const avail0 = info0.reserve < bal0 ? info0.reserve : bal0;
  const avail1 = info1.reserve < bal1 ? info1.reserve : bal1;
  return avail0 > 0n || avail1 > 0n ? [avail0, avail1] : null;
}

export function quoteExactInput(
  state: WooFiAvalancheState,
  poolId: string,
  token0: Address,
  token1: Address,
  zeroForOne: boolean,
  amountIn: bigint,
  logger: Logger,
): bigint | null {
  if (
    amountIn <= 0n ||
    amountIn > INT128_MAX ||
    state.wooState.isPaused ||
    state.feePips >= PIPS ||
    !state.initializedPools.has(poolId) ||
    isOracleStale(state)
  ) {
    return null;
  }

  const [tokenIn, tokenOut] = zeroForOne ? [token0, token1] : [token1, token0];
  const infoIn = state.wooState.tokenInfos[tokenIn];
  const infoOut = state.wooState.tokenInfos[tokenOut];
  const balanceIn = state.balances[tokenIn];
  const balanceOut = state.balances[tokenOut];
  if (
    !infoIn ||
    !infoOut ||
    balanceIn === undefined ||
    balanceOut === undefined
  ) {
    return null;
  }

  if (!isTokenFeasible(state, tokenIn) || !isTokenFeasible(state, tokenOut)) {
    return null;
  }

  // Mirror WooPPV2Aggregator._checkCapBal against both tracked reserve and live balance.
  if (
    amountIn > infoIn.capBal ||
    infoIn.reserve > infoIn.capBal - amountIn ||
    balanceIn > infoIn.capBal - amountIn
  ) {
    return null;
  }

  // Clone tokenStates entries defensively so WooFiV2Math._queryBaseToBase never
  // mutates the cached block snapshot even across older WooFiV2Math revisions.
  const clonedTokenStates = Object.fromEntries(
    Object.entries(state.wooState.tokenStates).map(([token, tokenState]) => [
      token,
      { ...tokenState },
    ]),
  );

  const math = new WooFiV2Math(logger, state.quoteToken);
  math.state = {
    ...state.wooState,
    tokenStates: clonedTokenStates,
  };

  const quoted = math.query(tokenIn, tokenOut, [amountIn]);
  if (!quoted || quoted.length === 0) return null;

  const grossOut = quoted[0];
  if (grossOut <= 0n || grossOut > INT128_MAX) return null;

  if (grossOut > infoOut.reserve || grossOut > balanceOut) {
    return null;
  }

  // Mirror WooPPV2Aggregator.sourceQuote base->quote feeRate guard.
  if (infoIn.feeRate !== 0n && tokenOut === state.quoteToken) {
    if (infoIn.feeRate >= WOO_FEE_DENOM) return null;
    const maxRawQuote =
      (grossOut * WOO_FEE_DENOM) / (WOO_FEE_DENOM - infoIn.feeRate);
    if (maxRawQuote > infoOut.reserve) return null;
  }

  // Author fee rounds down in the user's favour.
  const authorFee = (grossOut * state.feePips) / PIPS;
  const afterAuthorFee = grossOut - authorFee;
  if (afterAuthorFee <= 0n) return null;

  // Uniswap ProtocolFees rounds up.
  const poolProtocolFees = state.protocolFees[poolId] ?? [0n, 0n];
  const protocolFee = zeroForOne ? poolProtocolFees[0] : poolProtocolFees[1];
  if (protocolFee > 0n) {
    const protocolFeeAmount = (afterAuthorFee * protocolFee + PIPS - 1n) / PIPS;
    if (afterAuthorFee <= protocolFeeAmount) return null;
    return afterAuthorFee - protocolFeeAmount;
  }

  return afterAuthorFee;
}
