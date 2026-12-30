import { toSqrtRatio } from '../ekubo-v3/pools/math/tick';

export const LEVEL_TICK_SPACING = 100;
export const MAX_LEVEL = 887_228;
export const MIN_LEVEL = -MAX_LEVEL;
export const LEVEL_INDEX_OFFSET = 0x800000;

const U128_MASK = (1n << 128n) - 1n;

export function isValidLevel(level: number): boolean {
  return Number.isInteger(level) && level >= MIN_LEVEL && level <= MAX_LEVEL;
}

// The price 1.000001^(100 * level) as a Q128.128 number, rounded exactly like
// `levelToPriceX128` in the contracts
export function levelToPriceX128(level: number): bigint {
  if (!isValidLevel(level)) {
    throw new Error(`Invalid level: ${level}`);
  }

  const sqrtRatio = toSqrtRatio(level * LEVEL_TICK_SPACING);
  return (sqrtRatio * sqrtRatio) >> 128n;
}

export function mulPriceX128Down(amount: bigint, priceX128: bigint): bigint {
  return (amount * priceX128) >> 128n;
}

export function mulPriceX128Up(amount: bigint, priceX128: bigint): bigint {
  const product = amount * priceX128;
  return (product >> 128n) + ((product & U128_MASK) === 0n ? 0n : 1n);
}

export function divPriceX128Down(amount: bigint, priceX128: bigint): bigint {
  return (amount << 128n) / priceX128;
}

// The smallest amount that pays for one unit at the given price
export function minCostForOne(priceX128: bigint): bigint {
  return (priceX128 >> 128n) + ((priceX128 & U128_MASK) === 0n ? 0n : 1n);
}

// The number of bitmap words a take reads past the first one when it visits
// the levels from `startLevel` through `limitLevel`
export function extraBitmapWords(
  startLevel: number,
  limitLevel: number,
): number {
  return Math.abs(
    ((startLevel + LEVEL_INDEX_OFFSET) >> 8) -
      ((limitLevel + LEVEL_INDEX_OFFSET) >> 8),
  );
}
