// Offline tests of the cold start: the package's own checks, and the event
// pool starting from it (or falling back to the full replay) against a fake
// chain that answers eth_getLogs, eth_getBlockByNumber and the book's reads.
import {
  ColdStartError,
  ColdStartPackage,
  stateFromColdStart,
} from './cold-start';
import { OloBookEventPool } from './olo-book-pool';
import { oloBookIface, toWordHex } from './book-state';
import { DexParams, PoolState } from './types';

const BOOK = '0xBF6fF6396D192a8e34F986203E745A95CF34b780';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const MAKER = '0x1111111111111111111111111111111111111111';
const HASH = '0x' + 'ab'.repeat(32);

const config = (version: number, feePpm: number) =>
  1n |
  (2n << 32n) |
  (1n << 64n) |
  (BigInt(feePpm) << 188n) |
  (BigInt(version) << 208n) |
  (1n << 224n);
const C1 = config(1, 500);
const C2 = config(2, 300);

// orderWord: tick 0-25 | q 26-32 | open 33-62 | filled 63-92 | isBid 93 | USED 94 | owner 96-
const position = (tick: number, q: number, open: bigint, isBid: boolean) =>
  BigInt(tick) |
  (BigInt(q) << 26n) |
  (open << 33n) |
  (BigInt(isBid) << 93n) |
  (1n << 94n) |
  (BigInt(MAKER) << 96n);
// a main word with one sub-order (index 0)
const slotWord = (tick: number, q: number, open: bigint, isBid: boolean) =>
  2n |
  ((BigInt(tick) | (BigInt(q) << 26n) | (open << 31n)) << 2n) |
  (BigInt(isBid) << 246n);

const ASK = position(26_250_000, 10, 100_000_000n, false);
const BID = position(26_249_000, 10, 50_000_000n, true);
const SLOT = slotWord(26_250_100, 12, 500n, false);

const pkg = (over: Partial<ColdStartPackage> = {}): ColdStartPackage => ({
  schemaVersion: 1,
  chainId: 1,
  book: BOOK,
  block: 100,
  blockHash: HASH,
  markets: [
    {
      marketId: 1,
      base: WETH,
      quote: USDC,
      currentVersion: 2,
      versions: [
        { version: 1, config: toWordHex(C1) },
        { version: 2, config: toWordHex(C2) },
      ],
    },
  ],
  positions: [
    { marketId: 1, version: 1, pos: 7, word: toWordHex(ASK) },
    { marketId: 1, version: 2, pos: 3, word: toWordHex(BID) },
  ],
  slots: [
    {
      marketId: 1,
      version: 2,
      maker: MAKER,
      slot: 5,
      word: toWordHex(SLOT),
      set: toWordHex(1n << 255n),
    },
  ],
  brokers: [],
  strategies: [],
  ...over,
});

const expectState = { chainId: 1, book: BOOK, startBlock: 10 };

