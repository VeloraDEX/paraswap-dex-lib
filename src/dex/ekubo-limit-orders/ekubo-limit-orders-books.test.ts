import { IDexHelper } from '../../dex-helper/idex-helper';
import { BlockHeader, Log, Logger } from '../../types';
import { bookKey } from './book';
import { EkuboLimitOrdersBooks } from './ekubo-limit-orders-books';
import { bookId, levelHeadSlot } from './storage';
import { DexParams, LimitOrdersState } from './types';

const ETH = '0x0000000000000000000000000000000000000000';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const KEY = bookKey(ETH, USDC);
const LEVEL = -204355;
const SIZE = 1_500_000_000_000_000n;
const LEFT = 346_534_910_324_616n;

// the three logs of the first Ethereum order: placed, taken, withdrawn
const PLACE_BLOCK = 26673776;
const TAKE_BLOCK = 26674533;
const WITHDRAW_BLOCK = 26674817;
const PLACE_LOG =
  '0xdd44796a7334fac01130da54eb436f840f40ec250000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4895bb8e549951c98b4273598104a53cee64a0fa2c20e5d9bf1491601d435253d1000000000000000000000000000000fce1bd0000000000000005543df729c000010000000000000000000000000000000000000000000000000000000000000000000000000000000005543df729c00000000000000000000000000000000000';
const TAKE_LOG =
  '0x0000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000017783200000000000000000003fce1bdfce1bdfffffffffffffffffffbe6edfb11af8800000000000000000000000000177832';
const WITHDRAW_LOG =
  '0xdd44796a7334fac01130da54eb436f840f40ec250000000000000000000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4895bb8e549951c98b4273598104a53cee64a0fa2c20e5d9bf1491601d435253d1000000000000000000000000000000000000000000000000000000000000000000fce1bd00000000000000013b2bf23b6f880000000000000004191204ee5078fffffffffffffffffffec4d40dc49078ffffffffffffffffffffffffffe887cf';

const CONFIG: DexParams = {
  deploymentBlock: 26666613,
  logsBlockRange: 10_000,
  reorgBlocks: 64,
};

const CHAIN_LOGS = [
  { blockNumber: PLACE_BLOCK, data: PLACE_LOG },
  { blockNumber: TAKE_BLOCK, data: TAKE_LOG },
  { blockNumber: WITHDRAW_BLOCK, data: WITHDRAW_LOG },
];

// what the level holds at a block, as the contract stores it
function depthAt(blockNumber: number): bigint {
  if (blockNumber < PLACE_BLOCK || blockNumber >= WITHDRAW_BLOCK) return 0n;
  return blockNumber < TAKE_BLOCK ? SIZE : LEFT;
}

function setup(config: DexParams = CONFIG, maxLogsRange = Infinity) {
  const headSlot = levelHeadSlot(bookId(ETH, USDC), false, LEVEL);
  const word = (value: bigint) => value.toString(16).padStart(64, '0');

  const getLogs = jest.fn(
    async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => {
      if (toBlock - fromBlock + 1 > maxLogsRange) {
        throw new Error('block range is too wide');
      }
      return CHAIN_LOGS.filter(
        log => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
      );
    },
  );

  const aggregate = jest.fn(async (calls: any[], blockNumber: number) =>
    calls.map(({ callData, decodeFunction }) => {
      const slots = callData.slice(10).match(/.{64}/g) as string[];
      return decodeFunction(
        `0x${slots
          .map(slot =>
            // the head holds the size as both its total and what is left
            BigInt(`0x${slot}`) === headSlot
              ? word((depthAt(blockNumber) << 112n) | depthAt(blockNumber))
              : word(0n),
          )
          .join('')}`,
      );
    }),
  );

  const storage: Record<string, string> = {};
  const cache = {
    get: jest.fn(async (_dexKey: string, _network: number, key: string) =>
      key in storage ? storage[key] : null,
    ),
    setex: jest.fn(
      async (
        _dexKey: string,
        _network: number,
        key: string,
        _ttl: number,
        value: string,
      ) => {
        storage[key] = value;
      },
    ),
  };

  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  const dexHelper = {
    provider: { getLogs },
    multiWrapper: { aggregate },
    cache,
    config: { isSlave: false, data: { network: 1 } },
    blockManager: { subscribeToLogs: jest.fn() },
  } as unknown as IDexHelper;

  const books = new EkuboLimitOrdersBooks(
    'EkuboLimitOrders',
    1,
    dexHelper,
    logger,
    config,
  );

  return { books, getLogs, aggregate, cache, storage, logger };
}

