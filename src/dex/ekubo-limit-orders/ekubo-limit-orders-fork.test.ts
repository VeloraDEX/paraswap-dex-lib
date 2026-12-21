/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { ParaSwapVersion } from '@paraswap/core';
import { ethers } from 'ethers';
import { AUGUSTUS_V6_INTERFACE } from '../../../tests/utils-e2e';
import { ContractMethod, SwapSide } from '../../constants';
import { LocalParaswapSDK } from '../../implementations/local-paraswap-sdk';
import { OptimalRate } from '../../types';
import { DEX_KEY } from './config';

// Executes swaps through Augustus V6 and the executors on a local fork, with
// the first order of the Ethereum book of ETH and USDC still resting and more
// orders placed by an impersonated maker. Skipped unless a fork is given:
//
//   anvil --fork-url <archive rpc> --fork-block-number 26674532 --chain-id 1
//   EKUBO_LIMIT_ORDERS_FORK_RPC=http://127.0.0.1:8545 \
//     pnpm test src/dex/ekubo-limit-orders/ekubo-limit-orders-fork.test.ts
const RPC = process.env.EKUBO_LIMIT_ORDERS_FORK_RPC;

const AUGUSTUS = '0x6a000f20005980200259b80c5102003040001068';
const LIMIT_ORDERS_MANAGER = '0xdd44796A7334fac01130DA54eb436F840f40Ec25';
const EXECUTOR_01 = '0x3d546f0181b78b97c1a3c33cab23aa443e26eab4';
const USER = '0x00000000000000000000000000000000000b0b01';
const MAKER = '0x00000000000000000000000000000000000a11ce';

type TestToken = {
  address: string;
  decimals: number;
  symbol: string;
  // storage slot of the balances mapping
  balanceSlot?: number;
};

const ETH: TestToken = {
  address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  decimals: 18,
  symbol: 'ETH',
};
const USDC: TestToken = {
  address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  decimals: 6,
  symbol: 'USDC',
  balanceSlot: 9,
};
const USDT: TestToken = {
  address: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  decimals: 6,
  symbol: 'USDT',
  balanceSlot: 2,
};

// the resting ask: 0.0015 ETH at level -204355, about 1333.46 USDC per ETH
const ASK_SIZE = 1_500_000_000_000_000n;
const ASK_COST = 2_000_188n;
// what block 26674533 took from it, and got
const TAKEN_USDC = 1_538_098n;
const TAKEN_ETH = 1_153_465_089_675_384n;
// a level below the ask, for bids
const BID_LEVEL = -204400;

const erc20 = new ethers.utils.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256)',
  'function allowance(address,address) view returns (uint256)',
]);
const manager = new ethers.utils.Interface([
  'function mintAndSet(address token0,address token1,bytes32 params) payable',
]);

const hex = (value: bigint) => `0x${value.toString(16)}`;
const isEth = (token: TestToken) => token.address === ETH.address;

type Leg = {
  exchange?: string;
  src: TestToken;
  dest: TestToken;
  srcAmount: bigint;
  destAmount: bigint;
  percent: number;
  data: unknown;
  poolIdentifiers?: string[];
};

type Outcome = {
  success: boolean;
  revertData: string;
  spent: bigint;
  received: bigint;
  gasUsed: bigint;
};

