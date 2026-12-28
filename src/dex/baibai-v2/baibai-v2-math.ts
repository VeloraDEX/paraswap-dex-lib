import {
  FEE_CEILING_PIPS,
  INT128_MAX,
  INT128_MIN,
  PIPS,
  Q96,
  UINT128_MAX,
  UINT256_MAX,
} from './constants';
import { PairConfig, PairState, TokenState } from './types';

const PPB = 1_000_000_000n;
const POS_CLAMP = 1n << 126n;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const clamp = (x: bigint, lo: bigint, hi: bigint) => min(hi, max(lo, x));
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const floorDivSigned = (a: bigint, b: bigint) => a / b - (a % b < 0n ? 1n : 0n);
const keep = (amount: bigint, fee: bigint) => (amount * (PIPS - fee)) / PIPS;

export class BaibaiV2QuoteError extends Error {}

export function decodeFloat16(encoded: bigint): bigint {
  if (encoded < 0n || encoded > 0xffffn || encoded >> 9n > 118n) {
    throw new BaibaiV2QuoteError('InvalidFloat');
  }
  return encoded === 0n ? 0n : ((encoded & 0x1ffn) | 0x200n) << (encoded >> 9n);
}

export function unpackWord(word: bigint) {
  if (word < 0n || word > UINT256_MAX || (word & 0xfcffffffffn) !== 0n) {
    throw new BaibaiV2QuoteError('InvalidQuote');
  }
  return {
    blockStamp: word >> 224n,
    sqrtOffset: BigInt.asIntN(16, word >> 208n),
    askFeePips: BigInt.asUintN(16, word >> 192n),
    bidFeePips: BigInt.asUintN(16, word >> 176n),
    l1Float: BigInt.asUintN(16, word >> 160n),
    l2Float: BigInt.asUintN(16, word >> 144n),
    kinkFloat: BigInt.asUintN(16, word >> 128n),
    cliffBlocks: BigInt.asUintN(16, word >> 112n),
    ackCumLots: BigInt.asIntN(64, word >> 48n),
    refEpoch: BigInt.asUintN(8, word >> 40n),
    flags: BigInt.asUintN(8, word >> 32n),
  };
}

export function netAtomsFromAck(
  cumAtoms: bigint,
  ackCumLots: bigint,
  lot: bigint,
) {
  return (
    BigInt.asIntN(64, cumAtoms / lot - ackCumLots) * lot + (cumAtoms % lot)
  );
}

type Anchor = { pos: bigint; sqrt: bigint; liquidity: bigint };
type Range = 0 | 1 | 2;

export type Curve = {
  anchors: [Anchor, Anchor, Anchor];
  kink: bigint;
  pMinQ96: bigint;
  pMaxQ96: bigint;
  posMin: bigint;
  posMax: bigint;
};

function lastLe({ pos, sqrt, liquidity }: Anchor, limit: bigint): bigint {
  const n = liquidity * Q96;
  return pos + floorDivSigned(n - 1n - (n * sqrt) / (limit + 1n), sqrt);
}

function firstGe({ pos, sqrt, liquidity }: Anchor, limit: bigint): bigint {
  const n = liquidity * Q96;
  return pos - floorDivSigned((n * sqrt) / limit - n, sqrt);
}

export function computeCurve(
  refSqrt: bigint,
  bandPpm: bigint,
  offsetStepPpb: bigint,
  sqrtOffset: bigint,
  l1: bigint,
  l2: bigint,
  kink: bigint,
): Curve {
  if (l1 === 0n) throw new BaibaiV2QuoteError('NoQuote');
  if (
    l1 < 0n ||
    l2 <= 0n ||
    l2 > l1 ||
    kink < 0n ||
    refSqrt < 1n << 60n ||
    refSqrt > 1n << 120n ||
    bandPpm <= 0n ||
    bandPpm > 250_000n ||
    offsetStepPpb < 0n ||
    offsetStepPpb > 15_000n
  ) {
    throw new BaibaiV2QuoteError('InvalidQuote');
  }
  const center = (refSqrt * (PPB + sqrtOffset * offsetStepPpb)) / PPB;
  const n = l1 * Q96;
  if (center <= 0n || center > UINT128_MAX || kink > n / (2n * center)) {
    throw new BaibaiV2QuoteError('InvalidQuote');
  }
  const refMin = (refSqrt * (PIPS - bandPpm)) / PIPS;
  const refMax = (refSqrt * (PIPS + bandPpm)) / PIPS;
  if (refMin >= refMax) throw new BaibaiV2QuoteError('InvalidQuote');

  const sqrtLo = (n * center) / (n + kink * center);
  const sqrtHi = (n * center) / (n - kink * center);
  const lower = { pos: -kink, sqrt: sqrtLo, liquidity: l2 };
  const inner = { pos: 0n, sqrt: center, liquidity: l1 };
  const upper = { pos: kink, sqrt: sqrtHi, liquidity: l2 };
  let posMin: bigint;
  if (refMin > sqrtHi) posMin = max(kink, firstGe(upper, refMin));
  else if (refMin > sqrtLo) posMin = clamp(firstGe(inner, refMin), -kink, kink);
  else posMin = min(-kink, firstGe(lower, refMin));
  let posMax: bigint;
  if (refMax < sqrtLo) posMax = min(-kink, lastLe(lower, refMax));
  else if (refMax < sqrtHi) posMax = clamp(lastLe(inner, refMax), -kink, kink);
  else posMax = max(kink, lastLe(upper, refMax));

  return {
    anchors: [lower, inner, upper],
    kink,
    pMinQ96: (refMin * refMin) / Q96,
    pMaxQ96: ceilDiv(refMax * refMax, Q96),
    posMin: max(posMin, -POS_CLAMP),
    posMax: min(posMax, POS_CLAMP),
  };
}

