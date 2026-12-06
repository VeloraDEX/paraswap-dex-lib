/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { JsonRpcProvider } from '@ethersproject/providers';
import { Interface } from '@ethersproject/abi';
import { BigNumber } from 'ethers';
import {
  formatBytes32String,
  hexZeroPad,
  keccak256,
  defaultAbiCoder,
  toUtf8Bytes,
  hexlify,
  concat,
} from 'ethers/lib/utils';
import { OptimalRate, ParaSwapVersion } from '@paraswap/core';
import { LocalParaswapSDK } from '../../implementations/local-paraswap-sdk';
import {
  ContractMethod,
  ETHER_ADDRESS,
  Network,
  SwapSide,
} from '../../constants';
import { Token } from '../../types';
import AUGUSTUS_V6_ABI from '../../abi/augustus-v6/ABI.json';
import ERC20_ABI from '../../abi/erc20.json';
import TOKEN_STORAGE_SLOTS from '../../../tests/token-storage-slots.json';
import {
  CORE_ADDRESS,
  DEX_KEY,
  YUL_ROUTER_ADDRESS,
  ZERO_SEED_LAUNCH_ADDRESS,
} from './config';
import { EkuboV3 } from './ekubo-v3';
import { EkuboV3PoolManager } from './ekubo-v3-pool-manager';
import { ConcentratedPoolTypeConfig, PoolKey } from './pools/utils';
import { ZeroSeedLaunchPool } from './pools/zero-seed-launch';
import { encodeForwardedSwapRoute, MIN_INT128 } from './yul-router';

// Executes zero-seed launch swaps through Augustus v6 on a local fork against
// the deployed Core, launch extension, launch periphery and Yul router, and
// checks every executed amount against the adapter's quote and, for the
// frozen-parameter launches, against the frozen trade vectors of
// evm-contracts 1d74ed414a5a91100440b128ef07fbe15acf37a5
// (test/vectors/zero-seed-launch.json). The launches are created on the fork.
//
//   anvil --fork-url $ETHEREUM_RPC --fork-block-number 26573300 --port 8612
//   EKUBO_V3_FORK_RPC_URL=http://127.0.0.1:8612 \
//     pnpm test src/dex/ekubo-v3/ekubo-v3-zero-seed-launch-fork.test.ts
//
// Arbitrum works the same way after block 530841901; its anvil fork needs
// `--hardfork osaka`.
const RPC_URL = process.env.EKUBO_V3_FORK_RPC_URL;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const PERIPHERY = '0x52378E3Cf26554bc83bBA4fa9ADe6d70Cfa23921';

const CHAINS: Record<
  number,
  { network: Network; weth: string; usdc: string; launchBlock: number }
> = {
  1: {
    network: Network.MAINNET,
    weth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    launchBlock: 26572476,
  },
  42161: {
    network: Network.ARBITRUM,
    weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    launchBlock: 530841901,
  },
};

const PARAMETERS =
  'tuple(bytes32 name,bytes32 symbol,uint128 supply,address quoteToken,int32 askTick,int32 upperTick,uint64 tradingStart,uint64 decayRateX32,uint64 initialFee,uint64 finalFee,bytes32 salt)';
const INSTALLATION =
  'tuple(address token,tuple(address token0,address token1,bytes32 config) poolKey,bytes32 positionId,int32 initialTick,uint128 liquidity,uint128 installedSupply,uint32 tickSpacing,int32 askTick,int32 upperTick)';
const peripheryIface = new Interface([
  `function create(${PARAMETERS} parameters, string logoUrl) returns (${INSTALLATION})`,
  `function previewInstallation(address owner, ${PARAMETERS} parameters) view returns (${INSTALLATION})`,
]);
const launchIface = new Interface([
  'event LaunchSwapped(bytes32 indexed poolId,address indexed locker,int128 delta0,int128 delta1,uint64 feeRate,uint128 feeAmount,bool feeIsToken1)',
]);
const augustusIface = new Interface(AUGUSTUS_V6_ABI);
const erc20Iface = new Interface(ERC20_ABI);
const wethIface = new Interface(['function deposit() payable']);