describe('OloBook cold-start package', () => {
  it('reads markets, versions, positions and slots', () => {
    const s = stateFromColdStart(pkg(), expectState);
    const m = s.markets[1];
    expect(m.base).toBe(WETH);
    expect(m.currentVersion).toBe(2);
    expect(m.versions[1].feePpm).toBe(500);
    expect(m.versions[2].feePpm).toBe(300);
    expect(m.versions[1].positions[7]).toEqual({
      tick: 26_250_000,
      q: 10,
      open: 100_000_000n,
      isBid: false,
      filled: 0n,
      owner: MAKER,
    });
    expect(m.versions[2].slots[`${MAKER}_5`]).toBe(SLOT);
  });

  it('refuses a package that is not this book or does not hang together', () => {
    const bad: Partial<ColdStartPackage>[] = [
      { schemaVersion: 2 },
      { chainId: 56 },
      { book: MAKER },
      { block: 5 }, // before the deployment
      { blockHash: '0x12' },
      { positions: [{ marketId: 1, version: 3, pos: 1, word: '0x1' }] },
      { positions: [{ marketId: 2, version: 1, pos: 1, word: '0x1' }] },
      {
        markets: [
          {
            marketId: 1,
            base: WETH,
            quote: USDC,
            currentVersion: 2,
            versions: [{ version: 2, config: toWordHex(C2) }],
          },
        ], // version 1 missing
        positions: [],
        slots: [],
      },
      {
        markets: [
          {
            marketId: 1,
            base: WETH,
            quote: USDC,
            currentVersion: 1,
            versions: [{ version: 1, config: toWordHex(C2) }],
          },
        ], // C of another version
        positions: [],
        slots: [],
      },
    ];
    for (const over of bad) {
      expect(() => stateFromColdStart(pkg(over), expectState)).toThrow(
        ColdStartError,
      );
    }
  });

  it('reads a seat expiry given as a decimal string, up to 2^64 - 1', () => {
    const CLONE = '0x2222222222222222222222222222222222222222';
    const STRATEGY = '0x3333333333333333333333333333333333333333';
    const withExpiry = (expiry: string) =>
      pkg({
        brokers: [{ broker: CLONE, paused: false }],
        strategies: [
          {
            strategy: STRATEGY,
            broker: CLONE,
            policy: { enabled: true, minEligibleFilled: '0' },
            seat: {
              expiry,
              generation: '1',
              actions: 15,
              active: true,
              allMarkets: true,
              markets: [],
            },
            pairs: [],
          },
        ],
      });
    const never = stateFromColdStart(
      withExpiry('18446744073709551615'),
      expectState,
    );
    const seat = never.clones[CLONE].seats[STRATEGY];
    expect(seat.expiry).toBeGreaterThan(Date.now() / 1000);
    expect(seat.generation).toBe(1n);
    expect(
      stateFromColdStart(withExpiry('1700000000'), expectState).clones[CLONE]
        .seats[STRATEGY].expiry,
    ).toBe(1_700_000_000);
    for (const bad of ['18446744073709551616', '-1', '1e9', '0x10', '']) {
      expect(() => stateFromColdStart(withExpiry(bad), expectState)).toThrow(
        ColdStartError,
      );
    }
  });
});

// ------------------------------------------------------------ a fake chain

type Chain = {
  head: number;
  blockHash: string;
  marketCount: number;
  configOf: bigint;
  words: Map<string, bigint>;
  logsAsked: [number, number][];
  coldStart: () => Promise<ColdStartPackage>;
  /** The BrokerFactory's implementation, each broker's strategy and each address's code. */
  implementation?: string;
  strategyOf?: Record<string, string>;
  code?: Record<string, string>;
  /** Whether an eth_getLogs call (counted from 0) of this many blocks is refused. */
  refuseLogs?: (call: number, blocks: number) => boolean;
  logCalls?: number;
  /** The node no longer serves the state the reads are made at. */
  readsFail?: boolean;
};

function fakeHelper(chain: Chain) {
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  return {
    getLogger: () => logger,
    httpRequest: { get: () => chain.coldStart() },
    provider: {
      getBlockNumber: async () => chain.head,
      getBlock: async (n: number) => ({ number: n, hash: chain.blockHash }),
      getCode: async (a: string) => chain.code?.[a.toLowerCase()] ?? '0x',
      send: async (method: string, args: any[]) => {
        if (method !== 'eth_getLogs') throw new Error(method);
        const call = (chain.logCalls = (chain.logCalls ?? -1) + 1);
        const blocks = Number(args[0].toBlock) - Number(args[0].fromBlock) + 1;
        if (chain.refuseLogs?.(call, blocks)) throw new Error('refused');
        chain.logsAsked.push([
          Number(args[0].fromBlock),
          Number(args[0].toBlock),
        ]);
        return [];
      },
    },
    multiWrapper: {
      defaultBatchSize: 500,
      tryAggregate: async (_: boolean, calls: any[]) =>
        calls.map(c => {
          if (chain.readsFail) throw new Error('missing trie node');
          const word = (a?: string) => ({
            success: true,
            returnData: c.decodeFunction({
              success: true,
              returnData: '0x' + (a ?? '0x').slice(2).padStart(64, '0'),
            }),
          });
          if (c.target === params.brokerFactory)
            return word(chain.implementation);
          if (c.target === params.flipStrategyFactory) {
            const broker = '0x' + c.callData.slice(-40);
            return word(chain.strategyOf?.[broker]);
          }
          // a clone's or a strategy's own reads: not answered here
          if (c.target.toLowerCase() !== BOOK.toLowerCase())
            return { success: false };
          const tx = oloBookIface.parseTransaction({ data: c.callData });
          const enc = (v: unknown[]) =>
            oloBookIface.encodeFunctionResult(tx.name, v);
          let ret: string;
          if (tx.name === 'marketCount') ret = enc([chain.marketCount]);
          else if (tx.name === 'configOf') ret = enc([chain.configOf]);
          else {
            const key = [tx.name, ...tx.args.map(String)]
              .join(':')
              .toLowerCase();
            const w = chain.words.get(key) ?? 0n;
            ret = tx.name === 'batchOf' ? enc([w, 0n]) : enc([w]);
          }
          return {
            success: true,
            returnData: c.decodeFunction({ success: true, returnData: ret }),
          };
        }),
    },
  } as any;
}