(RPC ? describe : describe.skip)('EkuboLimitOrders fork', () => {
  jest.setTimeout(300_000);

  const provider = new ethers.providers.StaticJsonRpcProvider(RPC, 1);
  const rpc = (method: string, params: unknown[] = []) =>
    provider.send(method, params);

  let snapshot: string;
  beforeEach(async () => {
    snapshot = await rpc('evm_snapshot');
  });
  afterEach(async () => {
    await rpc('evm_revert', [snapshot]);
  });

  async function balance(token: TestToken, owner: string): Promise<bigint> {
    if (isEth(token)) return (await provider.getBalance(owner)).toBigInt();
    return BigInt(
      await provider.call({
        to: token.address,
        data: erc20.encodeFunctionData('balanceOf', [owner]),
      }),
    );
  }

  async function deal(token: TestToken, owner: string, amount: bigint) {
    if (isEth(token)) {
      await rpc('anvil_setBalance', [owner, hex(amount)]);
      return;
    }
    await rpc('anvil_setStorageAt', [
      token.address,
      ethers.utils.keccak256(
        ethers.utils.defaultAbiCoder.encode(
          ['address', 'uint256'],
          [owner, token.balanceSlot],
        ),
      ),
      ethers.utils.hexZeroPad(hex(amount), 32),
    ]);
    expect(await balance(token, owner)).toEqual(amount);
  }

  // The node mines on its own right after it returns the hash, and ethers
  // only looks for a receipt again when it sees a new block.
  async function send(
    from: string,
    to: string,
    data: string,
    value = 0n,
    gasPrice?: string,
  ) {
    await rpc('anvil_impersonateAccount', [from]);
    const hash = await rpc('eth_sendTransaction', [
      { from, to, data, value: hex(value), gas: hex(3_000_000n), gasPrice },
    ]);
    for (let i = 0; i < 600; i++) {
      const receipt = await provider.getTransactionReceipt(hash);
      if (receipt) return receipt;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`no receipt for ${hash}`);
  }

  // USDT rejects a new allowance over a nonzero one
  async function approve(token: TestToken, owner: string, spender: string) {
    if (isEth(token)) return;
    const allowance = BigInt(
      await provider.call({
        to: token.address,
        data: erc20.encodeFunctionData('allowance', [owner, spender]),
      }),
    );
    if (allowance !== 0n) return;
    const receipt = await send(
      owner,
      token.address,
      erc20.encodeFunctionData('approve', [
        spender,
        ethers.constants.MaxUint256,
      ]),
    );
    expect(receipt.status).toEqual(1);
  }

  // SetParameters: isToken1 at bit 136, the level above bit 112, then the size
  async function placeOrder(
    token0: TestToken,
    token1: TestToken,
    isToken1: boolean,
    level: number,
    size: bigint,
  ) {
    const sell = isToken1 ? token1 : token0;
    const params =
      ((isToken1 ? 1n : 0n) << 136n) |
      (BigInt.asUintN(24, BigInt(level)) << 112n) |
      size;

    await deal(ETH, MAKER, 10n ** 20n);
    if (!isEth(sell)) {
      await deal(sell, MAKER, size);
      await approve(sell, MAKER, LIMIT_ORDERS_MANAGER);
    }

    const receipt = await send(
      MAKER,
      LIMIT_ORDERS_MANAGER,
      manager.encodeFunctionData('mintAndSet', [
        isEth(token0) ? ethers.constants.AddressZero : token0.address,
        token1.address,
        ethers.utils.hexZeroPad(hex(params), 32),
      ]),
      isEth(sell) ? size : 0n,
    );
    expect(receipt.status).toEqual(1);
  }

  // The test block manager delivers no logs, so the books are read from the
  // chain again after orders were placed.
  async function newSdk() {
    const sdk = new LocalParaswapSDK(1, [DEX_KEY], RPC!);
    await sdk.initializePricing();
    return sdk;
  }

  async function quote(
    sdk: LocalParaswapSDK,
    src: TestToken,
    dest: TestToken,
    amount: bigint,
    percent = 100,
  ): Promise<Leg> {
    const dex = sdk.pricingHelper.getDexByKey(DEX_KEY)!;
    const prices = await dex.getPricesVolume(
      src,
      dest,
      [amount],
      SwapSide.SELL,
      await provider.getBlockNumber(),
    );
    expect(prices).not.toBeNull();
    const [{ prices: quoted, data, poolIdentifiers }] = prices!;
    expect(quoted[0]).toBeGreaterThan(0n);

    return {
      src,
      dest,
      srcAmount: amount,
      destAmount: quoted[0],
      percent,
      data,
      poolIdentifiers,
    };
  }

  // one route of consecutive swaps, each split over one or more takes
  function priceRoute(swaps: Leg[][]): OptimalRate {
    const total = (legs: Leg[], key: 'srcAmount' | 'destAmount') =>
      legs.reduce((sum, leg) => sum + leg[key], 0n).toString();
    const src = swaps[0][0].src;
    const dest = swaps[swaps.length - 1][0].dest;

    return {
      blockNumber: 0,
      network: 1,
      srcToken: src.address,
      srcDecimals: src.decimals,
      srcAmount: total(swaps[0], 'srcAmount'),
      destToken: dest.address,
      destDecimals: dest.decimals,
      destAmount: total(swaps[swaps.length - 1], 'destAmount'),
      bestRoute: [
        {
          percent: 100,
          swaps: swaps.map(legs => ({
            srcToken: legs[0].src.address,
            srcDecimals: legs[0].src.decimals,
            destToken: legs[0].dest.address,
            destDecimals: legs[0].dest.decimals,
            swapExchanges: legs.map(leg => ({
              exchange: leg.exchange ?? DEX_KEY,
              srcAmount: leg.srcAmount.toString(),
              destAmount: leg.destAmount.toString(),
              percent: leg.percent,
              data: leg.data,
              poolAddresses: [],
              poolIdentifiers: leg.poolIdentifiers,
            })),
          })),
        },
      ],
      gasCostUSD: '0',
      gasCost: '0',
      others: [],
      side: SwapSide.SELL,
      contractAddress: AUGUSTUS,
      tokenTransferProxy: '',
      version: ParaSwapVersion.V6,
      hmac: '0',
      srcUSD: '0',
      destUSD: '0',
      contractMethod: ContractMethod.swapExactAmountIn,
      partnerFee: 0,
    } as unknown as OptimalRate;
  }

  // What a caller does who changes the amount to sell after the build: the
  // amounts of the Augustus call change and the route of the take does not.
  function changeAmounts(data: string, from: bigint, to: bigint): string {
    const method = ContractMethod.swapExactAmountIn;
    const decoded = AUGUSTUS_V6_INTERFACE.decodeFunctionData(method, data);
    return AUGUSTUS_V6_INTERFACE.encodeFunctionData(method, [
      decoded.executor,
      {
        srcToken: decoded.swapData.srcToken,
        destToken: decoded.swapData.destToken,
        fromAmount: from,
        toAmount: to,
        quotedAmount: to,
        metadata: decoded.swapData.metadata,
        beneficiary: decoded.swapData.beneficiary,
      },
      decoded.partnerAndFee,
      decoded.permit,
      decoded.executorData,
    ]);
  }

  // Sends the swap from a funded user and reports what it moved. The minimum
  // output is `slippageBps` below the quote. `changed` sells another amount
  // than the swap was built for, for at least the output given with it.
  async function execute(
    sdk: LocalParaswapSDK,
    route: OptimalRate,
    slippageBps = 0n,
    changed?: { from: bigint; to: bigint },
  ): Promise<Outcome> {
    const swaps = route.bestRoute[0].swaps;
    const tokenOf = (address: string) =>
      [ETH, USDC, USDT].find(token => token.address === address)!;
    const src = tokenOf(swaps[0].srcToken);
    const dest = tokenOf(swaps[swaps.length - 1].destToken);

    const minAmount =
      (BigInt(route.destAmount) * (10_000n - slippageBps)) / 10_000n;
    const funded = changed?.from ?? BigInt(route.srcAmount);

    await deal(ETH, USER, 10n ** 19n + (isEth(src) ? funded : 0n));
    if (!isEth(src)) {
      await deal(src, USER, funded);
      await approve(src, USER, AUGUSTUS);
    }

    const tx = await sdk.buildTransaction(route, minAmount, USER);
    const native = isEth(src) ? funded : 0n;
    const data = changed
      ? changeAmounts(tx.data!, changed.from, changed.to)
      : tx.data!;
    const before = [await balance(src, USER), await balance(dest, USER)];

    // free gas, so that native balances only move by the swap
    await rpc('anvil_setNextBlockBaseFeePerGas', ['0x0']);
    const receipt = await send(USER, tx.to!, data, native, '0x0');

    // a reverting call resolves to its revert data
    let revertData = '';
    if (receipt.status !== 1) {
      revertData = await provider
        .call(
          {
            from: USER,
            to: tx.to,
            data,
            value: hex(native),
            gasLimit: 3_000_000,
          },
          receipt.blockNumber - 1,
        )
        .catch(e => String(e.error?.data ?? e.data ?? e.message));
    }

    const after = [await balance(src, USER), await balance(dest, USER)];
    const outcome = {
      success: receipt.status === 1,
      revertData,
      spent: before[0] - after[0],
      received: after[1] - before[1],
      gasUsed: receipt.gasUsed.toBigInt(),
    };
    console.log(
      `${src.symbol} -> ${dest.symbol}`,
      JSON.stringify(outcome, (_key, value) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    );
    return outcome;
  }

  describe('one take, Executor01', () => {
    it('sells USDC for the ETH of the resting ask, as block 26674533 did', async () => {
      const sdk = await newSdk();
      // Run discovery, pricing and the optimizer as well as the builder.
      const route = await sdk.getPrices(
        USDC,
        ETH,
        TAKEN_USDC,
        SwapSide.SELL,
        ContractMethod.swapExactAmountIn,
      );
      expect(BigInt(route.destAmount)).toEqual(TAKEN_ETH);

      const outcome = await execute(sdk, route);
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(TAKEN_USDC);
      expect(outcome.received).toEqual(TAKEN_ETH);
    });

    it('takes the whole ask and not a unit more', async () => {
      const sdk = await newSdk();
      const leg = await quote(sdk, USDC, ETH, ASK_COST);
      expect(leg.destAmount).toEqual(ASK_SIZE);

      const dex = sdk.pricingHelper.getDexByKey(DEX_KEY)!;
      const more = await dex.getPricesVolume(
        USDC,
        ETH,
        [ASK_COST + 1n],
        SwapSide.SELL,
        await provider.getBlockNumber(),
      );
      expect(more).toBeNull();

      const outcome = await execute(sdk, priceRoute([[leg]]));
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(ASK_COST);
      expect(outcome.received).toEqual(ASK_SIZE);
    });

    it('sells native ETH into a bid', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      const sdk = await newSdk();
      const leg = await quote(sdk, ETH, USDC, 10n ** 15n);

      const outcome = await execute(sdk, priceRoute([[leg]]));
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(10n ** 15n);
      expect(outcome.received).toEqual(leg.destAmount);
    });

    it('sells a token for a token over two ask levels', async () => {
      await placeOrder(USDC, USDT, false, 0, 1_000_000_000n);
      await placeOrder(USDC, USDT, false, 1, 1_000_000_000n);
      const sdk = await newSdk();
      const leg = await quote(sdk, USDT, USDC, 1_500_000_000n);
      // 1000 at a price of one and the rest one basis point above it
      expect(leg.destAmount).toEqual(1_499_950_002n);

      const outcome = await execute(sdk, priceRoute([[leg]]));
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(1_500_000_000n);
      expect(outcome.received).toEqual(leg.destAmount);
    });

    it('sells a token for a token over two bid levels', async () => {
      await placeOrder(USDC, USDT, true, -1, 1_000_000_000n);
      await placeOrder(USDC, USDT, true, -300, 1_000_000_000n);
      const sdk = await newSdk();
      const leg = await quote(sdk, USDC, USDT, 1_500_000_000n);

      const outcome = await execute(sdk, priceRoute([[leg]]));
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(1_500_000_000n);
      expect(outcome.received).toEqual(leg.destAmount);
    });
  });

  describe('an amount changed after the build, Executor01', () => {
    it('sells more of a token than the route was built for', async () => {
      await placeOrder(USDC, USDT, false, 1, 1_000_000_000n);
      const sdk = await newSdk();
      const built = await quote(sdk, USDT, USDC, 500_000_000n);
      const more = await quote(sdk, USDT, USDC, 600_000_000n);

      const outcome = await execute(sdk, priceRoute([[built]]), 0n, {
        from: 600_000_000n,
        to: more.destAmount,
      });
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(600_000_000n);
      expect(outcome.received).toEqual(more.destAmount);
    });

    it('sells less native ETH than the route was built for', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      const sdk = await newSdk();
      const built = await quote(sdk, ETH, USDC, 10n ** 15n);
      const less = await quote(sdk, ETH, USDC, 9n * 10n ** 14n);

      const outcome = await execute(sdk, priceRoute([[built]]), 0n, {
        from: 9n * 10n ** 14n,
        to: less.destAmount,
      });
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(9n * 10n ** 14n);
      expect(outcome.received).toEqual(less.destAmount);
    });

    it('reverts when the changed amount is more than the book holds', async () => {
      const sdk = await newSdk();
      const built = await quote(sdk, USDC, ETH, TAKEN_USDC);

      const outcome = await execute(sdk, priceRoute([[built]]), 0n, {
        from: ASK_COST + 1n,
        to: built.destAmount,
      });
      expect(outcome.success).toBe(false);
      expect(outcome.spent).toEqual(0n);
      // PartialSwapsDisallowed()
      expect(outcome.revertData).toContain('e3648855');
    });
  });

  describe('consecutive takes, Executor01', () => {
    it('inserts what the first take paid into the second', async () => {
      await placeOrder(USDC, USDT, false, -10, 1_000_000_000n);
      const sdk = await newSdk();

      const first = await quote(sdk, USDT, USDC, 1_000_000n);
      // built for less than the first take pays, so only an insertion of the
      // real amount spends all of it
      const second = await quote(sdk, USDC, ETH, first.destAmount - 500n);
      const held = await balance(USDC, EXECUTOR_01);

      const outcome = await execute(sdk, priceRoute([[first], [second]]));
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(1_000_000n);
      // Augustus keeps what a swap pays over its quote, and a unit of it
      expect(outcome.received).toEqual(second.destAmount - 1n);
      // the executor keeps a unit of a token it has not held before
      expect(await balance(USDC, EXECUTOR_01)).toBeLessThanOrEqual(held + 1n);
    });

    it('carries native ETH in through two books', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      await placeOrder(USDC, USDT, true, -1, 1_000_000_000n);
      const sdk = await newSdk();

      const first = await quote(sdk, ETH, USDC, 10n ** 15n);
      const second = await quote(sdk, USDC, USDT, first.destAmount);

      const held = await balance(USDC, EXECUTOR_01);

      const outcome = await execute(sdk, priceRoute([[first], [second]]), 1n);
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(10n ** 15n);
      // the unit the executor keeps is not sold
      expect(outcome.received).toBeGreaterThanOrEqual(second.destAmount - 1n);
      expect(outcome.received).toBeLessThanOrEqual(second.destAmount);
      expect(await balance(USDC, EXECUTOR_01)).toBeLessThanOrEqual(held + 1n);
    });
  });

  describe('split takes, Executor02', () => {
    const split = async (
      src: TestToken,
      dest: TestToken,
      amount: bigint,
    ): Promise<{ sdk: LocalParaswapSDK; legs: Leg[]; range: bigint[] }> => {
      const sdk = await newSdk();
      return {
        sdk,
        legs: [
          await quote(sdk, src, dest, (amount * 6n) / 10n, 60),
          await quote(sdk, src, dest, (amount * 4n) / 10n, 40),
        ],
        // Both parts fill the same level, so together they get what one take
        // of the whole amount gets, less a unit of rounding for each part
        // and the unit of the source token that the executor keeps.
        range: [
          (await quote(sdk, src, dest, amount - 1n)).destAmount - 2n,
          (await quote(sdk, src, dest, amount)).destAmount,
        ],
      };
    };

    const expectSplit = (outcome: Outcome, amount: bigint, range: bigint[]) => {
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(amount);
      expect(outcome.received).toBeGreaterThanOrEqual(range[0]);
      expect(outcome.received).toBeLessThanOrEqual(range[1]);
    };

    it('splits a token for a token', async () => {
      await placeOrder(USDC, USDT, false, 0, 1_000_000_000n);
      const { sdk, legs, range } = await split(USDT, USDC, 500_000_000n);

      expectSplit(
        await execute(sdk, priceRoute([legs]), 1n),
        500_000_000n,
        range,
      );
    });

    it('splits a token for native ETH', async () => {
      const { sdk, legs, range } = await split(USDC, ETH, 1_000_000n);

      expectSplit(
        await execute(sdk, priceRoute([legs]), 1n),
        1_000_000n,
        range,
      );
    });

    it('splits native ETH for a token', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      const { sdk, legs, range } = await split(ETH, USDC, 10n ** 15n);

      expectSplit(
        await execute(sdk, priceRoute([legs]), 1n),
        10n ** 15n,
        range,
      );
    });

    // The executor keeps a unit of each token it holds on the way, and each
    // part of the split rounds down.
    const expectAfterSplit = (
      outcome: Outcome,
      amount: bigint,
      quoted: bigint,
      least: bigint,
    ) => {
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(amount);
      expect(outcome.received).toBeLessThanOrEqual(quoted);
      expect(outcome.received).toBeGreaterThanOrEqual(least);
    };

    it('splits the second of two swaps, for native ETH', async () => {
      await placeOrder(USDC, USDT, false, -10, 1_000_000_000n);
      const sdk = await newSdk();

      const first = await quote(sdk, USDT, USDC, 1_000_000n);
      const legs = [
        await quote(sdk, USDC, ETH, (first.destAmount * 6n) / 10n, 60),
        await quote(sdk, USDC, ETH, (first.destAmount * 4n) / 10n, 40),
      ];
      const least = await quote(sdk, USDC, ETH, first.destAmount - 2n);

      expectAfterSplit(
        await execute(sdk, priceRoute([[first], legs]), 1n),
        1_000_000n,
        legs[0].destAmount + legs[1].destAmount,
        least.destAmount - 2n,
      );
    });

    it('splits the first of two swaps, of native ETH', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      await placeOrder(USDC, USDT, true, -1, 1_000_000_000n);
      const sdk = await newSdk();

      const legs = [
        await quote(sdk, ETH, USDC, 6n * 10n ** 14n, 60),
        await quote(sdk, ETH, USDC, 4n * 10n ** 14n, 40),
      ];
      const between = legs[0].destAmount + legs[1].destAmount;
      const second = await quote(sdk, USDC, USDT, between);
      const least = await quote(sdk, USDC, USDT, between - 3n);

      expectAfterSplit(
        await execute(sdk, priceRoute([legs, [second]]), 1n),
        10n ** 15n,
        second.destAmount,
        least.destAmount,
      );
    });
  });

  // The other source uses WETH. Augustus must wrap or unwrap only its
  // share while preserving the exact length of the Ekubo calldata.
  describe('mixed splits with UniswapV2, Executor02', () => {
    const pair = '0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc'; // USDC/WETH

    it.each([
      { nativeIn: true, bookFirst: true },
      { nativeIn: true, bookFirst: false },
      { nativeIn: false, bookFirst: true },
      { nativeIn: false, bookFirst: false },
    ])(
      'native input $nativeIn, book first $bookFirst',
      async ({ nativeIn, bookFirst }) => {
        const [src, dest] = nativeIn ? [ETH, USDC] : [USDC, ETH];
        const amount = nativeIn ? 10n ** 15n : 1_000_000n;
        if (nativeIn) await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
        const sdk = await newSdk();
        const book = await quote(sdk, src, dest, (amount * 6n) / 10n, 60);

        const reserves = async () => {
          const result = await provider.call({ to: pair, data: '0x0902f1ac' });
          const [usdc, weth] = ethers.utils.defaultAbiCoder.decode(
            ['uint112', 'uint112', 'uint32'],
            result,
          );
          return (nativeIn ? [weth, usdc] : [usdc, weth]).map(
            x => x.toBigInt() as bigint,
          );
        };
        const [beforeIn, beforeOut] = await reserves();
        const srcAmount = amount - book.srcAmount;
        const withFee = srcAmount * 997n;
        const destAmount = (withFee * beforeOut) / (beforeIn * 1000n + withFee);
        const amm: Leg = {
          exchange: 'UniswapV2',
          src,
          dest,
          srcAmount,
          destAmount,
          percent: 40,
          data: { pools: [{ address: pair, direction: !nativeIn, fee: 30 }] },
        };

        const legs = bookFirst ? [book, amm] : [amm, book];
        const result = await execute(sdk, priceRoute([legs]), 1n);
        expect(result.success).toBe(true);
        expect(result.spent).toEqual(amount);
        const [afterIn, afterOut] = await reserves();
        expect(afterIn - beforeIn).toBeGreaterThanOrEqual(srcAmount - 1n);
        expect(afterIn - beforeIn).toBeLessThanOrEqual(srcAmount);
        // The user received output from the book as well as the AMM.
        expect(result.received).toBeGreaterThan(beforeOut - afterOut);
        expect(result.received).toBeGreaterThanOrEqual(
          ((book.destAmount + destAmount) * 9999n) / 10000n,
        );
      },
    );
  });

  describe('exact output', () => {
    // Executor03 appends token addresses to the route, which the router
    // rejects, so nothing is quoted that could not be executed.
    it('is not quoted, with or without the native token', async () => {
      await placeOrder(ETH, USDC, true, BID_LEVEL, 5_000_000n);
      await placeOrder(USDC, USDT, false, 0, 1_000_000_000n);
      const sdk = await newSdk();
      const dex = sdk.pricingHelper.getDexByKey(DEX_KEY)!;
      const blockNumber = await provider.getBlockNumber();

      for (const [src, dest, amount] of [
        [USDC, ETH, 1_000_000n],
        [ETH, USDC, 10n ** 15n],
        [USDT, USDC, 1_000_000n],
      ] as const) {
        expect(
          await dex.getPricesVolume(
            src,
            dest,
            [amount],
            SwapSide.BUY,
            blockNumber,
          ),
        ).toBeNull();
        expect(
          await dex.getPricesVolume(
            src,
            dest,
            [amount],
            SwapSide.SELL,
            blockNumber,
          ),
        ).not.toBeNull();
      }
    });
  });

  describe('stale quotes', () => {
    it('reverts instead of filling a part when the depth is gone', async () => {
      await placeOrder(USDC, USDT, false, 0, 1_000_000_000n);
      const sdk = await newSdk();
      const stale = await quote(sdk, USDT, USDC, 900_000_000n);

      // another taker gets there first and leaves 400 of the 900 quoted
      const first = await quote(sdk, USDT, USDC, 600_000_000n);
      expect((await execute(sdk, priceRoute([[first]]))).success).toBe(true);

      // even a user who accepts half of the quote keeps the input
      const outcome = await execute(sdk, priceRoute([[stale]]), 5_000n);
      expect(outcome.success).toBe(false);
      expect(outcome.spent).toEqual(0n);
      expect(outcome.received).toEqual(0n);
      // PartialSwapsDisallowed()
      expect(outcome.revertData).toContain('e3648855');
    });

    it('falls back to a worse level of the window within the slippage', async () => {
      await placeOrder(USDC, USDT, false, 0, 1_000_000_000n);
      await placeOrder(USDC, USDT, false, 50, 1_000_000_000n);
      const sdk = await newSdk();
      const stale = await quote(sdk, USDT, USDC, 900_000_000n);
      expect(stale.destAmount).toEqual(900_000_000n);

      const first = await quote(sdk, USDT, USDC, 600_000_000n);
      expect((await execute(sdk, priceRoute([[first]]))).success).toBe(true);

      // 400 at a price of one and the rest 50 basis points above it
      const fresh = await quote(await newSdk(), USDT, USDC, 900_000_000n);
      expect(fresh.destAmount).toBeLessThan(stale.destAmount);

      // not within one basis point
      const strict = await execute(sdk, priceRoute([[stale]]), 1n);
      expect(strict.success).toBe(false);
      expect(strict.spent).toEqual(0n);

      // but within one percent
      const outcome = await execute(sdk, priceRoute([[stale]]), 100n);
      expect(outcome.success).toBe(true);
      expect(outcome.spent).toEqual(900_000_000n);
      expect(outcome.received).toEqual(fresh.destAmount);
    });
  });
});
