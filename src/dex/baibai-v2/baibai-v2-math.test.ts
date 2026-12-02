import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import {
  applySwap,
  computeCurve,
  decodeFloat16,
  maxIn,
  netAtomsFromAck,
  prepareQuote,
  priorityFeePips,
  quoteExactIn,
  quoteFill,
  unpackWord,
} from './baibai-v2-math';
import { INT128_MIN, Q96, UINT128_MAX } from './constants';
import { PairState, TokenState } from './types';

type Vector = {
  id: number;
  market: string;
  isBuy: boolean;
  refSqrt: string;
  bandPpm: number;
  offsetStepPpb: number;
  sqrtOffset: number;
  l1Float: number;
  l2Float: number;
  kinkFloat: number;
  startNet: string;
  amountIn: string;
  feePips: number;
  protoFeePips: number;
  expectedOut: string;
  expectedTotalFee: string;
  expectedProtoFee: string;
  expectedEndNet: string;
  posMin: string;
  posMax: string;
};

const vectors: Vector[] = JSON.parse(
  gunzipSync(
    readFileSync(join(__dirname, 'test-data/vectors.json.gz')),
  ).toString(),
);

const BLOCK = 1000n;
const token = (cumAtoms: bigint): TokenState => ({
  cumAtoms,
  protocolFeesOwed: 0n,
  bucketAvail: 10_000n,
  bucketCap: 10_000n,
  refillRatePerSec: 5n,
  lastRefillTs: 500n,
});

function packWord(block: bigint, ack: bigint, flags = 0n) {
  return (
    (BigInt.asUintN(32, block) << 224n) |
    (2200n << 192n) |
    (1200n << 176n) |
    (3584n << 160n) |
    (2048n << 144n) |
    (512n << 128n) |
    (2n << 112n) |
    (BigInt.asUintN(64, ack) << 48n) |
    (7n << 40n) |
    (flags << 32n)
  );
}

function pair(start = 0n): PairState {
  return {
    config: {
      quoteStore: '0x0000000000000000000000000000000000000001',
      refSqrtX96: Q96,
      refEpoch: 7n,
      bandPpm: 100_000n,
      offsetStepPpb: 0n,
      lot: 1n,
      ageStepPips: 1000n,
      ageSlopePipsPerBlock: 250n,
      protocolFeePips: 100n,
      baseDecimals: 6,
      quoteDecimals: 6,
      listed: true,
      paused: false,
      minCliffBlocks: 3n,
      maxAgeBlocks: 5n,
      priorityTipFloorMwei: 50n,
      priorityPipsPerMwei: 2n,
      priorityCapPips: 500n,
    },
    baseState: token(start),
    quoteState: token(0n),
    word: packWord(BLOCK, 0n),
    freeBaseBalance: 25_000n,
    freeQuoteBalance: 25_000n,
    b20Paused: false,
  };
}

describe('canonical Python vectors', () => {
  it('loads all 2,000 distinct vector IDs', () => {
    expect(vectors).toHaveLength(2000);
    expect(new Set(vectors.map(v => v.id)).size).toBe(2000);
  });

  it.each(vectors)('vector $id ($market, buys base: $isBuy)', v => {
    const curve = computeCurve(
      BigInt(v.refSqrt),
      BigInt(v.bandPpm),
      BigInt(v.offsetStepPpb),
      BigInt(v.sqrtOffset),
      decodeFloat16(BigInt(v.l1Float)),
      decodeFloat16(BigInt(v.l2Float)),
      decodeFloat16(BigInt(v.kinkFloat)),
    );
    expect([curve.posMin, curve.posMax]).toEqual([
      BigInt(v.posMin),
      BigInt(v.posMax),
    ]);
    expect(
      quoteExactIn(
        curve,
        BigInt(v.startNet),
        v.isBuy,
        BigInt(v.amountIn),
        BigInt(v.feePips),
        BigInt(v.protoFeePips),
      ),
    ).toEqual({
      amountOut: BigInt(v.expectedOut),
      totalFee: BigInt(v.expectedTotalFee),
      protocolFee: BigInt(v.expectedProtoFee),
      endingPos: BigInt(v.expectedEndNet),
    });
  });
});

it('moves through both kinks in both directions and updates the outgoing buckets', () => {
  const original = pair(-1500n);
  let state = original;
  const steps = [
    { buy: true, input: 1000n, out: 1048n, end: -452n, fee: 3n },
    { buy: true, input: 1800n, out: 1761n, end: 1309n, fee: 5n },
    { buy: true, input: 280n, out: 243n, end: 1552n, fee: 1n },
    { buy: false, input: 2750n, out: 2792n, end: -1198n, fee: 4n },
  ];
  for (const step of steps) {
    const ctx = prepareQuote(state, step.buy, BLOCK, 0n, 0n, 501n);
    expect(quoteFill(ctx, step.input)).toEqual({
      amountOut: step.out,
      endingPos: step.end,
      totalFee: step.fee,
      protocolFee: 0n,
    });
    state = applySwap(ctx, step.input);
    expect(state.baseState.cumAtoms).toBe(step.end);
  }
  expect(state.baseState.bucketAvail).toBe(6948n);
  expect(state.quoteState.bucketAvail).toBe(7208n);
  expect(state.baseState.lastRefillTs).toBe(501n);
  expect(state.quoteState.lastRefillTs).toBe(501n);
  expect(state.freeBaseBalance).toBe(24698n);
  expect(state.freeQuoteBalance).toBe(25288n);
  expect(original.baseState.bucketAvail).toBe(10000n);
});

