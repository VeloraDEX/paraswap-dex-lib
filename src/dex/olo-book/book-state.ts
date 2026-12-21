// OloBook's book, rebuilt from its logs: the part of the indexer state machine
// that pricing needs (the markets, their versions and every live order's tick,
// q, open units and side).
//
// Specification: limitorder-org/v1-periphery, docs/OLO_INDEXING.md: identities
// and words (sections 1-2), the multicall stream (3.2), the events (4) and the
// transitions (5.2). Balances, fee pots, history and queue order are not kept:
// a take's price depends on none of them.
import { Interface, LogDescription } from '@ethersproject/abi';
import { Log } from '../../types';
import OloBookABI from '../../abi/olo-book/OloBook.json';
import { Market, MarketVersion, PoolOrder, PoolState } from './types';
import { toUnits } from './math';

export const oloBookIface = new Interface(OloBookABI);

/** A log the state cannot follow: the state must be rebuilt from the chain. */
export class OloStateError extends Error {}

const M26 = (1n << 26n) - 1n;
const M30 = (1n << 30n) - 1n;
const M61 = (1n << 61n) - 1n;
const M112 = (1n << 112n) - 1n;

export const toWordHex = (w: bigint) => '0x' + w.toString(16).padStart(64, '0');

// ----------------------------------------------------------- config words

/** A config word's fields (section 1.1). */
export function decodeConfig(c: bigint) {
  return {
    baseId: Number(c & 0xffffffffn),
    quoteId: Number((c >> 32n) & 0xffffffffn),
    spacing: Number((c >> 64n) & 0x3ffn),
    proprietary: ((c >> 170n) & 1n) === 1n,
    feePpm: Number((c >> 188n) & 0xfffffn),
    version: Number((c >> 208n) & 0xffffn),
    marketId: Number(c >> 224n),
    hasTag: ((c >> 174n) & ((1n << 50n) - 1n)) !== 0n,
  };
}

/** The market key K of a config word: every bit but the tag's. */
export const keyOf = (c: bigint) => c & ~(((1n << 50n) - 1n) << 174n);

/** The tag a take's params carry (bits 206-255) for a version's C. */
export const tagCarried = (c: bigint) =>
  ((c >> 174n) & ((1n << 50n) - 1n)) << 206n;

// ------------------------------------------------------------ batch words

/** Sub-order i of a slot's main word (section 2): undefined when empty. */
export function subOrder(word: bigint, i: number): PoolOrder | undefined {
  const sub = (word >> BigInt(2 + 61 * i)) & M61;
  if (sub === 0n) return undefined;
  return {
    tick: Number(sub & M26),
    q: Number((sub >> 26n) & 0x1fn),
    open: (sub >> 31n) & M30,
    isBid: ((word >> BigInt(246 + i)) & 1n) === 1n,
  };
}

const liveMask = (word: bigint) => {
  let mask = 0;
  for (let i = 0; i < 4; i++) {
    if (((word >> BigInt(2 + 61 * i)) & M61) !== 0n) mask |= 1 << i;
  }
  return mask;
};

/** Whether a slot holds an order a take can fill (open units somewhere). */
const slotHasOpen = (word: bigint) => {
  for (let i = 0; i < 4; i++) {
    if (((word >> BigInt(2 + 61 * i + 31)) & M30) !== 0n) return true;
  }
  return false;
};

/** A pool position's word (`orderWord`, section 2) as a live order (open or filled units), or undefined. */
export function decodePositionWord(word: bigint): PoolOrder | undefined {
  const open = (word >> 33n) & M30;
  const filled = (word >> 63n) & M30;
  if (open === 0n && filled === 0n) return undefined;
  return {
    tick: Number(word & M26),
    q: Number((word >> 26n) & 0x7fn),
    open,
    isBid: ((word >> 93n) & 1n) === 1n,
  };
}

export const slotKey = (maker: string, slot: number) =>
  `${maker.toLowerCase()}_${slot}`;

// ------------------------------------------------------------------ state

export const emptyState = (): PoolState => ({ markets: {} });