function price(curve: Curve, pos: bigint): bigint {
  const range = pos < -curve.kink ? 0 : pos > curve.kink ? 2 : 1;
  const anchor = curve.anchors[range];
  const n = anchor.liquidity * Q96;
  const den = n - (pos - anchor.pos) * anchor.sqrt;
  if (den <= 0n || den > UINT256_MAX) {
    throw new BaibaiV2QuoteError('PriceOutOfRange');
  }
  return (n * anchor.sqrt) / den;
}

function spans(curve: Curve, left: bigint, right: bigint) {
  const k = curve.kink;
  const ranges: [Range, bigint, bigint][] = [
    [0, left, min(right, -k)],
    [1, max(left, -k), min(right, k)],
    [2, max(left, k), right],
  ];
  return ranges.filter(([, lo, hi]) => lo < hi);
}

function segmentValue(curve: Curve, range: Range, lo: bigint, hi: bigint) {
  return (
    (curve.anchors[range].liquidity * (price(curve, hi) - price(curve, lo))) /
    Q96
  );
}

function buyCost(curve: Curve, start: bigint, end: bigint): bigint {
  const curveCost = spans(curve, start, end).reduce(
    (cost, [range, lo, hi]) => cost + segmentValue(curve, range, lo, hi) + 1n,
    0n,
  );
  return max(curveCost, ceilDiv((end - start) * curve.pMinQ96, Q96));
}

export type Trade = {
  amountOut: bigint;
  totalFee: bigint;
  protocolFee: bigint;
  endingPos: bigint;
};

// Curve-only quote. A dust input can produce zero as in the reference model;
// the vault's fill checks reject that result.
export function quoteExactIn(
  curve: Curve,
  start: bigint,
  buy: boolean,
  amountIn: bigint,
  totalFeePips: bigint,
  protocolFeePips: bigint,
): Trade {
  if (amountIn < 0n) throw new BaibaiV2QuoteError('InvalidAmount');
  if (start < curve.posMin || start > curve.posMax) {
    throw new BaibaiV2QuoteError('OutOfBand');
  }

  if (!buy) {
    const endingPos = start - amountIn;
    if (endingPos < curve.posMin) throw new BaibaiV2QuoteError('OutOfBand');
    const curveGross = spans(curve, endingPos, start).reduce(
      (gross, [range, lo, hi]) => gross + segmentValue(curve, range, lo, hi),
      0n,
    );
    const gross = min(curveGross, (amountIn * curve.pMaxQ96) / Q96);
    const amountOut = keep(gross, totalFeePips);
    return {
      amountOut,
      totalFee: gross - amountOut,
      protocolFee: (gross * protocolFeePips) / PIPS,
      endingPos,
    };
  }

  const net = keep(amountIn, totalFeePips);
  if (net > buyCost(curve, start, curve.posMax)) {
    throw new BaibaiV2QuoteError('InsufficientLiquidity');
  }
  let end = start;
  let remaining = net;
  for (const [range, lo, hi] of spans(curve, start, curve.posMax)) {
    const cost = segmentValue(curve, range, lo, hi) + 1n;
    if (remaining < cost) {
      if (remaining === 0n) break;
      const anchor = curve.anchors[range];
      const target =
        price(curve, lo) + (remaining * Q96 - 1n) / anchor.liquidity;
      end = clamp(lastLe(anchor, target), lo, hi);
      break;
    }
    end = hi;
    remaining -= cost;
  }
  const endingPos = min(end, start + (net * Q96) / curve.pMinQ96);
  return {
    amountOut: endingPos - start,
    totalFee: amountIn - net,
    protocolFee: (amountIn * protocolFeePips) / PIPS,
    endingPos,
  };
}