it.each([
  { buy: true, limit: 'curve' },
  { buy: true, limit: 'balance' },
  { buy: true, limit: 'bucket' },
  { buy: false, limit: 'curve' },
  { buy: false, limit: 'balance' },
  { buy: false, limit: 'bucket' },
])('maxIn brackets the $limit for buys=$buy', ({ buy, limit }) => {
  const state = pair();
  state.config.protocolFeePips = 1000n;
  if (limit === 'bucket') {
    const output = buy ? state.baseState : state.quoteState;
    output.bucketAvail = 325n;
  } else if (limit === 'balance') {
    if (buy) state.freeBaseBalance = 525n;
    else state.freeQuoteBalance = 1575n; // Includes a nonzero protocol reserve on the sale.
  }
  const ctx = prepareQuote(state, buy, BLOCK, 0n, 0n);
  const amount = maxIn(ctx);
  expect(amount).toBeGreaterThan(0n);
  expect(quoteFill(ctx, amount).amountOut).toBeGreaterThan(0n);
  expect(() => quoteFill(ctx, amount + 1n)).toThrow();
});

it('rejects dust, invalid input, and positions outside the curve', () => {
  const ctx = prepareQuote(pair(), true, BLOCK, 0n, 0n);
  expect(() => quoteFill(ctx, 0n)).toThrow('InvalidAmount');
  expect(() => quoteFill(ctx, UINT128_MAX + 1n)).toThrow('InvalidAmount');
  expect(() => quoteFill(ctx, 1n)).toThrow('ZeroOutput');
  expect(() => quoteFill(ctx, 100_000n)).toThrow('InsufficientLiquidity');
  const outside = prepareQuote(pair(-10_000n), false, BLOCK, 0n, 0n);
  expect(maxIn(outside)).toBe(0n);
  expect(() => quoteFill(outside, 1000n)).toThrow('OutOfBand');
  const emptyBucket = pair();
  emptyBucket.baseState.bucketAvail = 0n;
  expect(maxIn(prepareQuote(emptyBucket, true, BLOCK, 0n, 0n))).toBe(0n);
});

it('rejects invalid word flags, reserved bits, and float exponents', () => {
  expect(() => unpackWord(packWord(BLOCK, 0n, 4n))).toThrow('InvalidQuote');
  expect(() => unpackWord(packWord(BLOCK, 0n) | 1n)).toThrow('InvalidQuote');
  expect(() => decodeFloat16(119n << 9n)).toThrow('InvalidFloat');
  expect(decodeFloat16((118n << 9n) | 511n)).toBe(1023n << 118n);
  expect(decodeFloat16(0n)).toBe(0n);
});

it('applies the honest cliff and fee stack through uint32 block wrap', () => {
  const state = pair();
  const preWrap = (1n << 32n) - 2n;
  state.word = packWord(preWrap, 0n);
  expect(
    prepareQuote(state, true, 1n << 32n, 300n, 52_000_000n).totalFeePips,
  ).toBe(2604n);
  expect(
    prepareQuote(state, true, (1n << 32n) + 1n, 300n, 52_000_000n).totalFeePips,
  ).toBe(3604n);
  expect(
    prepareQuote(state, false, (1n << 32n) + 3n, 300n, 52_000_000n)
      .totalFeePips,
  ).toBe(3104n);
  expect(() => prepareQuote(state, true, (1n << 32n) + 4n, 0n, 0n)).toThrow(
    'QuoteExpired',
  );
  expect(priorityFeePips(state.config, 1_000_000_000n)).toBe(500n);
});

it('uses signed int64 acknowledgement wrap and the signed atom remainder', () => {
  const half = 1n << 63n;
  expect(unpackWord(packWord(BLOCK, -half)).ackCumLots).toBe(-half);
  expect(netAtomsFromAck(half * 10n + 7n, half - 1n, 10n)).toBe(17n);
  expect(netAtomsFromAck(-half * 10n - 7n, half - 1n, 10n)).toBe(3n);
  expect(netAtomsFromAck((half - 1n) * 10n, -half, 10n)).toBe(-10n);
  expect(netAtomsFromAck(-19n, -1n, 10n)).toBe(-9n);
});

it('refills only the debited bucket and reserves nonzero protocol fees', () => {
  const state = pair();
  state.quoteState.bucketAvail = 1150n;
  state.baseState.bucketAvail = 500n;
  state.config.protocolFeePips = 1000n;
  const ctx = prepareQuote(state, false, BLOCK, 0n, 0n, 510n);
  const trade = quoteFill(ctx, 1100n);
  const next = applySwap(ctx, 1100n);
  expect(trade.protocolFee).toBe(1n);
  expect(next.quoteState.protocolFeesOwed).toBe(1n);
  expect(next.quoteState.bucketAvail).toBe(1200n - trade.amountOut);
  expect(next.quoteState.lastRefillTs).toBe(510n);
  expect(next.freeQuoteBalance).toBe(25_000n - trade.amountOut - 1n);
  expect(next.freeBaseBalance).toBe(26_100n);
  expect(next.baseState.bucketAvail).toBe(500n);
  expect(next.baseState.lastRefillTs).toBe(500n);
});

it('caps maximum input at signed cumulative inventory headroom', () => {
  const state = pair(INT128_MIN + 1000n);
  state.config.lot = 1n << 64n;
  state.word = packWord(BLOCK, -(1n << 63n) + 1n);
  const ctx = prepareQuote(state, false, BLOCK, 0n, 0n);
  // Truncation toward zero puts the remainder near -2^64, outside the band.
  expect(maxIn(ctx)).toBe(0n);
  state.config.lot = 1n;
  state.word = packWord(BLOCK, 1000n);
  const atCenter = prepareQuote(state, false, BLOCK, 0n, 0n);
  expect(atCenter.start).toBe(0n);
  expect(maxIn(atCenter)).toBe(1000n);
  expect(() => quoteFill(atCenter, 1001n)).toThrow('CumAtomsOverflow');
});
