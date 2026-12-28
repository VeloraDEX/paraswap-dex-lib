import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { hexConcat, hexDataSlice, hexValue } from '@ethersproject/bytes';
import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { getLogger } from 'log4js';
import Web3 from 'web3';
import { AbiItem } from 'web3-utils';
import multicallAbi from '../../abi/multi-v2.json';
import { ETHER_ADDRESS, Network, SwapSide } from '../../constants';
import { IDexHelper } from '../../dex-helper';
import { MultiWrapper } from '../../lib/multi-wrapper';
import { DexExchangeParam } from '../../types';
import { AegisInk } from './aegis-ink';

const RPC_URL = process.env.HTTP_PROVIDER_57073;
const describeLive = RPC_URL ? describe : describe.skip;
const BLOCK = 63_440_097;
const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11';
const WETH = '0x4200000000000000000000000000000000000006';
const CALLER = '0x000000000000000000000000000000000000beef';
const router = new Interface([
  'function execute(bytes commands, bytes[] inputs)',
]);

const fixtures = [
  {
    name: 'canonical USDC to USDG',
    dexKey: 'AegisUniswapV4',
    poolId:
      '0xf58608d5185583091b9724b7fd77a5b64b64ff84d9b69367b7edebf3bf07eb06',
    src: { address: '0x2d270e6886d130d724215a266106e6832161eaed', decimals: 6 },
    dest: {
      address: '0xe343167631d89b6ffc58b88d6b7fb0228795491d',
      decimals: 6,
    },
    router: '0x112908dac86e20e7241b0927479ea3bf935d1fa0',
    // USDC's balance slot for this Router, discovered with eth_createAccessList.
    prefundedBalanceSlot:
      '0xb0338849e71b2501d00e8adcd0ff5540a1e48ace50f85cec7e6659b6cf38697e',
    sell: { size: 100_000_000n, quote: 99_977_108n },
    buy: { size: 100_000_000n, quote: 100_022_898n },
    perHopFloor: false,
  },
  {
    name: 'Calamari ETH to wAAPLx',
    dexKey: 'AegisCalamari',
    poolId:
      '0x9a200a7cee225100c1365a0da330a976f3977c1606f6bdbf8c2411f4aae061bc',
    src: { address: ETHER_ADDRESS, decimals: 18 },
    dest: {
      address: '0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f',
      decimals: 18,
    },
    router: '0x88b60d8d91457c297d50f3739481db10c9097e5c',
    sell: { size: 1_000_000_000_000_000n, quote: 4_246_866_308_199_746n },
    buy: { size: 10_000_000_000_000_000n, quote: 2_354_685_437_855_900n },
    perHopFloor: true,
  },
  {
    name: 'Calamari wAAPLx to ETH',
    dexKey: 'AegisCalamari',
    poolId:
      '0x9a200a7cee225100c1365a0da330a976f3977c1606f6bdbf8c2411f4aae061bc',
    src: {
      address: '0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f',
      decimals: 18,
    },
    dest: { address: ETHER_ADDRESS, decimals: 18 },
    router: '0x88b60d8d91457c297d50f3739481db10c9097e5c',
    // wAAPLx's balance slot for this Router, from eth_createAccessList.
    prefundedBalanceSlot:
      '0x66629cb0d4a31fe94372cca0f83d86f233d342cc2bfdb5b3c20cd5789b01cafc',
    sell: { size: 10_000_000_000_000_000n, quote: 2_335_867_165_280_044n },
    buy: { size: 1_000_000_000_000_000n, quote: 4_281_031_669_874_584n },
    perHopFloor: true,
  },
];

function createDexHelper(rpcUrl: string): IDexHelper {
  const web3Provider = new Web3(rpcUrl);
  const multicall = new web3Provider.eth.Contract(
    multicallAbi as AbiItem[],
    MULTICALL,
  );
  return {
    config: {
      data: { network: Network.INK, wrappedNativeTokenAddress: WETH },
    },
    web3Provider,
    httpRequest: {
      async get<T>(url: string, timeoutMs: number): Promise<T> {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(
            'Aegis market catalog failed with HTTP ' + response.status,
          );
        }
        return (await response.json()) as T;
      },
    },
    multiWrapper: new MultiWrapper(multicall, getLogger('AegisInkE2E')),
  } as unknown as IDexHelper;
}

function simulateSwap(
  provider: StaticJsonRpcProvider,
  exchange: DexExchangeParam,
  fixture: (typeof fixtures)[number],
  amountIn: bigint,
): Promise<string> {
  const overrides = fixture.prefundedBalanceSlot
    ? {
        [fixture.src.address]: {
          // Augustus transfers ERC-20 input to the Router before calling it.
          stateDiff: {
            [fixture.prefundedBalanceSlot]: defaultAbiCoder.encode(
              ['uint256'],
              [amountIn],
            ),
          },
        },
      }
    : { [CALLER]: { balance: hexValue(amountIn) } };
  return provider.send('eth_call', [
    {
      from: CALLER,
      to: exchange.targetExchange,
      data: exchange.exchangeData,
      value: fixture.prefundedBalanceSlot ? '0x0' : hexValue(amountIn),
    },
    hexValue(BLOCK),
    overrides,
  ]);
}