export function priorityFeePips(config: PairConfig, tipWei: bigint): bigint {
  const excess = tipWei - config.priorityTipFloorMwei * PIPS;
  if (excess <= 0n || config.priorityCapPips === 0n) return 0n;
  if (excess > UINT256_MAX / 65_536n) return config.priorityCapPips;
  return min(
    config.priorityCapPips,
    (excess * config.priorityPipsPerMwei) / PIPS,
  );
}

function refilledBucket(token: TokenState, ts: bigint): bigint {
  if (ts <= token.lastRefillTs || token.bucketAvail >= token.bucketCap) {
    return token.bucketAvail;
  }
  return min(
    token.bucketCap,
    token.bucketAvail + (ts - token.lastRefillTs) * token.refillRatePerSec,
  );
}

type PreparedQuote = {
  state: PairState;
  curve: Curve;
  buy: boolean;
  start: bigint;
  totalFeePips: bigint;
  protocolFeePips: bigint;
  bucketAvail: bigint;
  freeOut: bigint;
  timestamp: bigint;
};

export function prepareQuote(
  state: PairState,
  buy: boolean,
  executionBlock: bigint,
  callerSurchargePips: bigint,
  tipWei: bigint,
  timestamp?: bigint,
): PreparedQuote {
  const { config } = state;
  if (!config.listed) throw new BaibaiV2QuoteError('PairNotListed');
  if (config.paused) throw new BaibaiV2QuoteError('PairPaused');
  if (config.pricerVersion !== undefined && config.pricerVersion !== 1n)
    throw new BaibaiV2QuoteError('UnsupportedPricer');
  if (state.b20Paused) throw new BaibaiV2QuoteError('B20Unavailable');
  if (state.word === 0n) throw new BaibaiV2QuoteError('NoQuote');
  const word = unpackWord(state.word);
  if (word.refEpoch !== config.refEpoch) {
    throw new BaibaiV2QuoteError('StaleRefEpoch');
  }
  if ((word.flags & (buy ? 1n : 2n)) !== 0n)
    throw new BaibaiV2QuoteError('SidePaused');

  // Buckets still come from the snapshot. Only quote age uses the execution block.
  const age = BigInt.asUintN(32, executionBlock - word.blockStamp);
  if (age > config.maxAgeBlocks) throw new BaibaiV2QuoteError('QuoteExpired');
  const cliff = max(word.cliffBlocks, config.minCliffBlocks);
  const ageFee =
    age >= cliff
      ? config.ageStepPips + (age - cliff) * config.ageSlopePipsPerBlock
      : 0n;
  const protocolFeePips = config.protocolFeePips;
  const totalFeePips =
    (buy ? word.askFeePips : word.bidFeePips) +
    ageFee +
    callerSurchargePips +
    priorityFeePips(config, tipWei) +
    protocolFeePips;
  if (totalFeePips >= FEE_CEILING_PIPS)
    throw new BaibaiV2QuoteError('FeeTooHigh');

  const curve = computeCurve(
    config.refSqrtX96,
    config.bandPpm,
    config.offsetStepPpb,
    word.sqrtOffset,
    decodeFloat16(word.l1Float),
    decodeFloat16(word.l2Float),
    decodeFloat16(word.kinkFloat),
  );
  const outputToken = buy ? state.baseState : state.quoteState;
  const ts = timestamp ?? outputToken.lastRefillTs;
  return {
    state,
    curve,
    buy,
    start: netAtomsFromAck(
      state.baseState.cumAtoms,
      word.ackCumLots,
      config.lot,
    ),
    totalFeePips,
    protocolFeePips,
    bucketAvail: refilledBucket(outputToken, ts),
    freeOut: buy ? state.freeBaseBalance : state.freeQuoteBalance,
    timestamp: ts,
  };
}