const state = (asks: Record<number, bigint>): LimitOrdersState => ({
  books: { [KEY]: { token0: ETH, token1: USDC, asks, bids: {} } },
});

const log = (blockNumber: number, data: string) => ({ blockNumber, data });

const update = (
  books: EkuboLimitOrdersBooks,
  logs: { blockNumber: number; data: string }[],
) =>
  books.update(
    logs.map((l, logIndex) => ({ ...l, logIndex } as unknown as Log)),
    Object.fromEntries(
      logs.map(l => [l.blockNumber, { number: l.blockNumber } as BlockHeader]),
    ),
  );

describe('EkuboLimitOrdersBooks', () => {
  describe('generateState', () => {
    it('finds the books in the logs and reads their depth', async () => {
      const { books, getLogs, aggregate } = setup();

      expect(await books.generateState(TAKE_BLOCK - 1)).toEqual(
        state({ [LEVEL]: SIZE }),
      );
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );

      expect(getLogs.mock.calls[0][0]).toEqual({
        address: '0x4595274bb18aaa81fefcf9e4dbcb018dd0d4b05a',
        fromBlock: CONFIG.deploymentBlock,
        toBlock: TAKE_BLOCK - 1,
      });
      expect(aggregate).toHaveBeenCalledWith(
        expect.any(Array),
        TAKE_BLOCK - 1,
        16,
      );
    });

    it('bounds both the number of slots per call and calls per multicall', async () => {
      const { books, aggregate, storage } = setup();
      storage['scan-v1'] = JSON.stringify({
        block: PLACE_BLOCK,
        levels: {
          [KEY]: [Array.from({ length: 1601 }, (_, i) => LEVEL + i), []],
        },
      });
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      const [calls] = aggregate.mock.calls[0];
      expect(calls).toHaveLength(17);
      expect(aggregate).toHaveBeenCalledWith(calls, TAKE_BLOCK, 16);
      expect(calls.every(call => call.callData.length <= 10 + 128 * 100)).toBe(
        true,
      );
    });

    it('rejects truncated storage responses without saving a checkpoint', async () => {
      const { books, aggregate, cache } = setup();
      aggregate.mockResolvedValueOnce([[]]);
      await expect(books.generateState(TAKE_BLOCK)).rejects.toThrow(
        'Incomplete level depths',
      );
      expect(cache.setex).not.toHaveBeenCalled();
    });

    it('keeps a book that has no order left', async () => {
      const { books } = setup();

      expect(await books.generateState(WITHDRAW_BLOCK)).toEqual(state({}));
    });

    it('knows no book before the first order', async () => {
      const { books, aggregate } = setup();

      expect(await books.generateState(PLACE_BLOCK - 1)).toEqual({
        books: {},
      });
      expect(aggregate).not.toHaveBeenCalled();
    });

    it('reads the logs in ranges of the configured width', async () => {
      const { books, getLogs } = setup({ ...CONFIG, logsBlockRange: 3_000 });

      await books.generateState(TAKE_BLOCK);

      const ranges = getLogs.mock.calls.map(([filter]) => [
        filter.fromBlock,
        filter.toBlock,
      ]);
      expect(ranges).toEqual([
        [26666613, 26669612],
        [26669613, 26672612],
        [26672613, TAKE_BLOCK],
      ]);
    });

    it('narrows the range a provider refuses for subsequent requests', async () => {
      const { books, getLogs } = setup(CONFIG, 3_000);

      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );

      // 10000 and 5000 blocks are refused, 2500 are served
      const widths = getLogs.mock.calls.map(
        ([filter]) => filter.toBlock - filter.fromBlock + 1,
      );
      expect(widths.slice(0, 3)).toEqual([7921, 5000, 2500]);
      expect(Math.max(...widths.slice(2))).toEqual(2500);
    });

    it('retries a transient error over the same range', async () => {
      const { books, getLogs } = setup();
      getLogs.mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'));
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      expect(getLogs).toHaveBeenCalledTimes(2);
      expect(getLogs.mock.calls[0]).toEqual(getLogs.mock.calls[1]);
    });

    it('tries wider ranges again after a dense stretch and on the next scan', async () => {
      const { books, getLogs } = setup();
      getLogs.mockRejectedValueOnce({
        error: { message: 'query returned more than 10000 results' },
      });
      await books.generateState(CONFIG.deploymentBlock + 100_000);
      const widths = getLogs.mock.calls.map(
        ([filter]) => filter.toBlock - filter.fromBlock + 1,
      );
      expect(widths.slice(0, 2)).toEqual([10000, 5000]);
      expect(widths.slice(2)).toContain(10000);

      getLogs.mockClear();
      getLogs.mockRejectedValueOnce(new Error('block range too wide'));
      await books.generateState(TAKE_BLOCK);
      getLogs.mockClear();
      await books.generateState(TAKE_BLOCK);
      expect(getLogs).toHaveBeenCalledTimes(1);
    });

    it('fails when the narrowest range is refused too', async () => {
      const { books, getLogs } = setup(CONFIG, 50);

      await expect(books.generateState(TAKE_BLOCK)).rejects.toThrow(
        'block range is too wide',
      );
      // 10000 halves down to the floor of 100 and stops there
      expect(getLogs.mock.calls.length).toEqual(8);
    });

    it('supports a provider capped at 100 blocks and does not skip any blocks', async () => {
      const { books, getLogs } = setup();
      getLogs.mockImplementation(async ({ fromBlock, toBlock }) => {
        if (toBlock - fromBlock + 1 > 100) {
          throw new Error(
            'ranges over 100 blocks are not supported on free plan',
          );
        }
        return CHAIN_LOGS.filter(
          l => l.blockNumber >= fromBlock && l.blockNumber <= toBlock,
        );
      });
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      const served = getLogs.mock.calls
        .map(([f]) => f)
        .filter(f => f.toBlock - f.fromBlock < 100);
      expect(served[0].fromBlock).toBe(CONFIG.deploymentBlock);
      expect(served[served.length - 1].toBlock).toBe(TAKE_BLOCK);
      served
        .slice(1)
        .forEach((f, i) => expect(f.fromBlock).toBe(served[i].toBlock + 1));
    });
  });

  describe('scan position', () => {
    it('discards a malformed checkpoint and rediscovers the live levels', async () => {
      const { books, getLogs, storage } = setup();
      storage['scan-v1'] = JSON.stringify({
        block: PLACE_BLOCK + 1,
        levels: { [KEY]: [[-999999], []] },
      });
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      expect(getLogs.mock.calls[0][0].fromBlock).toEqual(
        CONFIG.deploymentBlock,
      );
    });

    it('resumes behind the head instead of at the deployment', async () => {
      const { books, getLogs, storage } = setup();

      await books.generateState(TAKE_BLOCK + 100);
      expect(JSON.parse(storage['scan-v1'])).toEqual({
        block: TAKE_BLOCK + 100 - CONFIG.reorgBlocks,
        levels: { [KEY]: [[LEVEL], []] },
      });

      getLogs.mockClear();
      expect(await books.generateState(TAKE_BLOCK + 200)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      expect(getLogs.mock.calls.map(([filter]) => filter.fromBlock)).toEqual([
        TAKE_BLOCK + 100 - CONFIG.reorgBlocks + 1,
      ]);
    });

    it('keeps a level that a log newer than the position emptied', async () => {
      const { books, storage } = setup();

      await books.generateState(WITHDRAW_BLOCK + 10);
      // a reorg of the withdrawal would make the level live again
      expect(JSON.parse(storage['scan-v1']).levels).toEqual({
        [KEY]: [[LEVEL], []],
      });

      await books.generateState(WITHDRAW_BLOCK + 1_000);
      expect(JSON.parse(storage['scan-v1'])).toEqual({
        block: WITHDRAW_BLOCK + 1_000 - CONFIG.reorgBlocks,
        levels: { [KEY]: [[], []] },
      });

      // the book is still known without reading its old logs again
      expect(await books.generateState(WITHDRAW_BLOCK + 2_000)).toEqual(
        state({}),
      );
    });

    it('keeps a level that a take newer than the position emptied', async () => {
      const { books, aggregate, storage } = setup();
      // the take leaves nothing at the level
      aggregate.mockImplementation(async (calls: any[]) =>
        calls.map(({ callData, decodeFunction }) =>
          decodeFunction(`0x${'0'.repeat(callData.length - 10)}`),
        ),
      );

      expect(await books.generateState(TAKE_BLOCK + 10)).toEqual(state({}));
      // a take does not name the levels it filled, its window does
      expect(JSON.parse(storage['scan-v1']).levels).toEqual({
        [KEY]: [[LEVEL], []],
      });
    });

    it('is not used for a block it is ahead of', async () => {
      const { books, getLogs, storage } = setup();

      await books.generateState(WITHDRAW_BLOCK + 1_000);
      const saved = storage['scan-v1'];

      getLogs.mockClear();
      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      expect(getLogs.mock.calls[0][0].fromBlock).toEqual(
        CONFIG.deploymentBlock,
      );
      // and an older block does not move it back
      expect(storage['scan-v1']).toEqual(saved);
    });

    it('survives a cache that fails', async () => {
      const { books, cache, logger } = setup();
      cache.get.mockRejectedValue(new Error('cache is down'));
      cache.setex.mockRejectedValue(new Error('cache is down'));

      expect(await books.generateState(TAKE_BLOCK)).toEqual(
        state({ [LEVEL]: LEFT }),
      );
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });
  });

  describe('logs', () => {
    it('follows an order from placement to withdrawal', async () => {
      const { books, getLogs } = setup();
      books.setState({ books: {} }, PLACE_BLOCK - 1);
      getLogs.mockClear();

      await update(books, [log(PLACE_BLOCK, PLACE_LOG)]);
      expect(books.getStaleState()).toEqual(state({ [LEVEL]: SIZE }));

      await update(books, [log(TAKE_BLOCK, TAKE_LOG)]);
      expect(books.getStaleState()).toEqual(state({ [LEVEL]: LEFT }));

      await update(books, [log(WITHDRAW_BLOCK, WITHDRAW_LOG)]);
      expect(books.getStaleState()).toEqual(state({}));

      // none of it needed the chain
      expect(getLogs).not.toHaveBeenCalled();
    });

    it('applies the logs of one block in order', async () => {
      const { books } = setup();
      books.setState({ books: {} }, PLACE_BLOCK - 1);

      await update(books, [
        log(PLACE_BLOCK, PLACE_LOG),
        log(PLACE_BLOCK, TAKE_LOG),
      ]);
      expect(books.getStaleState()).toEqual(state({ [LEVEL]: LEFT }));
    });

    it('reads the block from the chain when a log does not fit', async () => {
      const { books, getLogs, logger } = setup();
      // the placement was missed, so the take has nothing to fill
      books.setState({ books: {} }, TAKE_BLOCK - 1);

      await update(books, [log(TAKE_BLOCK, TAKE_LOG)]);

      expect(books.getStaleState()).toEqual(state({ [LEVEL]: LEFT }));
      expect(getLogs).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('ignores a log it cannot decode', async () => {
      const { books, logger } = setup();
      books.setState(state({ [LEVEL]: SIZE }), TAKE_BLOCK - 1);

      await update(books, [log(TAKE_BLOCK, '0x1234')]);

      expect(books.getStaleState()).toEqual(state({ [LEVEL]: SIZE }));
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });
});
