import { DeepReadonly } from 'ts-essentials';
import {
  divPriceX128Down,
  isValidLevel,
  LEVEL_INDEX_OFFSET,
  levelToPriceX128,
  MAX_LEVEL,
  minCostForOne,
  MIN_LEVEL,
  mulPriceX128Up,
} from './levels';
import { BookSide, BookState } from './types';

const MAX_INT128 = (1n << 127n) - 1n;

// A live level in the order a take visits it. `priceX128` is the price of the
// makers' sell token in their buy token.
export type QuoteLevel = {
  level: number;
  size: bigint;
  priceX128: bigint;
};

export type TakeQuote = {
  // what the taker receives
  calculated: bigint;
  // deepest level the take reads
  lastLevel: number;
  exhaustedLevels: number;
};

const quoteLevelsCache = new WeakMap<object, QuoteLevel[]>();

// Asks sell token0 and are taken from the lowest level up. Bids sell token1
// and are taken from the highest level down.
export function getQuoteLevels(
  book: DeepReadonly<BookState>,
  takeAsks: boolean,
): QuoteLevel[] {
  const side = takeAsks ? book.asks : book.bids;

  let levels = quoteLevelsCache.get(side);
  if (!levels) {
    levels = Object.entries(side)
      .map(([key, size]) => {
        const level = Number(key);
        return {
          level,
          size,
          priceX128: levelToPriceX128(takeAsks ? level : -level),
        };
      })
      .sort((a, b) => (takeAsks ? a.level - b.level : b.level - a.level));
    quoteLevelsCache.set(side, levels);
  }

  return levels;
}

// Mirrors an exact input of LimitOrders._take for a window that starts at the
// best level and reaches every level the take needs. Returns null when the
// levels cannot absorb the whole amount: the router then reverts instead of
// filling a part of it.
export function quoteTake(
  levels: readonly QuoteLevel[],
  amount: bigint,
): TakeQuote | null {
  if (amount <= 0n || amount > MAX_INT128 || !levels.length) return null;

  let remaining = amount;
  let calculated = 0n;
  let exhaustedLevels = 0;
  let lastLevel = levels[0].level;

  for (const { level, size, priceX128 } of levels) {
    lastLevel = level;

    // the most the input buys at this price, rounded down
    const cap = divPriceX128Down(remaining, priceX128);

    if (cap !== 0n) {
      const filled = size < cap ? size : cap;
      if (filled === size) exhaustedLevels++;

      // the taker pays rounded up, which is never more than is left
      remaining -= mulPriceX128Up(filled, priceX128);
      calculated += filled;
    }

    // Prices only get worse past this level, so an input that cannot pay for
    // one more unit here ends the take, and the book keeps what is left of it.
    if (remaining < minCostForOne(priceX128)) remaining = 0n;

    if (remaining === 0n) break;
  }

  // the contract reverts past an int128
  if (remaining !== 0n || calculated > MAX_INT128) return null;

  return { calculated, lastLevel, exhaustedLevels };
}

// Widens [best level, deepest quoted level] to the bitmap words it already
// reads, which costs no gas and lets the take use a better level placed, or
// fall back to a worse one resting, in those words.
export function takeWindow(
  bestLevel: number,
  lastLevel: number,
  takeAsks: boolean,
): { startLevel: number; limitLevel: number } {
  const wordStart = (level: number) =>
    Math.max(
      MIN_LEVEL,
      ((level + LEVEL_INDEX_OFFSET) & ~0xff) - LEVEL_INDEX_OFFSET,
    );
  const wordEnd = (level: number) =>
    Math.min(
      MAX_LEVEL,
      ((level + LEVEL_INDEX_OFFSET) | 0xff) - LEVEL_INDEX_OFFSET,
    );

  return takeAsks
    ? { startLevel: wordStart(bestLevel), limitLevel: wordEnd(lastLevel) }
    : { startLevel: wordEnd(bestLevel), limitLevel: wordStart(lastLevel) };
}

export const TAKE_LOG_BYTES = 104;
const SET_LOG_HEADER_BYTES = 60;
const SET_LOG_OPERATION_BYTES = 96;
const SET_LOG_FOOTER_BYTES = 32;

export type TakeLog = {
  kind: 'take';
  token0: string;
  token1: string;
  startLevel: number;
  limitLevel: number;
  delta0: bigint;
  delta1: bigint;
};

export type SetOperation = {
  isToken1: boolean;
  level: number;
  size: bigint;
  placed: boolean;
  previousLevel: number;
  removed: bigint;
};

export type SetLog = {
  kind: 'set';
  token0: string;
  token1: string;
  operations: SetOperation[];
};

const toInt = (value: bigint, bits: number) =>
  Number(BigInt.asIntN(bits, value));