function changeSellFloor(
  exchange: DexExchangeParam,
  floor: bigint,
  perHopFloor: boolean,
): DexExchangeParam {
  // Augustus enforces SELL slippage. Set just the Router's minimum here
  // to check the quoted amount without deploying Augustus.
  const [commands, inputs] = router.decodeFunctionData(
    'execute(bytes,bytes[])',
    exchange.exchangeData,
  );
  const [actions, actionParams] = defaultAbiCoder.decode(
    ['bytes', 'bytes[]'],
    inputs[0],
  );
  const singleSwapType = perHopFloor
    ? 'tuple((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)'
    : 'tuple((address,address,uint24,int24,address),bool,uint128,uint128,bytes)';
  const [values] = defaultAbiCoder.decode([singleSwapType], actionParams[0]);
  const swap = Array.from(values);
  swap[3] = floor;
  const firstAction = defaultAbiCoder.encode([singleSwapType], [swap]);
  return {
    ...exchange,
    exchangeData: router.encodeFunctionData('execute(bytes,bytes[])', [
      commands,
      [
        defaultAbiCoder.encode(
          ['bytes', 'bytes[]'],
          [actions, [firstAction, ...actionParams.slice(1)]],
        ),
        ...inputs.slice(1),
      ],
    ]),
  };
}

function changeBuyCap(
  exchange: DexExchangeParam,
  position: number,
  cap: bigint,
): DexExchangeParam {
  // Apply the same amount-word override used by the Augustus executor.
  return {
    ...exchange,
    exchangeData: hexConcat([
      hexDataSlice(exchange.exchangeData, 0, position),
      defaultAbiCoder.encode(['uint256'], [cap]),
      hexDataSlice(exchange.exchangeData, position + 32),
    ]),
  };
}

describeLive('Aegis Ink live quoting and Router simulation', () => {
  let provider: StaticJsonRpcProvider;
  let helper: IDexHelper;

  beforeAll(() => {
    if (!RPC_URL)
      throw new Error('Set HTTP_PROVIDER_57073 to an Ink archive RPC');
    provider = new StaticJsonRpcProvider(RPC_URL, Network.INK);
    helper = createDexHelper(RPC_URL);
  });

  describe.each(fixtures)('$name', fixture => {
    test.each([SwapSide.SELL, SwapSide.BUY])(
      '%s quotes the named pool and simulates its encoded swap',
      async side => {
        const sell = side === SwapSide.SELL;
        const expected = sell ? fixture.sell : fixture.buy;
        const dex = new AegisInk(Network.INK, fixture.dexKey, helper);
        const poolIdentifier =
          fixture.dexKey.toLowerCase() + '_' + fixture.poolId;

        await expect(
          dex.getPoolIdentifiers(fixture.src, fixture.dest, side, BLOCK),
        ).resolves.toContain(poolIdentifier);

        const prices = await dex.getPricesVolume(
          fixture.src,
          fixture.dest,
          [0n, expected.size],
          side,
          BLOCK,
          [poolIdentifier],
        );
        expect(prices).toHaveLength(1);
        const price = prices?.[0];
        if (!price) throw new Error('Expected an Aegis quote');
        expect(price.prices).toEqual([0n, expected.quote]);
        expect(price.data.path[0].pool.id).toBe(fixture.poolId);

        const amountIn = sell ? expected.size : expected.quote;
        const amountOut = sell ? expected.quote : expected.size;
        const fundedAmount = sell ? amountIn : amountIn + amountIn / 100n;
        const exchange = dex.getDexParam(
          fixture.src.address,
          fixture.dest.address,
          fundedAmount.toString(),
          amountOut.toString(),
          CALLER,
          price.data,
          side,
        );
        expect(exchange.targetExchange).toBe(fixture.router);
        expect(exchange.transferSrcTokenBeforeSwap).toBe(
          fixture.prefundedBalanceSlot ? fixture.router : undefined,
        );
        const { insertFromAmountPos, insertToAmountPos } = exchange;
        if (insertFromAmountPos === undefined) {
          throw new Error('Expected an executor source amount offset');
        }
        expect(
          BigInt(
            hexDataSlice(
              exchange.exchangeData,
              insertFromAmountPos,
              insertFromAmountPos + 32,
            ),
          ),
        ).toBe(fundedAmount);
        if (!sell) {
          if (insertToAmountPos === undefined) {
            throw new Error('Expected an executor destination amount offset');
          }
          expect(
            BigInt(
              hexDataSlice(
                exchange.exchangeData,
                insertToAmountPos,
                insertToAmountPos + 32,
              ),
            ),
          ).toBe(amountOut);
        }

        await expect(
          simulateSwap(provider, exchange, fixture, fundedAmount),
        ).resolves.toBe('0x');

        const bounded = sell
          ? changeSellFloor(exchange, amountOut, fixture.perHopFloor)
          : changeBuyCap(exchange, insertFromAmountPos, amountIn);
        await expect(
          simulateSwap(provider, bounded, fixture, fundedAmount),
        ).resolves.toBe('0x');

        const tooTight = sell
          ? changeSellFloor(exchange, amountOut + 1n, fixture.perHopFloor)
          : changeBuyCap(exchange, insertFromAmountPos, amountIn - 1n);
        await expect(
          simulateSwap(provider, tooTight, fixture, fundedAmount),
        ).rejects.toThrow(/revert/i);
      },
    );
  });
});
