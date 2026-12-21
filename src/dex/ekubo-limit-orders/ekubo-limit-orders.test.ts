import dotenv from 'dotenv';
dotenv.config();
// No request leaves these tests: the books are set, not read. The network
// configuration only has to exist.
process.env.HTTP_PROVIDER_1 ||= 'http://127.0.0.1:1';

import { Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper';
import { PoolReservesNotReadyError } from '../../lib/pools-storage/reserves';
import { Token } from '../../types';
import { bookKey } from './book';
import { DEX_KEY, LIMIT_ORDERS_ADDRESS, YUL_ROUTER_ADDRESS } from './config';
import { EkuboLimitOrders } from './ekubo-limit-orders';
import { EkuboLimitOrdersBooks } from './ekubo-limit-orders-books';
import { LimitOrdersState } from './types';

// its timer would keep the test process alive
jest.mock('../../lib/promise-scheduler');

const ZERO = '0x0000000000000000000000000000000000000000';
const ETH: Token = {
  address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  decimals: 18,
};
const USDC: Token = {
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  decimals: 6,
};
const USDT: Token = {
  address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  decimals: 6,
};
const DAI: Token = {
  address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
  decimals: 18,
};
const usdc = USDC.address.toLowerCase();
const usdt = USDT.address.toLowerCase();

const BLOCK = 26674532;
// the first Ethereum order: 0.0015 ETH for sale at level -204355
const LEVEL = -204355;
const SIZE = 1_500_000_000_000_000n;
const POOL = `ekubolimitorders_${ZERO}_${usdc}`;

const ethUsdc = (
  asks: Record<number, bigint>,
  bids: Record<number, bigint> = {},
): LimitOrdersState => ({
  books: {
    [bookKey(ZERO, usdc)]: { token0: ZERO, token1: usdc, asks, bids },
  },
});

function setup(state: LimitOrdersState | null = ethUsdc({ [LEVEL]: SIZE })) {
  const dexHelper = new DummyDexHelper(Network.MAINNET, 'http://127.0.0.1:1');
  const dex = new EkuboLimitOrders(Network.MAINNET, DEX_KEY, dexHelper);
  const books = (dex as unknown as { books: EkuboLimitOrdersBooks }).books;
  const generateState = jest.spyOn(books, 'generateState');
  generateState.mockRejectedValue(new Error('no request expected'));
  if (state) books.setState(state, BLOCK);

  return { dex, dexHelper, books, generateState };
}

describe('EkuboLimitOrders', () => {
  describe('getPoolIdentifiers', () => {
    it('does not discover books for unsupported exact-output swaps', async () => {
      const { dex, generateState } = setup(null);
      expect(
        await dex.getPoolIdentifiers(USDC, ETH, SwapSide.BUY, BLOCK),
      ).toEqual([]);
      expect(generateState).not.toHaveBeenCalled();
    });

    it('names the book of a pair, whichever token is sold', async () => {
      const { dex } = setup(ethUsdc({ [LEVEL]: SIZE }, { [LEVEL - 1]: 100n }));

      expect(
        await dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK),
      ).toEqual([POOL]);
      expect(
        await dex.getPoolIdentifiers(ETH, USDC, SwapSide.SELL, BLOCK),
      ).toEqual([POOL]);
    });

    it('omits an empty side from discovery', async () => {
      const { dex } = setup();
      expect(
        await dex.getPoolIdentifiers(ETH, USDC, SwapSide.SELL, BLOCK),
      ).toEqual([]);
      const empty = setup(ethUsdc({})).dex;
      expect(
        await empty.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK),
      ).toEqual([]);
    });

    it('names nothing for a pair without a book', async () => {
      const { dex } = setup();

      expect(
        await dex.getPoolIdentifiers(USDC, USDT, SwapSide.SELL, BLOCK),
      ).toEqual([]);
      expect(
        await dex.getPoolIdentifiers(USDC, USDC, SwapSide.SELL, BLOCK),
      ).toEqual([]);
    });
  });

  describe('getPricesVolume', () => {
    it('quotes what the contract pays for USDC out of the ask', async () => {
      const { dex, generateState } = setup();

      const prices = await dex.getPricesVolume(
        USDC,
        ETH,
        // the last is a unit more than the whole ask costs
        [0n, 1_000_000n, 1_538_098n, 2_000_188n, 2_000_189n],
        SwapSide.SELL,
        BLOCK,
      );

      expect(prices).toEqual([
        {
          prices: [
            0n,
            749_929_516_633_780n,
            // what block 26674533 got for it
            1_153_465_089_675_384n,
            SIZE,
            0n,
          ],
          unit: 749_929_516_633_780n,
          data: {
            token0: ZERO,
            token1: usdc,
            isToken1: true,
            // the bitmap word of the ask
            startLevel: -204544,
            limitLevel: -204289,
          },
          poolIdentifiers: [POOL],
          exchange: DEX_KEY,
          // the take that empties the level costs more
          gasCost: [0, 75_000, 75_000, 84_000, 0],
          poolAddresses: [LIMIT_ORDERS_ADDRESS],
        },
      ]);
      expect(generateState).not.toHaveBeenCalled();
    });

    it('quotes the bids for the token the asks sell', async () => {
      const { dex } = setup(
        ethUsdc({ [LEVEL]: SIZE }, { [-204400]: 5_000_000n }),
      );

      const prices = await dex.getPricesVolume(
        ETH,
        USDC,
        [10n ** 15n, 10n ** 16n],
        SwapSide.SELL,
        BLOCK,
      );

      expect(prices).toHaveLength(1);
      // the bid holds less than 0.01 ETH buys
      expect(prices![0].prices).toEqual([1_327_471n, 0n]);
      expect(prices![0].data).toEqual({
        token0: ZERO,
        token1: usdc,
        isToken1: false,
        startLevel: -204289,
        limitLevel: -204544,
      });
    });

    it('quotes nothing when the side to take is empty', async () => {
      const { dex } = setup();

      expect(
        await dex.getPricesVolume(
          ETH,
          USDC,
          [10n ** 15n],
          SwapSide.SELL,
          BLOCK,
        ),
      ).toBeNull();
    });

    it('quotes nothing when no amount can be filled', async () => {
      const { dex } = setup();

      expect(
        await dex.getPricesVolume(
          USDC,
          ETH,
          [0n, 2_000_189n, 2n ** 127n],
          SwapSide.SELL,
          BLOCK,
        ),
      ).toBeNull();
    });

    it('quotes no exact output, which no executor can take', async () => {
      const { dex } = setup(
        ethUsdc({ [LEVEL]: SIZE }, { [-204400]: 5_000_000n }),
      );

      expect(
        await dex.getPricesVolume(USDC, ETH, [10n ** 14n], SwapSide.BUY, BLOCK),
      ).toBeNull();
      expect(
        await dex.getPricesVolume(ETH, USDC, [1_000_000n], SwapSide.BUY, BLOCK),
      ).toBeNull();
    });

    it('quotes nothing for a pair without a book', async () => {
      const { dex } = setup();

      expect(
        await dex.getPricesVolume(USDT, USDC, [1_000n], SwapSide.SELL, BLOCK),
      ).toBeNull();
      expect(
        await dex.getPricesVolume(USDC, USDC, [1_000n], SwapSide.SELL, BLOCK),
      ).toBeNull();
    });

    it('respects the pools it is limited to', async () => {
      const { dex } = setup();
      const quote = (limitPools: string[]) =>
        dex.getPricesVolume(
          USDC,
          ETH,
          [1_000_000n],
          SwapSide.SELL,
          BLOCK,
          limitPools,
        );

      expect(await quote(['ekubov3_other'])).toBeNull();
      expect(await quote([POOL])).not.toBeNull();
    });
  });

  describe('state older than the block asked for', () => {
    it('coalesces newer blocks into one follow-up read without returning stale quotes', async () => {
      const { dex, generateState } = setup(null);
      let release!: (state: LimitOrdersState) => void;
      generateState
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              release = resolve;
            }),
        )
        .mockResolvedValue(ethUsdc({}));
      const requests = [1, 2, 4, 3].map(offset =>
        dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK + offset),
      );
      expect(generateState).toHaveBeenCalledTimes(1);
      release(ethUsdc({ [LEVEL]: SIZE }));
      expect(await Promise.all(requests)).toEqual([[POOL], [], [], []]);
      expect(generateState.mock.calls).toEqual([[BLOCK + 1], [BLOCK + 4]]);
    });

    it('reads the books once for all amounts and all waiting requests', async () => {
      const { dex, generateState } = setup();
      generateState.mockReset();
      generateState.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return ethUsdc({ [LEVEL]: SIZE / 2n });
      });

      const amounts = [1n, 1_000n, 500_000n, 1_000_000n, 1_000_095n];
      const quotes = await Promise.all([
        dex.getPricesVolume(USDC, ETH, amounts, SwapSide.SELL, BLOCK + 1),
        dex.getPricesVolume(USDC, ETH, amounts, SwapSide.SELL, BLOCK + 1),
        dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK + 1),
      ]);

      expect(generateState).toHaveBeenCalledTimes(1);
      expect(generateState).toHaveBeenCalledWith(BLOCK + 1);
      // half of the ask is left, which costs a unit less than the last amount
      expect(quotes[0]![0].prices).toEqual([
        749_929_516n,
        749_929_516_633n,
        374_964_758_316_890n,
        749_929_516_633_780n,
        0n,
      ]);
      expect(quotes[1]).toEqual(quotes[0]);
      expect(quotes[2]).toEqual([POOL]);

      await dex.getPricesVolume(USDC, ETH, amounts, SwapSide.SELL, BLOCK + 1);
      await dex.getPricesVolume(USDC, ETH, amounts, SwapSide.SELL, BLOCK);
      expect(generateState).toHaveBeenCalledTimes(1);
    });

    it('quotes nothing when the books cannot be read, and reads again later', async () => {
      const { dex, generateState } = setup();

      expect(
        await dex.getPricesVolume(
          USDC,
          ETH,
          [1_000_000n],
          SwapSide.SELL,
          BLOCK + 1,
        ),
      ).toBeNull();
      expect(
        await dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK + 1),
      ).toEqual([]);

      generateState.mockResolvedValue(ethUsdc({ [LEVEL]: SIZE }));
      expect(
        await dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, BLOCK + 1),
      ).toEqual([POOL]);
    });
  });

  describe('getDexParam', () => {
    const data = {
      token0: ZERO,
      token1: usdc,
      isToken1: true,
      startLevel: -204544,
      limitLevel: -204289,
    };
    const RECIPIENT = '0x6A000F20005980200259B80c5102003040001068';

    it('calls the router with a take of exactly the amount, or a revert', () => {
      const { dex } = setup();

      const param = dex.getDexParam(
        USDC.address,
        ETH.address,
        '1000999',
        '1',
        RECIPIENT,
        data,
        SwapSide.SELL,
      );

      expect(param).toEqual({
        needWrapNative: false,
        // the route an executor sent to the router on a fork
        exchangeData:
          '0x0100a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' +
          '0000000000000000000000000000000000000000' +
          '00000000000000000000000000000000' +
          '6a000f20005980200259b80c5102003040001068' +
          '000000000000000000000000000f4627' +
          '00034595274bb18aaa81fefcf9e4dbcb018dd0d4b05a' +
          '0000000000000000000000000000000000000000' +
          'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' +
          'fce100fce1ff00',
        targetExchange: YUL_ROUTER_ADDRESS,
        dexFuncHasRecipient: true,
        returnAmountPos: undefined,
        sendEthButSupportsInsertFromAmount: true,
        amountsPacked128: true,
        insertFromAmountPos: 62,
        strictExchangeData: true,
      });
      // the word an executor overwrites ends with the amount
      expect(param.exchangeData.slice(2 + 2 * 78, 2 + 2 * 94)).toEqual(
        '000000000000000000000000000f4627',
      );
    });

    it('rejects book data for the wrong swap direction or pair', () => {
      const { dex } = setup();
      for (const [src, dest] of [
        [ETH, USDC],
        [USDT, ETH],
      ]) {
        expect(() =>
          dex.getDexParam(
            src.address,
            dest.address,
            '1000999',
            '1',
            RECIPIENT,
            data,
            SwapSide.SELL,
          ),
        ).toThrow('book tokens');
      }
    });

    it('builds no exact output', () => {
      const { dex } = setup();

      expect(() =>
        dex.getDexParam(
          USDC.address,
          ETH.address,
          '1',
          '1000',
          RECIPIENT,
          data,
          SwapSide.BUY,
        ),
      ).toThrow('exact output is not supported');
    });
  });

  describe('getPoolReserves', () => {
    it('gives each direction the depth it pays out', () => {
      const { dex } = setup({
        books: {
          ...ethUsdc(
            { [LEVEL]: SIZE, [LEVEL + 1]: 5n },
            { [-204400]: 5_000_000n },
          ).books,
          [bookKey(usdc, usdt)]: {
            token0: usdc,
            token1: usdt,
            asks: { 0: 7n },
            bids: {},
          },
        },
      });

      const eth = ETH.address.toLowerCase();
      expect(dex.getPoolReserves()).toEqual([
        {
          dex: DEX_KEY,
          id: bookKey(ZERO, usdc),
          address: LIMIT_ORDERS_ADDRESS.toLowerCase(),
          reserves: {
            [`${usdc}_${eth}`]: (SIZE + 5n).toString(),
            [`${eth}_${usdc}`]: '5000000',
          },
        },
        {
          dex: DEX_KEY,
          id: bookKey(usdc, usdt),
          address: LIMIT_ORDERS_ADDRESS.toLowerCase(),
          reserves: { [`${usdt}_${usdc}`]: '7', [`${usdc}_${usdt}`]: '0' },
        },
      ]);
    });

    it('is not ready without books', () => {
      const { dex } = setup(null);

      expect(() => dex.getPoolReserves()).toThrow(PoolReservesNotReadyError);
    });
  });

  describe('getTopPoolsForToken', () => {
    const dai = DAI.address.toLowerCase();
    // the test helper values a token at one dollar for 10^18 of its units
    const state: LimitOrdersState = {
      books: {
        [bookKey(ZERO, dai)]: {
          token0: ZERO,
          token1: dai,
          asks: { 100: 2n * 10n ** 18n, 200: 10n ** 18n },
          bids: { 0: 4n * 10n ** 18n },
        },
        [bookKey(ZERO, usdc)]: {
          token0: ZERO,
          token1: usdc,
          asks: {},
          bids: { 0: 9n * 10n ** 18n },
        },
        [bookKey(dai, usdc)]: {
          token0: dai,
          token1: usdc,
          asks: { 0: 10n ** 18n },
          bids: {},
        },
      },
    };

    async function updated() {
      const { dex, dexHelper, generateState } = setup(null);
      generateState.mockResolvedValue(state);
      jest.spyOn(dexHelper.provider, 'getBlockNumber').mockResolvedValue(BLOCK);
      const tryAggregate = jest
        .spyOn(dexHelper.multiWrapper, 'tryAggregate')
        .mockImplementation(async (_mandatory, calls) =>
          calls.map(call => ({
            success: true,
            returnData: (call.target === dai ? 18 : 6) as any,
          })),
        );

      await dex.updatePoolState();
      return { dex, generateState, tryAggregate };
    }

    it('lists the books of a token by what they hold of it', async () => {
      const { dex, generateState, tryAggregate } = await updated();

      expect(generateState).toHaveBeenCalledTimes(1);
      // one request for the decimals of DAI and USDC
      expect(tryAggregate).toHaveBeenCalledTimes(1);
      expect(tryAggregate.mock.calls[0][1].map(call => call.target)).toEqual([
        dai,
        usdc,
      ]);

      expect(await dex.getTopPoolsForToken(ETH.address, 10)).toEqual([
        {
          exchange: DEX_KEY,
          address: LIMIT_ORDERS_ADDRESS,
          connectorTokens: [{ address: usdc, decimals: 6, liquidityUSD: 0 }],
          liquidityUSD: 9,
        },
        {
          exchange: DEX_KEY,
          address: LIMIT_ORDERS_ADDRESS,
          connectorTokens: [{ address: dai, decimals: 18, liquidityUSD: 3 }],
          liquidityUSD: 4,
        },
      ]);
    });

    it('limits the list and reads nothing more', async () => {
      const { dex, generateState, tryAggregate } = await updated();

      const pools = await dex.getTopPoolsForToken(ETH.address, 1);
      expect(pools).toHaveLength(1);
      expect(pools[0].liquidityUSD).toEqual(9);

      expect(await dex.getTopPoolsForToken(USDT.address, 10)).toEqual([]);
      expect(generateState).toHaveBeenCalledTimes(1);
      expect(tryAggregate).toHaveBeenCalledTimes(1);
    });

    it('lists nothing before the books were read', async () => {
      const { dex } = setup(null);

      expect(await dex.getTopPoolsForToken(ETH.address, 10)).toEqual([]);
    });
  });
});