type CallFrame = {
  type: string;
  from: string;
  to: string;
  input: string;
  output?: string;
  error?: string;
  gasUsed: string;
  calls?: CallFrame[];
};

const frames = (frame: CallFrame): CallFrame[] => [
  frame,
  ...(frame.calls ?? []).flatMap(frames),
];

// Canonical packed string: length byte, then the content.
const packed = (s: string) =>
  hexlify(concat([[s.length], toUtf8Bytes(s), new Uint8Array(31 - s.length)]));

const E18 = 10n ** 18n;
const SUPPLY = 10n ** 27n;
const MAX_FEE = (1n << 64n) - 1n;
// Frozen fixture: default fee schedule and the economic range per decimals.
const FROZEN = {
  decayRateX32: 68913100933n,
  initialFee: 922337203685477580n,
  finalFee: 55340232221128654n,
};
const RANGE = {
  18: { askTick: -13815500, upperTick: -9210300 },
  6: { askTick: -41446500, upperTick: -36841300 },
};

const describeFork = RPC_URL ? describe : describe.skip;

describeFork('EkuboV3 zero-seed launch on a fork', () => {
  jest.setTimeout(10 * 60 * 1000);

  let provider: JsonRpcProvider;
  let chain: (typeof CHAINS)[number];
  let sdk: LocalParaswapSDK;
  let dex: EkuboV3;
  let poolManager: EkuboV3PoolManager;
  let syncedBlock: number;
  let augustus: string;
  let saltCounter = 0;
  const report: any[] = [];

  async function send(tx: { to: string; data: string; value?: string }) {
    const hash = await provider.send('eth_sendTransaction', [
      {
        from: USER,
        to: tx.to,
        data: tx.data,
        value: BigNumber.from(tx.value ?? 0).toHexString(),
        gas: '0x1c9c380',
      },
    ]);
    return { hash, receipt: await provider.waitForTransaction(hash) };
  }

  async function latest() {
    return provider.getBlock('latest');
  }

  async function sync() {
    const head = await provider.getBlockNumber();
    if (head <= syncedBlock) return;
    const logs = (
      await provider.getLogs({
        address: CORE_ADDRESS,
        fromBlock: syncedBlock + 1,
        toBlock: head,
      })
    ).filter(l => l.address.toLowerCase() === CORE_ADDRESS.toLowerCase());
    const headers: Record<number, any> = {};
    for (const n of new Set(logs.map(l => l.blockNumber))) {
      headers[n] = await sdk.dexHelper.web3Provider.eth.getBlock(n);
    }
    await poolManager.update(logs as any, headers);
    syncedBlock = head;
  }

  async function balanceOf(token: string, owner = USER) {
    if (token === ETHER_ADDRESS)
      return (await provider.getBalance(owner)).toBigInt();
    return BigInt(
      await provider.call({
        to: token,
        data: erc20Iface.encodeFunctionData('balanceOf', [owner]),
      }),
    );
  }

  async function approve(token: string) {
    await send({
      to: token,
      data: erc20Iface.encodeFunctionData('approve', [
        augustus,
        BigNumber.from(2).pow(255),
      ]),
    });
  }

  type Launch = {
    name: string;
    quote: Token;
    launch: Token;
    key: PoolKey<ConcentratedPoolTypeConfig>;
    launchIsToken0: boolean;
    tradingStart: number;
  };

  // Creates a launch through the periphery with trading starting in the
  // creation block, choosing the salt so that the launch token sorts on the
  // requested side of an ERC-20 quote (native ETH is always token0).
  async function createLaunch(
    name: string,
    quote: Token,
    launchIsToken0: boolean,
    schedule: { decayRateX32: bigint; initialFee: bigint; finalFee: bigint },
    decimals: 6 | 18,
  ): Promise<Launch> {
    const now = (await latest()).timestamp + 12;
    const quoteToken = quote.address === ETHER_ADDRESS ? 0n : quote.address;
    const base = {
      name: packed(name),
      symbol: packed(name.slice(0, 8).toUpperCase()),
      supply: SUPPLY,
      quoteToken:
        quoteToken === 0n ? hexZeroPad('0x00', 20) : (quoteToken as string),
      ...RANGE[decimals],
      tradingStart: now,
      ...schedule,
    };
    for (let i = 0; i < 256; i++) {
      const params = {
        ...base,
        salt: formatBytes32String(`fork-${name}-${saltCounter++}`),
      };
      const [preview] = peripheryIface.decodeFunctionResult(
        'previewInstallation',
        await provider.call({
          to: PERIPHERY,
          data: peripheryIface.encodeFunctionData('previewInstallation', [
            USER,
            params,
          ]),
        }),
      );
      const token = preview.token.toLowerCase();
      const isToken0 =
        preview.poolKey.token0.toLowerCase() === token.toLowerCase();
      if (isToken0 !== launchIsToken0) continue;

      await provider.send('evm_setNextBlockTimestamp', [now]);
      const { receipt } = await send({
        to: PERIPHERY,
        data: peripheryIface.encodeFunctionData('create', [params, '']),
      });
      expect(receipt.status).toBe(1);
      expect((await provider.getBlock(receipt.blockNumber)).timestamp).toBe(
        now,
      );
      // keep the clock at the trading start
      await provider.send('evm_setNextBlockTimestamp', [now]);
      await approve(token);
      const key = PoolKey.fromAbi({
        token0: preview.poolKey.token0,
        token1: preview.poolKey.token1,
        config: preview.poolKey.config,
      }) as PoolKey<ConcentratedPoolTypeConfig>;
      expect(key.config.extension).toBe(BigInt(ZERO_SEED_LAUNCH_ADDRESS));
      await sync();
      expect(poolManager.poolsByString.get(key.stringId)).toBeInstanceOf(
        ZeroSeedLaunchPool,
      );
      return {
        name,
        quote,
        launch: { address: token, decimals: 18 },
        key,
        launchIsToken0,
        tradingStart: now,
      };
    }
    throw new Error('no salt found for the requested token order');
  }

  // Prices one leg with the adapter at the latest block, exactly as the
  // pricing service would, and returns the adapter's own quote with it.
  async function price(
    l: Launch,
    src: Token,
    dest: Token,
    side: SwapSide,
    amount: bigint,
  ) {
    const blockNumber = await provider.getBlockNumber();
    const prices = await dex.getPricesVolume(
      src,
      dest,
      [amount],
      side,
      blockNumber,
      [l.key.stringId],
    );
    const pool = poolManager.poolsByString.get(l.key.stringId)!;
    const amountToken = BigInt(
      (side === SwapSide.SELL ? src : dest).address === ETHER_ADDRESS
        ? 0n
        : (side === SwapSide.SELL ? src : dest).address,
    );
    let quote: any;
    try {
      quote = pool.quote(
        side === SwapSide.SELL ? amount : -amount,
        amountToken,
        blockNumber,
      );
    } catch (e) {
      quote = undefined;
    }
    return { blockNumber, prices, quote };
  }

  function optimalRate(
    src: Token,
    dest: Token,
    side: SwapSide,
    amount: bigint,
    quoted: bigint,
    priced: any,
    blockNumber: number,
  ): OptimalRate {
    const [srcAmount, destAmount] =
      side === SwapSide.SELL ? [amount, quoted] : [quoted, amount];
    const unoptimized = {
      blockNumber,
      network: chain.network,
      srcToken: src.address,
      srcDecimals: src.decimals,
      srcAmount: srcAmount.toString(),
      destToken: dest.address,
      destDecimals: dest.decimals,
      destAmount: destAmount.toString(),
      bestRoute: [
        {
          percent: 100,
          swaps: [
            {
              srcToken: src.address,
              srcDecimals: src.decimals,
              destToken: dest.address,
              destDecimals: dest.decimals,
              swapExchanges: [
                {
                  exchange: DEX_KEY,
                  srcAmount: srcAmount.toString(),
                  destAmount: destAmount.toString(),
                  percent: 100,
                  data: priced.data,
                  poolAddresses: priced.poolAddresses,
                  poolIdentifiers: priced.poolIdentifiers,
                },
              ],
            },
          ],
        },
      ],
      gasCostUSD: '0',
      gasCost: String((priced.gasCost as number[])[0]),
      others: [],
      side,
      contractAddress: augustus,
      tokenTransferProxy: '',
      version: ParaSwapVersion.V6,
    };
    return {
      ...sdk.pricingHelper.optimizeRate(unoptimized as any),
      hmac: '0',
      srcUSD: '0',
      destUSD: '0',
      contractMethod:
        side === SwapSide.SELL
          ? ContractMethod.swapExactAmountIn
          : ContractMethod.swapExactAmountOut,
      partnerFee: 0,
    } as OptimalRate;
  }

  // Quotes, builds the Augustus transaction with the SDK and mines it in a
  // block with the quoted block's timestamp, so the decayed fee is the
  // quoted one. `insertAmount` replaces Augustus's fromAmount (exact input).
  async function trade(
    name: string,
    l: Launch,
    side: SwapSide,
    buy: boolean,
    amount: bigint,
    options: { insertAmount?: bigint; expectRevert?: boolean } = {},
  ): Promise<any> {
    const [src, dest] = buy ? [l.quote, l.launch] : [l.launch, l.quote];
    const { blockNumber, prices, quote } = await price(
      l,
      src,
      dest,
      side,
      amount,
    );
    expect(prices).toHaveLength(1);
    const priced = prices![0];
    const quoted = priced.prices[0];
    expect(quoted).toBe(quote.calculatedAmount);
    const priceRoute = optimalRate(
      src,
      dest,
      side,
      amount,
      quoted,
      priced,
      blockNumber,
    );
    const tx = await sdk.buildTransaction(priceRoute, quoted, USER);

    let data = tx.data;
    let value = tx.value;
    const decoded = augustusIface.decodeFunctionData(
      priceRoute.contractMethod,
      tx.data,
    );
    if (options.insertAmount !== undefined) {
      const swapData = { ...decoded.swapData };
      swapData.fromAmount = BigNumber.from(options.insertAmount);
      swapData.toAmount = BigNumber.from(1);
      data = augustusIface.encodeFunctionData(priceRoute.contractMethod, [
        decoded.executor,
        swapData,
        decoded.partnerAndFee,
        decoded.permit,
        decoded.executorData,
      ]);
      if (src.address === ETHER_ADDRESS)
        value = options.insertAmount.toString();
    }

    const before = {
      src: await balanceOf(src.address),
      dest: await balanceOf(dest.address),
    };
    const { timestamp } = await provider.getBlock(blockNumber);
    await provider.send('evm_setNextBlockTimestamp', [timestamp]);
    const { hash, receipt } = await send({ to: tx.to, data, value });
    const trace: CallFrame = await provider.send('debug_traceTransaction', [
      hash,
      { tracer: 'callTracer' },
    ]);
    if (options.expectRevert) {
      expect(receipt.status).toBe(0);
      const after = {
        src: await balanceOf(src.address),
        dest: await balanceOf(dest.address),
      };
      expect(after.dest).toBe(before.dest);
      if (src.address !== ETHER_ADDRESS) expect(after.src).toBe(before.src);
      const routerErrors = frames(trace)
        .filter(f => f.to.toLowerCase() === YUL_ROUTER_ADDRESS.toLowerCase())
        .map(f => f.output?.slice(0, 10));
      report.push({ name, reverted: true, routerErrors });
      console.log(JSON.stringify(report[report.length - 1]));
      return { routerErrors };
    }
    if (receipt.status !== 1) {
      console.log(
        'REVERTED',
        JSON.stringify(
          frames(trace).map(f => ({
            from: f.from,
            to: f.to,
            input:
              f.to.toLowerCase() === YUL_ROUTER_ADDRESS.toLowerCase()
                ? f.input
                : f.input.slice(0, 10),
            value: (f as any).value,
            output: f.output?.slice(0, 138),
            error: f.error,
          })),
        ),
      );
    }
    expect(receipt.status).toBe(1);
    expect((await provider.getBlock(receipt.blockNumber)).timestamp).toBe(
      timestamp,
    );

    // The Yul router returns (specifiedToken, calculatedToken,
    // specifiedAmount, calculatedAmount) for each call from the executor.
    const routerCalls = frames(trace).filter(
      f =>
        f.to.toLowerCase() === YUL_ROUTER_ADDRESS.toLowerCase() &&
        f.from.toLowerCase() !== CORE_ADDRESS.toLowerCase(),
    );
    expect(routerCalls).toHaveLength(1);
    const words = routerCalls[0].output!.slice(2).match(/.{64}/g)!;
    const word = (i: number) =>
      BigNumber.from(`0x${words[i]}`).fromTwos(256).toBigInt();
    const executed = { specified: word(2), calculated: word(3) };

    const swapped = receipt.logs
      .filter(
        log =>
          log.address.toLowerCase() ===
            ZERO_SEED_LAUNCH_ADDRESS.toLowerCase() &&
          log.topics[0] === launchIface.getEventTopic('LaunchSwapped'),
      )
      .map(log => launchIface.parseLog(log));
    expect(swapped).toHaveLength(1);
    const feeAmount = swapped[0].args.feeAmount.toBigInt();
    if (options.insertAmount === undefined)
      expect(feeAmount).toBe(quote.feeAmount);

    const gasCost = receipt.gasUsed.mul(receipt.effectiveGasPrice).toBigInt();
    const after = {
      src: await balanceOf(src.address),
      dest: await balanceOf(dest.address),
    };
    const paid =
      before.src - after.src - (src.address === ETHER_ADDRESS ? gasCost : 0n);
    const received =
      after.dest -
      before.dest +
      (dest.address === ETHER_ADDRESS ? gasCost : 0n);

    const entry = {
      name,
      launch: l.name,
      side,
      block: receipt.blockNumber,
      timestamp,
      elapsed: timestamp - l.tradingStart,
      amount: amount.toString(),
      quoted: quoted.toString(),
      routerSpecified: executed.specified.toString(),
      routerCalculated: executed.calculated.toString(),
      feeAmount: feeAmount.toString(),
      paid: paid.toString(),
      received: received.toString(),
      estimatedGas: priced.gasCost,
      txGas: receipt.gasUsed.toNumber(),
      routerCallGas: Number(routerCalls[0].gasUsed),
    };
    report.push(entry);
    console.log(JSON.stringify(entry));
    return { executed, paid, received, receipt, quoted, quote };
  }

  // Exact input: the router consumes the input and pays the quoted output.
  // Exact output: the router delivers the requested amount for the quoted
  // input. The user's balances move by those amounts, except that Augustus
  // keeps one wei of the output token (its usual dust).
  async function expectExact(
    r: any,
    side: SwapSide,
    amount: bigint,
    expected?: bigint,
  ) {
    if (expected !== undefined) expect(r.quoted).toBe(expected);
    if (side === SwapSide.SELL) {
      expect(r.executed.specified).toBe(amount);
      expect(r.executed.calculated).toBe(r.quoted);
      expect(r.paid).toBe(amount);
      expect(r.quoted - r.received).toBeGreaterThanOrEqual(0n);
      expect(r.quoted - r.received).toBeLessThanOrEqual(1n);
    } else {
      // The executor asks for one more wei of output when it holds none of
      // the output token yet, keeping it as dust; the quote covers it here.
      const extra = -(r.executed.specified as bigint) - amount;
      expect(extra === 0n || extra === 1n).toBe(true);
      if (extra === 0n) expect(-r.executed.calculated).toBe(r.quoted);
      expect(-r.executed.calculated).toBe(r.paid);
      expect(r.received).toBe(amount);
      expect(r.paid <= r.quoted).toBe(true);
    }
  }

  let weth: Token;
  let usdc: Token;
  const eth: Token = { address: ETHER_ADDRESS, decimals: 18 };

  beforeAll(async () => {
    provider = new JsonRpcProvider(RPC_URL);
    const { chainId } = await provider.getNetwork();
    chain = CHAINS[chainId];
    expect(chain).toBeDefined();
    const forkBlock = Number(
      (await provider.send('anvil_nodeInfo', [])).forkConfig.forkBlockNumber,
    );
    expect(forkBlock).toBeGreaterThanOrEqual(chain.launchBlock);
    console.log(`FORK chain ${chainId} block ${forkBlock}`);

    sdk = new LocalParaswapSDK(chain.network, DEX_KEY, RPC_URL!);
    dex = sdk.dexAdapterService.getDexByKey(DEX_KEY) as EkuboV3;
    poolManager = (dex as any).poolManager;
    poolManager.isTracking = () => true;
    augustus = sdk.dexHelper.config.data.augustusV6Address!;
    syncedBlock = await provider.getBlockNumber();

    for (const a of [
      CORE_ADDRESS,
      ZERO_SEED_LAUNCH_ADDRESS,
      PERIPHERY,
      YUL_ROUTER_ADDRESS,
      augustus,
    ])
      expect((await provider.getCode(a)).length).toBeGreaterThan(2);

    await provider.send('anvil_setBalance', [
      USER,
      BigNumber.from(10n ** 6n * E18).toHexString(),
    ]);
    weth = { address: chain.weth, decimals: 18 };
    usdc = { address: chain.usdc, decimals: 6 };
    await send({
      to: weth.address,
      data: wethIface.encodeFunctionData('deposit'),
      value: (50000n * E18).toString(),
    });
    const { balanceSlot } = (TOKEN_STORAGE_SLOTS as any)[String(chainId)][
      usdc.address
    ];
    await provider.send('anvil_setStorageAt', [
      usdc.address,
      keccak256(
        defaultAbiCoder.encode(['address', 'uint256'], [USER, balanceSlot]),
      ),
      hexZeroPad(BigNumber.from(10n ** 15n).toHexString(), 32),
    ]);
    expect(await balanceOf(usdc.address)).toBe(10n ** 15n);
    await approve(weth.address);
    await approve(usdc.address);
  });

  afterAll(() => {
    console.log(`FORK REPORT ${JSON.stringify(report)}`);
  });

  // [name, quote, launch is token0, decimals, quoteIn, bought, paid, sold]
  // from the frozen vectors: exact-input buy, exact-output buy of what was
  // bought, then exact-input sell of it, all at the trading start.
  const VECTORS = [
    [
      't0 18/18 (WETH)',
      () => weth,
      true,
      18,
      E18,
      932986871256060603263574n,
      1001724835881546318n,
      904056664383095550n,
    ],
    [
      't0 18/6 (USDC)',
      () => usdc,
      true,
      6,
      1000000n,
      934484255350952965119991n,
      1001729n,
      904058n,
    ],
    [
      't1 18/18 (WETH)',
      () => weth,
      false,
      18,
      E18,
      932986871256060603067126n,
      1001724835881546317n,
      904056664383095550n,
    ],
    [
      't1 18/6 (USDC)',
      () => usdc,
      false,
      6,
      1000000n,
      934483764936307894582149n,
      1001728n,
      904058n,
    ],
  ] as const;

  it.each(VECTORS)(
    'frozen vectors %s: buy in, buy out, sell',
    async (
      name,
      quote,
      launchIsToken0,
      decimals,
      quoteIn,
      bought,
      paid,
      sold,
    ) => {
      const l = await createLaunch(
        name.replace(/[^a-z0-9]/gi, '').slice(0, 20),
        quote(),
        launchIsToken0,
        FROZEN,
        decimals,
      );
      // trades at the trading start, as in the vectors
      const buyIn = await trade(
        `${name} buyExactIn`,
        l,
        SwapSide.SELL,
        true,
        quoteIn,
      );
      await expectExact(buyIn, SwapSide.SELL, quoteIn, bought);
      const buyOut = await trade(
        `${name} buyExactOut`,
        l,
        SwapSide.BUY,
        true,
        bought,
      );
      await expectExact(buyOut, SwapSide.BUY, bought, paid);
      const sell = await trade(
        `${name} sellExactIn`,
        l,
        SwapSide.SELL,
        false,
        bought,
      );
      await expectExact(sell, SwapSide.SELL, bought, sold);
    },
  );

  it('decayed fee an hour after the start, both orders', async () => {
    for (const [quote, launchIsToken0] of [
      [weth, false],
      [usdc, true],
    ] as const) {
      const l = await createLaunch(
        `decay${launchIsToken0 ? 0 : 1}`,
        quote,
        launchIsToken0,
        FROZEN,
        quote.decimals as 6 | 18,
      );
      await provider.send('evm_setNextBlockTimestamp', [l.tradingStart + 3600]);
      await provider.send('evm_mine', []);
      const quoteIn = 10n ** BigInt(quote.decimals);
      const buy = await trade(
        'decay buyExactIn',
        l,
        SwapSide.SELL,
        true,
        quoteIn,
      );
      await expectExact(buy, SwapSide.SELL, quoteIn);
      expect(buy.quote.feeAmount).toBeGreaterThan(0n);
      const out = 10n ** 23n;
      const buyOut = await trade(
        'decay buyExactOut',
        l,
        SwapSide.BUY,
        true,
        out,
      );
      await expectExact(buyOut, SwapSide.BUY, out);
      const sell = await trade(
        'decay sellExactIn',
        l,
        SwapSide.SELL,
        false,
        out,
      );
      await expectExact(sell, SwapSide.SELL, out);
    }
  });

  it('high creator fees: 99% buys and sells match, a 100% buy nets zero', async () => {
    const high = MAX_FEE - MAX_FEE / 100n;
    const l = await createLaunch(
      'highfee',
      weth,
      false,
      { decayRateX32: 0n, initialFee: high, finalFee: high },
      18,
    );
    const buy = await trade('99% fee buyExactIn', l, SwapSide.SELL, true, E18);
    await expectExact(buy, SwapSide.SELL, E18);
    expect(buy.quote.feeAmount).toBeGreaterThan(buy.quoted * 98n);
    // exact output grosses the input up by 100x
    const out = 10n ** 21n;
    const buyOut = await trade(
      '99% fee buyExactOut',
      l,
      SwapSide.BUY,
      true,
      out,
    );
    await expectExact(buyOut, SwapSide.BUY, out);
    expect(buyOut.quote.feeAmount).toBeGreaterThan(buyOut.quoted / 2n);
    const sell = await trade(
      '99% fee sellExactIn',
      l,
      SwapSide.SELL,
      false,
      buy.quoted,
    );
    await expectExact(sell, SwapSide.SELL, buy.quoted);
    expect(sell.quote.feeAmount).toBeGreaterThan(sell.quoted * 98n);

    // The maximum fee, just under 100%: an exact-output buy still executes
    // at the quoted input, and a small exact-input buy nets nothing.
    const max = await createLaunch(
      'maxfee',
      weth,
      true,
      { decayRateX32: 0n, initialFee: MAX_FEE, finalFee: MAX_FEE },
      18,
    );
    const tiny = 10n ** 6n;
    const maxOut = await trade(
      'max fee buyExactOut',
      max,
      SwapSide.BUY,
      true,
      tiny,
    );
    await expectExact(maxOut, SwapSide.BUY, tiny);
    const dust = await price(max, weth, max.launch, SwapSide.SELL, 1000n);
    expect(dust.prices).toHaveLength(1);
    expect(dust.prices![0].prices[0]).toBe(0n);
    expect(dust.quote.feeAmount).toBeGreaterThan(0n);
  });

  it('partial fills are not priced and revert on execution', async () => {
    const l = await createLaunch('partial', weth, false, FROZEN, 18);
    // more launch tokens than are installed
    const tooMany = await price(l, weth, l.launch, SwapSide.BUY, SUPPLY);
    expect(tooMany.prices).toEqual([]);
    expect(tooMany.quote.consumedAmount).not.toBe(-SUPPLY);
    // selling into a launch nobody has bought from has no quote reserve
    const noBid = await price(l, l.launch, weth, SwapSide.SELL, E18);
    expect(noBid.prices).toEqual([]);

    // A route built for a full fill, executed with an input larger than the
    // remaining range can absorb, reverts and leaves balances untouched.
    const { routerErrors } = await trade(
      'partial buyExactIn',
      l,
      SwapSide.SELL,
      true,
      E18,
      { insertAmount: 20000n * E18, expectRevert: true },
    );
    expect(routerErrors.length).toBeGreaterThan(0);
  });

  it('uses the amount Augustus inserts at execution time', async () => {
    const l = await createLaunch('inserted', weth, true, FROZEN, 18);
    const inserted = (E18 * 101n) / 100n;
    const r = await trade('inserted buyExactIn', l, SwapSide.SELL, true, E18, {
      insertAmount: inserted,
    });
    expect(r.executed.specified).toBe(inserted);
    expect(r.paid).toBe(inserted);
    expect(r.executed.calculated > r.quoted).toBe(true);
    // Augustus keeps the surplus over the quote; the user gets the quote
    expect(r.received).toBeGreaterThanOrEqual(r.quoted - 1n);
  });

  // Augustus's executors append the native placeholder address to call data
  // that does not contain it, and the Yul router rejects trailing bytes, so
  // native-quote launches are not priced. The router itself executes the
  // frozen native vectors exactly.
  it('native ETH quote: not priced; the router executes the frozen vectors', async () => {
    const l = await createLaunch('native', eth, false, FROZEN, 18);
    expect(l.key.token0).toBe(0n);
    for (const [src, dest, side] of [
      [eth, l.launch, SwapSide.SELL],
      [eth, l.launch, SwapSide.BUY],
    ] as const) {
      const p = await price(l, src, dest, side, E18);
      expect(p.prices).toEqual([]);
    }
    // keep the clock at the trading start for the vectors
    await provider.send('evm_setNextBlockTimestamp', [l.tradingStart]);
    await send({
      to: l.launch.address,
      data: erc20Iface.encodeFunctionData('approve', [
        YUL_ROUTER_ADDRESS,
        BigNumber.from(2).pow(255),
      ]),
    });

    const launchToken = BigInt(l.launch.address);
    const pool = poolManager.poolsByString.get(l.key.stringId)!;
    const direct = async (
      specifiedToken: bigint,
      calculatedToken: bigint,
      specifiedAmount: bigint,
      value: bigint,
    ) => {
      const blockNumber = await provider.getBlockNumber();
      await pool.updateState(blockNumber);
      const quote = pool.quote(specifiedAmount, specifiedToken, blockNumber);
      await provider.send('evm_setNextBlockTimestamp', [l.tradingStart]);
      const { hash, receipt } = await send({
        to: YUL_ROUTER_ADDRESS,
        data: encodeForwardedSwapRoute({
          specifiedToken,
          calculatedToken,
          specifiedAmount,
          calculatedAmountThreshold: specifiedAmount < 0n ? MIN_INT128 : 0n,
          recipient: USER,
          forwardee: BigInt(ZERO_SEED_LAUNCH_ADDRESS),
          poolKey: l.key.toAbi(),
          skipAhead: 0,
          allowPartial: false,
        }),
        value: value.toString(),
      });
      expect(receipt.status).toBe(1);
      const trace: CallFrame = await provider.send('debug_traceTransaction', [
        hash,
        { tracer: 'callTracer' },
      ]);
      const words = trace.output!.slice(2).match(/.{64}/g)!;
      const calculated = BigNumber.from(`0x${words[3]}`)
        .fromTwos(256)
        .toBigInt();
      const entry = {
        name: `native direct ${specifiedAmount < 0n ? 'out' : 'in'}`,
        launch: l.name,
        timestamp: (await provider.getBlock(receipt.blockNumber)).timestamp,
        specifiedAmount: specifiedAmount.toString(),
        quoted: quote.calculatedAmount.toString(),
        routerCalculated: calculated.toString(),
      };
      report.push(entry);
      console.log(JSON.stringify(entry));
      expect(entry.timestamp).toBe(l.tradingStart);
      return { quoted: quote.calculatedAmount, calculated };
    };

    // t1 18/18 vectors: native ETH is token0
    const buyIn = await direct(0n, launchToken, E18, E18);
    expect(buyIn.quoted).toBe(932986871256060603067126n);
    expect(buyIn.calculated).toBe(buyIn.quoted);
    const buyOut = await direct(
      launchToken,
      0n,
      -932986871256060603067126n,
      2n * E18,
    );
    expect(buyOut.quoted).toBe(1001724835881546317n);
    expect(-buyOut.calculated).toBe(buyOut.quoted);
    const sell = await direct(launchToken, 0n, 932986871256060603067126n, 0n);
    expect(sell.quoted).toBe(904056664383095550n);
    expect(sell.calculated).toBe(sell.quoted);
  });
});