export function quoteFill(ctx: PreparedQuote, amountIn: bigint): Trade {
  if (amountIn <= 0n || amountIn > UINT128_MAX) {
    throw new BaibaiV2QuoteError('InvalidAmount');
  }
  const trade = quoteExactIn(
    ctx.curve,
    ctx.start,
    ctx.buy,
    amountIn,
    ctx.totalFeePips,
    ctx.protocolFeePips,
  );
  if (trade.amountOut === 0n) throw new BaibaiV2QuoteError('ZeroOutput');
  if (trade.amountOut > ctx.bucketAvail)
    throw new BaibaiV2QuoteError('OutflowBucketExceeded');
  const outflow = trade.amountOut + (ctx.buy ? 0n : trade.protocolFee);
  if (outflow > ctx.freeOut)
    throw new BaibaiV2QuoteError('InsufficientFreeBalance');
  const cumAtoms =
    ctx.state.baseState.cumAtoms + (ctx.buy ? trade.amountOut : -amountIn);
  if (cumAtoms < INT128_MIN || cumAtoms > INT128_MAX) {
    throw new BaibaiV2QuoteError('CumAtomsOverflow');
  }
  if (ctx.state.quoteState.protocolFeesOwed + trade.protocolFee > UINT128_MAX) {
    throw new BaibaiV2QuoteError('ProtocolFeesOverflow');
  }
  return trade;
}

// Returns a new snapshot so independent route samples can reuse the input state.
export function applySwap(ctx: PreparedQuote, amountIn: bigint): PairState {
  const { amountOut, protocolFee } = quoteFill(ctx, amountIn);
  const { state, buy } = ctx;
  const baseState = { ...state.baseState };
  const quoteState = { ...state.quoteState };
  baseState.cumAtoms += buy ? amountOut : -amountIn;
  quoteState.protocolFeesOwed += protocolFee;
  const outgoing = buy ? baseState : quoteState;
  outgoing.bucketAvail = ctx.bucketAvail - amountOut;
  outgoing.lastRefillTs = BigInt.asUintN(32, ctx.timestamp);
  return {
    ...state,
    baseState,
    quoteState,
    freeBaseBalance: state.freeBaseBalance + (buy ? -amountOut : amountIn),
    freeQuoteBalance:
      state.freeQuoteBalance + (buy ? amountIn : -amountOut) - protocolFee,
  };
}

function grossMax(netLimit: bigint, fee: bigint): bigint {
  return ((netLimit + 1n) * PIPS - 1n) / (PIPS - fee);
}

function grossMaxWithReserve(
  free: bigint,
  fee: bigint,
  protocol: bigint,
): bigint {
  let gross = grossMax(free, fee - protocol);
  // Summing two floors can permit up to two more units than flooring the sum.
  for (let i = 0; i < 2; ++i) {
    const next = gross + 1n;
    if (keep(next, fee) + (next * protocol) / PIPS > free) break;
    gross = next;
  }
  return gross;
}

function sellMaxCurve(
  curve: Curve,
  start: bigint,
  bottom: bigint,
  gross: bigint,
): bigint {
  for (const [range, lo, hi] of spans(curve, bottom, start).reverse()) {
    const value = segmentValue(curve, range, lo, hi);
    if (gross < value) {
      const anchor = curve.anchors[range];
      const minimum =
        price(curve, hi) - ((gross + 1n) * Q96 - 1n) / anchor.liquidity;
      return start - max(lo, firstGe(anchor, minimum));
    }
    gross -= value;
  }
  return start - bottom;
}

export function maxIn(ctx: PreparedQuote): bigint {
  const {
    buy,
    curve,
    start,
    bucketAvail,
    freeOut,
    totalFeePips,
    protocolFeePips,
  } = ctx;
  if (start < curve.posMin || start > curve.posMax) return 0n;

  const cum = ctx.state.baseState.cumAtoms;
  const reserveHeadroom = UINT128_MAX - ctx.state.quoteState.protocolFeesOwed;
  const reserveLimit =
    protocolFeePips === 0n
      ? UINT256_MAX
      : ((reserveHeadroom + 1n) * PIPS - 1n) / protocolFeePips;
  let input: bigint;
  if (buy) {
    const bound = curve.posMax - start;
    const avail = min(min(bucketAvail, freeOut), INT128_MAX - cum);
    const net =
      avail >= bound
        ? buyCost(curve, start, curve.posMax)
        : buyCost(curve, start, start + avail + 1n) - 1n;
    input = min(grossMax(net, totalFeePips), reserveLimit);
  } else {
    const bound = start - curve.posMin;
    const gross = min(
      min(grossMax(bucketAvail, totalFeePips), reserveLimit),
      grossMaxWithReserve(freeOut, totalFeePips, protocolFeePips),
    );
    const curveLimit = sellMaxCurve(curve, start, curve.posMin, gross);
    const collarLimit = ((gross + 1n) * Q96 - 1n) / curve.pMaxQ96;
    input = min(max(curveLimit, min(bound, collarLimit)), cum - INT128_MIN);
  }

  input = min(input, UINT128_MAX);
  const trade = quoteExactIn(
    curve,
    start,
    buy,
    input,
    totalFeePips,
    protocolFeePips,
  );
  return trade.amountOut === 0n ? 0n : input;
}