const params: DexParams = {
  book: BOOK,
  router: MAKER,
  startBlock: 10,
  logsBlockRange: 1_000,
  coldStartUrl: 'https://example.invalid/v1/{chainId}/coldstart/latest',
  brokerFactory: '0x2222222222222222222222222222222222222222',
  flipStrategyFactory: '0x3333333333333333333333333333333333333333',
};

function chainMatchingPackage(): Chain {
  const words = new Map<string, bigint>([
    [`orderword:${C1}:7`, ASK],
    [`orderword:${C2}:3`, BID],
    [`batchof:${C2}:${MAKER}:5`, SLOT],
  ]);
  return {
    head: 150,
    blockHash: HASH,
    marketCount: 1,
    configOf: C2,
    words,
    logsAsked: [],
    coldStart: async () => pkg(),
  };
}

async function generate(chain: Chain): Promise<PoolState> {
  const pool = new OloBookEventPool(
    'OloBook',
    1,
    fakeHelper(chain),
    fakeHelper(chain).getLogger(),
    params,
  );
  (pool as any).logRetryDelayMs = 0;
  return (await pool.generateState(chain.head)) as PoolState;
}

describe('OloBook cold start', () => {
  it('starts from the package and replays only the logs after it', async () => {
    const chain = chainMatchingPackage();
    const s = await generate(chain);
    expect(chain.logsAsked).toEqual([[101, 150]]);
    expect(s.markets[1].versions[1].positions[7].open).toBe(100_000_000n);
    expect(s.markets[1].versions[2].slots[`${MAKER}_5`]).toBe(SLOT);
  });

  it('keeps the chain word where the package differs', async () => {
    const chain = chainMatchingPackage();
    chain.words.set(`orderword:${C2}:3`, 0n); // the bid is gone on chain
    const s = await generate(chain);
    expect(s.markets[1].versions[2].positions[3]).toBeUndefined();
    expect(chain.logsAsked).toEqual([[101, 150]]);
  });

  const fallsBack = async (change: (c: Chain) => void) => {
    const chain = chainMatchingPackage();
    change(chain);
    const s = await generate(chain);
    // the full replay: from the deployment block, and nothing from the package
    expect(chain.logsAsked[chain.logsAsked.length - 1][1]).toBe(chain.head);
    expect(chain.logsAsked.some(([from]) => from === 10)).toBe(true);
    expect(s.markets[1]).toBeUndefined();
  };

  it('falls back when the block hash differs (a reorged package)', () =>
    fallsBack(c => (c.blockHash = '0x' + 'cd'.repeat(32))));

  it('falls back when the chain has a market the package lacks', () =>
    fallsBack(c => (c.marketCount = 2)));

  it("falls back when a market's current config differs", () =>
    fallsBack(c => (c.configOf = C1)));

  it('falls back when the package is after the block asked', () =>
    fallsBack(c => (c.head = 90)));

  it('falls back when the package cannot be fetched', () =>
    fallsBack(c => (c.coldStart = () => Promise.reject(new Error('404')))));

  it('falls back on a malformed package', () =>
    fallsBack(c => (c.coldStart = async () => ({ ...pkg(), chainId: 56 }))));
});

