import { BI_MAX_UINT128, BI_MAX_UINT256 } from '../../../../bigint-constants';
import { FixedPoint96 } from '../../../uniswap-v3/contract-math/FixedPoint96';
import { FullMath } from '../../../uniswap-v3/contract-math/FullMath';
import { SqrtPriceMath } from '../../../uniswap-v3/contract-math/SqrtPriceMath';
import { TickMath } from '../../../uniswap-v3/contract-math/TickMath';
import { UnsafeMath } from '../../../uniswap-v3/contract-math/UnsafeMath';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';

export type AquaTick = {
  previous: number;
  next: number;
  liquidity: bigint;
};

export type AquaState = {
  price: bigint;
  liquidity: bigint;
  nearest: number;
  fee: bigint;
  tickSpacing: number;
  reserves: readonly [bigint, bigint];
  balances: readonly [bigint, bigint];
  protocolFees: readonly [bigint, bigint];
};

export const MAX_INPUT = (1n << 127n) - 1n;
const MAX_CROSSES = 16;
const AUTHOR_FEE_PIPS = 300n;
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;

function lowerPrice(
  price: bigint,
  liquidity: bigint,
  amount: bigint,
  boundary: bigint,
): bigint {
  const padded = liquidity << FixedPoint96.RESOLUTION;
  if (amount <= (BI_MAX_UINT256 - padded) / price) {
    const next = SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(
      price,
      liquidity,
      amount,
      true,
    );
    if (next >= boundary && next < price) return next;
  }
  return UnsafeMath.divRoundingUp(padded, padded / price + amount);
}

export async function quoteExactInput(
  state: AquaState,
  getTick: (index: number) => Promise<AquaTick>,
  zeroForOne: boolean,
  amount: bigint,
): Promise<{ output: bigint; crosses: number } | null> {
  const input = zeroForOne ? 0 : 1;
  const output = 1 - input;
  if (
    amount <= 0n ||
    amount > MAX_INPUT ||
    state.balances[input] !== state.reserves[input] ||
    state.reserves[input] + amount > BI_MAX_UINT128
  )
    return null;

  let { price, liquidity } = state;
  let next = zeroForOne ? state.nearest : (await getTick(state.nearest)).next;
  let remaining = amount;
  let gross = 0n;
  let crosses = 0;
  const inDelta = zeroForOne
    ? SqrtPriceMath.getAmount0Delta
    : SqrtPriceMath.getAmount1Delta;
  const outDelta = zeroForOne
    ? SqrtPriceMath.getAmount1Delta
    : SqrtPriceMath.getAmount0Delta;

  while (remaining > 0n) {
    const tickIndex = BigInt(next);
    if (tickIndex < TickMath.MIN_TICK || tickIndex > TickMath.MAX_TICK)
      return null;
    const boundary = TickMath.getSqrtRatioAtTick(tickIndex);
    if (zeroForOne ? boundary > price : boundary < price) return null;

    let newPrice = boundary;
    let cross = true;
    if (liquidity > 0n) {
      const maxIn = inDelta(price, boundary, liquidity, false);
      // AquaSpace rounds the boundary input down and crosses on equality only price-up.
      cross = remaining > maxIn || (!zeroForOne && remaining === maxIn);
      if (cross) {
        remaining -= maxIn;
      } else {
        newPrice = zeroForOne
          ? lowerPrice(price, liquidity, remaining, boundary)
          : SqrtPriceMath.getNextSqrtPriceFromAmount1RoundingDown(
              price,
              liquidity,
              remaining,
              true,
            );
        remaining = 0n;
      }
      const stepOutput = outDelta(price, newPrice, liquidity, false);
      gross +=
        stepOutput - FullMath.mulDivRoundingUp(stepOutput, state.fee, PIPS);
    }
    price = newPrice;
    if (!cross) break;

    crosses++;
    if (
      crosses > MAX_CROSSES ||
      tickIndex === TickMath.MIN_TICK ||
      tickIndex === TickMath.MAX_TICK
    )
      return null;
    const tick = await getTick(next);
    if (
      next % state.tickSpacing !== 0 ||
      tick.previous >= next ||
      tick.next <= next
    )
      return null;
    // AquaSpace stores unsigned liquidity. Even ticks start ranges, odd ticks end them.
    const lower = (next / state.tickSpacing) % 2 === 0;
    liquidity += lower !== zeroForOne ? tick.liquidity : -tick.liquidity;
    if (liquidity < 0n || liquidity > BI_MAX_UINT128) return null;
    next = zeroForOne ? tick.previous : tick.next;
  }

  if (
    gross === 0n ||
    gross > MAX_INPUT ||
    gross > state.reserves[output] ||
    gross > state.balances[output]
  )
    return null;
  const afterAuthor = gross - FullMath.mulDiv(gross, AUTHOR_FEE_PIPS, PIPS);
  const net =
    afterAuthor -
    FullMath.mulDivRoundingUp(afterAuthor, state.protocolFees[input], PIPS);
  return net > 0n ? { output: net, crosses } : null;
}