// The contract logs without topics, so a log is told apart by its length: a
// take is 104 bytes and a batch of maker operations is 92 + 96n bytes.
export function decodeLog(data: string): TakeLog | SetLog | null {
  const hex = data.startsWith('0x') ? data.slice(2) : data;
  const bytes = hex.length / 2;

  const address = (offset: number) =>
    `0x${hex.slice(offset * 2, offset * 2 + 40)}`.toLowerCase();
  const word = (offset: number) =>
    BigInt(`0x${hex.slice(offset * 2, offset * 2 + 64)}`);

  if (bytes === TAKE_LOG_BYTES) {
    const params = word(40);
    const update = word(72);

    return {
      kind: 'take',
      token0: address(0),
      token1: address(20),
      startLevel: toInt(params >> 24n, 24),
      limitLevel: toInt(params, 24),
      delta0: BigInt.asIntN(128, update >> 128n),
      delta1: BigInt.asIntN(128, update),
    };
  }

  const operationBytes = bytes - SET_LOG_HEADER_BYTES - SET_LOG_FOOTER_BYTES;
  if (operationBytes <= 0 || operationBytes % SET_LOG_OPERATION_BYTES !== 0) {
    return null;
  }

  const operations: SetOperation[] = [];
  for (
    let offset = SET_LOG_HEADER_BYTES;
    offset < bytes - SET_LOG_FOOTER_BYTES;
    offset += SET_LOG_OPERATION_BYTES
  ) {
    const params = word(offset + 32);
    const result = word(offset + 64);

    operations.push({
      isToken1: ((params >> 136n) & 1n) === 1n,
      level: toInt(params >> 112n, 24),
      size: BigInt.asUintN(112, params),
      placed: ((result >> 248n) & 1n) === 1n,
      previousLevel: toInt(result >> 224n, 24),
      removed: BigInt.asUintN(112, result >> 112n),
    });
  }

  return {
    kind: 'set',
    token0: address(20),
    token1: address(40),
    operations,
  };
}

export const bookKey = (token0: string, token1: string) =>
  `${token0}_${token1}`.toLowerCase();

export const emptyBook = (token0: string, token1: string): BookState => ({
  token0: token0.toLowerCase(),
  token1: token1.toLowerCase(),
  asks: {},
  bids: {},
});

// Thrown when a log does not fit the tracked depth, so the state has to be
// read from the contract again.
export class BookStateMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BookStateMismatchError';
  }
}

function withLevel(side: BookSide, level: number, size: bigint): BookSide {
  const next = { ...side };
  if (size === 0n) delete next[level];
  else next[level] = size;
  return next;
}

// What a taker received is filled level by level in price order: every level
// before the last one visited is exhausted.
function applyTake(book: DeepReadonly<BookState>, log: TakeLog): BookState {
  const takeAsks = log.delta0 < 0n;
  let received = -(takeAsks ? log.delta0 : log.delta1);
  if (received <= 0n) return book as BookState;

  const [low, high] = takeAsks
    ? [log.startLevel, log.limitLevel]
    : [log.limitLevel, log.startLevel];

  const side: BookSide = { ...(takeAsks ? book.asks : book.bids) };

  for (const { level, size } of getQuoteLevels(book, takeAsks)) {
    if (received === 0n) break;
    if (level < low || level > high) continue;

    const filled = size < received ? size : received;
    received -= filled;
    if (filled === size) delete side[level];
    else side[level] = size - filled;
  }

  if (received !== 0n) {
    throw new BookStateMismatchError(
      `take of ${bookKey(book.token0, book.token1)} exceeds the tracked depth`,
    );
  }

  return takeAsks
    ? { ...(book as BookState), asks: side }
    : { ...(book as BookState), bids: side };
}

function applySet(book: DeepReadonly<BookState>, log: SetLog): BookState {
  let asks = book.asks as BookSide;
  let bids = book.bids as BookSide;

  for (const op of log.operations) {
    let side = op.isToken1 ? bids : asks;

    if (op.removed !== 0n) {
      const size = side[op.previousLevel] ?? 0n;
      if (size < op.removed) {
        throw new BookStateMismatchError(
          `removal from ${bookKey(book.token0, book.token1)} level ${
            op.previousLevel
          } exceeds the tracked depth`,
        );
      }
      side = withLevel(side, op.previousLevel, size - op.removed);
    }

    if (op.placed) {
      if (!isValidLevel(op.level)) {
        throw new BookStateMismatchError(`invalid level ${op.level}`);
      }
      side = withLevel(side, op.level, (side[op.level] ?? 0n) + op.size);
    }

    if (op.isToken1) bids = side;
    else asks = side;
  }

  return { token0: book.token0, token1: book.token1, asks, bids };
}

export function applyLog(
  book: DeepReadonly<BookState>,
  log: TakeLog | SetLog,
): BookState {
  return log.kind === 'take' ? applyTake(book, log) : applySet(book, log);
}

// The levels whose depth a log may have changed without the log saying which
// ones: placements name their level, removals name the one the order left.
export function touchedLevels(
  log: SetLog,
): { isToken1: boolean; level: number }[] {
  const touched: { isToken1: boolean; level: number }[] = [];
  for (const op of log.operations) {
    if (op.removed !== 0n) {
      touched.push({ isToken1: op.isToken1, level: op.previousLevel });
    }
    if (op.placed) touched.push({ isToken1: op.isToken1, level: op.level });
  }
  return touched;
}