/** A copy the reducer may change without touching `state` (states are kept per block for reorgs). */
export function cloneState(state: PoolState): PoolState {
  const markets: Record<string, Market> = {};
  for (const [id, m] of Object.entries(state.markets)) {
    const versions: Record<string, MarketVersion> = {};
    for (const [v, ver] of Object.entries(m.versions)) {
      const positions: Record<string, PoolOrder> = {};
      for (const [pos, o] of Object.entries(ver.positions)) {
        positions[pos] = { ...o };
      }
      versions[v] = { ...ver, positions, slots: { ...ver.slots } };
    }
    markets[id] = { ...m, versions };
  }
  return { markets };
}

function versionOf(
  state: PoolState,
  marketId: number,
  version: number,
): MarketVersion {
  const ver = state.markets[marketId]?.versions[version];
  if (!ver) {
    throw new OloStateError(`unknown version ${marketId}.${version}`);
  }
  return ver;
}

/** The version a stream's header word names (section 3.2): a K is the current one. */
function versionOfWord(state: PoolState, w: bigint): MarketVersion | undefined {
  const cfg = decodeConfig(w);
  const market = state.markets[cfg.marketId];
  if (!market) return undefined;
  if (!cfg.hasTag) return market.versions[market.currentVersion];
  const ver = market.versions[cfg.version];
  return ver && BigInt(ver.c) === w ? ver : undefined;
}

// ------------------------------------------------------------ transitions

/**
 * Applies one book log to `state` in place (`state` must be a copy the caller
 * owns). Returns false for a log that changes nothing pricing reads. Throws
 * OloStateError for a log the state cannot follow.
 */
export function applyLog(state: PoolState, log: Readonly<Log>): boolean {
  let ev: LogDescription;
  try {
    ev = oloBookIface.parseLog(log);
  } catch {
    return false; // an event pricing does not read
  }
  switch (ev.name) {
    case 'MarketListed':
      return onMarketListed(state, ev);
    case 'MarketConfigSet':
      return onMarketConfigSet(state, ev);
    case 'Placed':
    case 'Modified':
      return onRest(state, ev.args.packed.toBigInt());
    case 'Cancelled':
      return onCancelled(state, ev.args.packed.toBigInt());
    case 'Claimed':
      return onClaimed(state, ev.args.packed.toBigInt());
    case 'BatchUpdated':
      return onBatchUpdated(state, ev);
    case 'Take':
      return onTake(state, ev);
    case 'Ops':
      return onOps(state, ev.args.ops as string);
    default:
      return false;
  }
}

function onMarketListed(state: PoolState, ev: LogDescription): boolean {
  const c: bigint = ev.args.config.toBigInt();
  const cfg = decodeConfig(c);
  const marketId = Number(ev.args.marketId);
  if (cfg.marketId !== marketId || cfg.version !== 1) {
    throw new OloStateError(`MarketListed ${marketId}: malformed config`);
  }
  state.markets[marketId] = {
    marketId,
    base: (ev.args.base as string).toLowerCase(),
    quote: (ev.args.quote as string).toLowerCase(),
    proprietary: cfg.proprietary,
    currentVersion: 1,
    versions: {
      1: {
        version: 1,
        c: toWordHex(c),
        feePpm: cfg.feePpm,
        positions: {},
        slots: {},
      },
    },
  };
  return true;
}

function onMarketConfigSet(state: PoolState, ev: LogDescription): boolean {
  const c: bigint = ev.args.config.toBigInt();
  const cfg = decodeConfig(c);
  const marketId = Number(ev.args.marketId);
  const market = state.markets[marketId];
  const version = Number(ev.args.version);
  if (
    !market ||
    version !== market.currentVersion + 1 ||
    cfg.version !== version ||
    cfg.marketId !== marketId ||
    keyOf(c) !== keyOf(BigInt(market.versions[market.currentVersion].c))
  ) {
    throw new OloStateError(`MarketConfigSet ${marketId}.${version}`);
  }
  market.versions[version] = {
    version,
    c: toWordHex(c),
    feePpm: cfg.feePpm,
    positions: {},
    slots: {},
  };
  market.currentVersion = version;
  return true;
}