describe('OloBook cold start: brokers and strategies', () => {
  const IMPLEMENTATION = '0x4444444444444444444444444444444444444444';
  const CLONE = '0x5555555555555555555555555555555555555555';
  const STRATEGY = '0x6666666666666666666666666666666666666666';
  const cloneCode = (implementation: string) =>
    '0x363d3d373d3d3d363d73' +
    implementation.slice(2) +
    '5af43d82803e903d91602b57fd5bf3' +
    MAKER.slice(2);
  const hosting = (): Chain => ({
    ...chainMatchingPackage(),
    implementation: IMPLEMENTATION,
    strategyOf: { [CLONE]: STRATEGY },
    code: { [CLONE]: cloneCode(IMPLEMENTATION) },
    coldStart: async () =>
      pkg({
        brokers: [{ broker: CLONE, paused: false }],
        strategies: [
          {
            strategy: STRATEGY,
            broker: CLONE,
            policy: { enabled: true, minEligibleFilled: '0' },
            seat: {
              expiry: '4000000000',
              generation: '1',
              actions: 15,
              active: true,
              allMarkets: true,
              markets: [],
            },
            pairs: [],
          },
        ],
      }),
  });

  it("keeps a package whose brokers and strategies are the factories'", async () => {
    const chain = hosting();
    const s = await generate(chain);
    expect(chain.logsAsked).toEqual([[101, 150]]);
    expect(s.clones[CLONE]).toBeDefined();
    expect(s.strategies[STRATEGY].broker).toBe(CLONE);
  });

  const refused = async (change: (c: Chain) => void) => {
    const chain = hosting();
    change(chain);
    const s = await generate(chain);
    // the full replay, and nothing of the package
    expect(chain.logsAsked.some(([from]) => from === 10)).toBe(true);
    expect(s.clones[CLONE]).toBeUndefined();
    expect(s.strategies[STRATEGY]).toBeUndefined();
  };

  it('drops a package naming a broker that is not a clone of the implementation', () =>
    refused(c => (c.code = { [CLONE]: cloneCode(MAKER) })));

  it('drops a package naming a broker with other code after the proxy', () =>
    refused(c => (c.code = { [CLONE]: cloneCode(IMPLEMENTATION) + '00' })));

  it("drops a package naming a strategy that is not its broker's", () =>
    refused(c => (c.strategyOf = { [CLONE]: MAKER })));

  it('drops a package naming a strategy the factory never made', () =>
    refused(c => (c.strategyOf = {})));
});