/** The maker events' packed word (section 4.1). */
function decodeMakerPacked(packed: bigint) {
  return {
    tick: Number(packed & M26),
    isBid: ((packed >> 26n) & 1n) === 1n,
    q: Number((packed >> 27n) & 0x1fn),
    amount: (packed >> 32n) & M112,
    pos: Number((packed >> 144n) & 0xffffffffn),
    version: Number((packed >> 176n) & 0xffffn),
    marketId: Number((packed >> 192n) & 0xffffffffn),
  };
}

// Placed and Modified: the position holds the order as the event states it
// (a Modified keeps the side, which its word carries too).
function onRest(state: PoolState, packed: bigint): boolean {
  const p = decodeMakerPacked(packed);
  const ver = versionOf(state, p.marketId, p.version);
  ver.positions[p.pos] = {
    tick: p.tick,
    q: p.q,
    open: p.amount / 10n ** BigInt(p.q),
    isBid: p.isBid,
  };
  return true;
}

function onCancelled(state: PoolState, packed: bigint): boolean {
  const p = decodeMakerPacked(packed);
  delete versionOf(state, p.marketId, p.version).positions[p.pos];
  return true;
}

// A claim ends an order with nothing open; one with open units rests on.
function onClaimed(state: PoolState, packed: bigint): boolean {
  const p = decodeMakerPacked(packed);
  return endIfFilled(versionOf(state, p.marketId, p.version), p.pos);
}

function endIfFilled(ver: MarketVersion, pos: number): boolean {
  if (ver.positions[pos]?.open !== 0n) return false;
  delete ver.positions[pos];
  return true;
}

// BatchUpdated: the event's word is the slot's main word after the call.
function onBatchUpdated(state: PoolState, ev: LogDescription): boolean {
  const packed: bigint = ev.args.packed.toBigInt();
  const slot = Number((packed >> 128n) & 0xffffn);
  const version = Number((packed >> 144n) & 0xffffn);
  const marketId = Number((packed >> 160n) & 0xffffffffn);
  const ver = versionOf(state, marketId, version);
  const word: bigint = ev.args.word.toBigInt();
  setSlotWord(ver, slotKey(ev.args.maker, slot), word);
  return true;
}

/** A slot's main word kept, or the slot dropped when no sub-order has open units. */
export function setSlotWord(ver: MarketVersion, key: string, word: bigint) {
  if (liveMask(word) === 0 || !slotHasOpen(word)) delete ver.slots[key];
  else ver.slots[key] = word;
}

// Take: each fill record takes units from its order (section 4.4, 5.2).
function onTake(state: PoolState, ev: LogDescription): boolean {
  const marketKey = BigInt(ev.args.marketKey.toString());
  const ver = versionOf(
    state,
    Number(marketKey >> 16n),
    Number(marketKey & 0xffffn),
  );
  const packed: bigint = ev.args.packed.toBigInt();
  const buy = (packed & 1n) === 1n;
  const count = Number(packed >> 8n);
  const fills = hexToBytes(ev.args.fills as string);
  let records = 0;
  let base = 0n;
  let at = 0;
  const need = (n: number) => {
    if (at + n > fills.length) throw new OloStateError('Take: fills cut short');
  };
  while (at < fills.length) {
    need(4);
    const kind = fills[at];
    const len = readUint(fills, at + 1, 3);
    at += 4;
    need(len);
    const end = at + len;
    if (kind === 0) {
      if (len % 9 !== 0) throw new OloStateError('Take: pool records');
      for (; at < end; at += 9) {
        const pos = readUint(fills, at, 4);
        const q = fills[at + 4];
        const units = BigInt(readUint(fills, at + 5, 4));
        const order = ver.positions[pos];
        if (
          !order ||
          order.isBid === buy ||
          order.q !== q ||
          units > order.open
        ) {
          throw new OloStateError(`Take: pool fill at ${pos}`);
        }
        // a fully filled order stays until its claim or cancel ends it
        ver.positions[pos] = { ...order, open: order.open - units };
        base += units * 10n ** BigInt(q);
        records++;
      }
    } else if (kind === 1) {
      while (at < end) {
        if (at + 23 > end) throw new OloStateError('Take: batch group');
        const maker = '0x' + bytesToHex(fills.subarray(at, at + 20));
        const slot = readUint(fills, at + 20, 2);
        const n = fills[at + 22];
        at += 23;
        if (at + 6 * n > end) throw new OloStateError('Take: batch group');
        const key = slotKey(maker, slot);
        let word = ver.slots[key] ?? 0n;
        for (let r = 0; r < n; r++, at += 6) {
          const i = fills[at];
          const q = fills[at + 1];
          const units = BigInt(readUint(fills, at + 2, 4));
          const sub = i < 4 ? subOrder(word, i) : undefined;
          if (!sub || sub.isBid === buy || sub.q !== q || units > sub.open) {
            throw new OloStateError(`Take: batch fill at ${key}.${i}`);
          }
          word -= units << BigInt(2 + 61 * i + 31);
          base += units * 10n ** BigInt(q);
          records++;
        }
        setSlotWord(ver, key, word);
      }
    } else {
      throw new OloStateError(`Take: fills kind ${kind}`);
    }
  }
  if (records !== count || base !== ev.args.baseAmount.toBigInt()) {
    throw new OloStateError('Take: fills do not match the totals');
  }
  return true;
}