describe('OloBook event pool log fetches', () => {
  it('names at most ten addresses an eth_getLogs, and merges the groups in order', async () => {
    const addresses = Array.from(
      { length: 23 },
      (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'),
    );
    const asked: string[][] = [];
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const helper: any = {
      getLogger: () => quiet,
      provider: {
        send: async (_: string, args: any[]) => {
          const want: string[] = args[0].address;
          if (want.length > 10) throw new Error('too many addresses');
          asked.push(want);
          // one log per address, in the reverse of chain order
          return want.map(address => {
            const i = addresses.indexOf(address);
            return {
              address,
              topics: [],
              data: '0x',
              blockNumber: '0x' + (100 - i).toString(16),
              logIndex: '0x0',
              removed: false,
            };
          });
        },
      },
    };
    const pool = new OloBookEventPool(
      'OloBook',
      1,
      helper,
      quiet as any,
      {
        book: BOOK,
        router: MAKER,
        startBlock: 1,
        logsBlockRange: 10,
        brokerFactory: MAKER,
        flipStrategyFactory: MAKER,
      } as DexParams,
    );
    const logs = await (pool as any).getLogs(addresses, 1, 100);
    expect(asked.map(a => a.length)).toEqual([10, 10, 3]);
    expect(asked.flat()).toEqual(addresses);
    expect(logs).toHaveLength(23);
    expect(logs.map((l: any) => l.blockNumber)).toEqual(
      [...logs.map((l: any) => l.blockNumber)].sort((a, b) => a - b),
    );
  });
});

describe('OloBook event pool log fetch concurrency', () => {
  it('keeps at most four eth_getLogs in flight', async () => {
    const addresses = Array.from(
      { length: 75 },
      (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'),
    );
    let inFlight = 0;
    let most = 0;
    let calls = 0;
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const helper: any = {
      getLogger: () => quiet,
      provider: {
        send: async () => {
          calls++;
          most = Math.max(most, ++inFlight);
          await new Promise(r => setTimeout(r, 5));
          inFlight--;
          return [];
        },
      },
    };
    const pool = new OloBookEventPool(
      'OloBook',
      1,
      helper,
      quiet as any,
      {
        book: BOOK,
        router: MAKER,
        startBlock: 1,
        logsBlockRange: 10,
        brokerFactory: MAKER,
        flipStrategyFactory: MAKER,
      } as DexParams,
    );
    await (pool as any).getLogs(addresses, 1, 100);
    expect(calls).toBe(8);
    expect(most).toBe(4);
  });
});

describe('OloBook replay log ranges', () => {
  const replayed = (over: Partial<Chain>): Chain => ({
    ...chainMatchingPackage(),
    marketCount: 0,
    coldStart: () => Promise.reject(new Error('no package')),
    ...over,
  });
  const sizes = (chain: Chain) => chain.logsAsked.map(([a, b]) => b - a + 1);

  it('halves a refused range and grows it back after fetches that pass', async () => {
    // the first three requests are refused (a rate limit): 1,000 -> 125 blocks
    const chain = replayed({ head: 20_009, refuseLogs: call => call < 3 });
    await generate(chain);
    const asked = sizes(chain);
    expect(asked.slice(0, 4)).toEqual([125, 125, 125, 125]);
    // four fetches pass, the range doubles; and again, back to the configured one
    expect(asked.slice(4, 8)).toEqual([250, 250, 250, 250]);
    expect(asked.slice(8, 12)).toEqual([500, 500, 500, 500]);
    expect(asked[12]).toBe(1_000);
    expect(Math.max(...asked)).toBe(1_000);
    // every block once, in order
    expect(chain.logsAsked[0][0]).toBe(10);
    chain.logsAsked.forEach(([from], i) => {
      if (i) expect(from).toBe(chain.logsAsked[i - 1][1] + 1);
    });
    expect(chain.logsAsked[chain.logsAsked.length - 1][1]).toBe(20_009);
  });

  it('stays below a range the provider keeps refusing', async () => {
    const chain = replayed({
      head: 5_009,
      refuseLogs: (_, blocks) => blocks > 500,
    });
    await generate(chain);
    expect(Math.max(...sizes(chain))).toBe(500);
    expect(chain.logsAsked[chain.logsAsked.length - 1][1]).toBe(5_009);
  });

  it('tries a single block again before it fails the replay', async () => {
    // refused down to one block (nine halvings), then five times at it
    const passing = replayed({ head: 1_009, refuseLogs: call => call < 14 });
    await generate(passing);
    expect(passing.logsAsked[0]).toEqual([10, 10]);
    // a block refused every time fails it
    const failing = replayed({ head: 1_009, refuseLogs: () => true });
    await expect(generate(failing)).rejects.toThrow('refused');
  });
});

describe("OloBook replay on a node without the block's state", () => {
  it('keeps the replayed state when the chain check cannot be read', async () => {
    const chain: Chain = {
      ...chainMatchingPackage(),
      coldStart: () => Promise.reject(new Error('no package')),
      readsFail: true,
    };
    const s = await generate(chain);
    expect(chain.logsAsked[0][0]).toBe(10);
    expect(chain.logsAsked[chain.logsAsked.length - 1][1]).toBe(chain.head);
    expect(s.markets).toEqual({});
  });

  it('does not keep a package it could not check', async () => {
    const chain: Chain = { ...chainMatchingPackage(), readsFail: true };
    const s = await generate(chain);
    // the package is dropped for the full replay
    expect(chain.logsAsked.some(([from]) => from === 10)).toBe(true);
    expect(s.markets[1]).toBeUndefined();
  });
});