// Ops: a maker's multicall stream (section 3.2), applied op by op; its TAKE
// ops' own Take events came first and were applied as they came.
function onOps(state: PoolState, opsHex: string): boolean {
  const b = hexToBytes(opsHex);
  if (b.length < 1) throw new OloStateError('Ops: empty');
  const nM = b[0];
  let at = 1;
  if (at + 32 * nM > b.length) throw new OloStateError('Ops: header');
  const words: bigint[] = [];
  for (let i = 0; i < nM; i++, at += 32) {
    words.push(BigInt('0x' + bytesToHex(b.subarray(at, at + 32))));
  }
  const version = (c: number) => {
    const ver = c < nM ? versionOfWord(state, words[c]) : undefined;
    if (!ver) throw new OloStateError(`Ops: market index ${c}`);
    return ver;
  };
  const need = (n: number) => {
    if (at + n > b.length) throw new OloStateError('Ops: op cut short');
  };
  while (at < b.length) {
    const code = b[at];
    switch (code) {
      case 0x01: {
        // PLACE: c u8 | tick u32 | side u8 | amount u112 | pos u32
        need(25);
        const ver = version(b[at + 1]);
        const tick = readUint(b, at + 2, 4);
        const side = b[at + 6];
        const amount = readBig(b, at + 7, 14);
        const pos = readUint(b, at + 21, 4);
        const { units, q } = toUnits(amount);
        ver.positions[pos] = { tick, q, open: units, isBid: (side & 1) === 1 };
        at += 25;
        break;
      }
      case 0x02: {
        // CANCEL: c u8 | pos u32
        need(6);
        delete version(b[at + 1]).positions[readUint(b, at + 2, 4)];
        at += 6;
        break;
      }
      case 0x03:
        // CLAIM: ends an order with nothing open
        need(6);
        endIfFilled(version(b[at + 1]), readUint(b, at + 2, 4));
        at += 6;
        break;
      case 0x04: {
        // MODIFY: c u8 | pos u32 | newTick u32 | newAmount u112
        need(24);
        const ver = version(b[at + 1]);
        const pos = readUint(b, at + 2, 4);
        const order = ver.positions[pos];
        const tick = readUint(b, at + 6, 4);
        const { units, q } = toUnits(readBig(b, at + 10, 14));
        // the side is not in the stream: it is the live order's
        if (!order) throw new OloStateError(`Ops: MODIFY of position ${pos}`);
        ver.positions[pos] = { tick, q, open: units, isBid: order.isBid };
        at += 24;
        break;
      }
      case 0x05:
      case 0x06:
        need(21); // DEPOSIT, WITHDRAW: balances only
        at += 21;
        break;
      case 0x07: {
        // TAKE: 29 bytes and its list (its length at bytes 27-28)
        need(29);
        at += 29 + readUint(b, at + 27, 2);
        break;
      }
      default:
        throw new OloStateError(`Ops: op code ${code}`);
    }
  }
  return true;
}

// ------------------------------------------------------------------ bytes

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(h, 'hex'));
}

const bytesToHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function readUint(b: Uint8Array, at: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[at + i];
  return v;
}

function readBig(b: Uint8Array, at: number, n: number): bigint {
  let v = 0n;
  for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(b[at + i]);
  return v;
}
