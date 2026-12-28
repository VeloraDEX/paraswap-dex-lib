/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { Interface, JsonFragment } from '@ethersproject/abi';
import { DeepReadonly } from 'ts-essentials';
import { Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { Address, BlockHeader, Token } from '../../types';
import { testEventSubscriber } from '../../../tests/utils-events';
import { Tokens } from '../../../tests/constants-e2e';
import LiquidityPoolABI from '../../abi/bolt-liquidity/LiquidityPool.json';
import SwapFeesABI from '../../abi/bolt-liquidity/SwapFees.json';
import { BoltLiquidity } from './bolt-liquidity';
import { BoltLiquidityConfig } from './config';
import { BoltLiquidityState, DexParams } from './types';

jest.setTimeout(50 * 1000);

// eventName -> blockNumbers
type EventMappings = Record<string, number[]>;

// The block each pool was deployed in, before which its getters fail. A pool
// missing here is read at every block
const deployedAt: Record<Address, number> = {
  '0x32933380e367ad1f7ec841e33e974ba562c84e8a': 527505089, // WETH
  '0x206954229ce14893d02be919bcd340fb8c2076b2': 527505150, // USDC
  '0xc0c25fff3d5777439f2f3da2f578325b92c8c544': 533858020, // USDT
  '0x888d091a965bc79a334fd8d7a7d3d31ffe805958': 533857057, // USDG
  '0x08b7a8361b339a0cdfda8cdd17ad80caf3f60391': 533856658, // WBTC
};

// The config to read the state at `blockNumber` with: the pools deployed by then
const configAt = (blockNumber: number): DexParams => {
  const config = BoltLiquidityConfig.BoltLiquidity[Network.ARBITRUM];
  return {
    ...config,
    pools: config.pools.filter(
      pool => (deployedAt[pool.toLowerCase()] ?? 0) <= blockNumber,
    ),
  };
};

describe('BoltLiquidity EventPool Arbitrum', function () {
  const dexKey = 'BoltLiquidity';
  const network = Network.ARBITRUM;
  const dexHelper = new DummyDexHelper(network);

  // Blocks where the events fired on Arbitrum, after block 533547361, where
  // SwapFees gets the fee config getters that generateState reads. One
  // subscriber follows the oracle, SwapFees and the pools, so each test
  // replays all their logs in the block
  const eventsToTest: EventMappings = {
    PoolFeeConfigAdded: [533547442, 533547500],
    QuoteTokenAdded: [533858224, 533858401, 533858573],
    ExposureUpdated: [533551546, 533551549, 533604954, 533609776],
    // A rebalance withdraws from and deposits into the WETH and USDC pools in
    // one block
    'Withdrawn, Deposited': [533550638, 533564303],
    // A swap also moves the pair's exposure in SwapFees
    'SwapExecuted, SwapExposureMoved': [533560724, 533563923],
    PriceUpdated: [533610012, 533610029],
  };

  Object.entries(eventsToTest).forEach(([eventName, blockNumbers]) => {
    describe(eventName, () => {
      blockNumbers.forEach(blockNumber => {
        it(`State after ${blockNumber}`, async function () {
          // The test reads the state of the block before as well
          const boltLiquidityPool = new BoltLiquidity(
            network,
            dexKey,
            dexHelper,
            configAt(blockNumber - 1),
          ).eventPool;
          await testEventSubscriber(
            boltLiquidityPool,
            boltLiquidityPool.addressesSubscribed,
            (_blockNumber: number) =>
              boltLiquidityPool.generateState(
                _blockNumber,
              ) as Promise<BoltLiquidityState>,
            blockNumber,
            dexKey,
            dexHelper.provider,
          );
        });
      });
    });
  });
});

// Synthetic logs on the state of a real block, for the changes that the blocks
// above don't cover
describe('BoltLiquidity synthetic logs', function () {
  const dexKey = 'BoltLiquidity';
  const network = Network.ARBITRUM;
  const dexHelper = new DummyDexHelper(network);
  const { USDC, USDT, WETH } = Tokens[network];
  const usdc = USDC.address.toLowerCase();
  const usdt = USDT.address.toLowerCase();
  const weth = WETH.address.toLowerCase();
  const wethPool = '0x32933380e367ad1f7ec841e33e974ba562c84e8a';
  const poolIface = new Interface(LiquidityPoolABI as JsonFragment[]);
  const swapFeesIface = new Interface(SwapFeesABI as JsonFragment[]);

  // The WETH and USDC pools each list one quote token, which has a fee config
  const blockNumber = 533610029;
  const amounts = [0n, 10n ** 6n, 10n ** 7n];
  // The WETH pool's fee config for USDC at that block, with `protocolRate`
  const feeConfig = (protocolRate: bigint) => [
    0n,
    protocolRate,
    [0n, 8n * 10n ** 14n, 10n ** 18n],
  ];

  let state: DeepReadonly<BoltLiquidityState>;
  let blockTimeMs: number;
  let boltLiquidity: BoltLiquidity;
  let nextBlock: number;

  beforeAll(async () => {
    state = await new BoltLiquidity(
      network,
      dexKey,
      dexHelper,
      configAt(blockNumber),
    ).eventPool.generateState(blockNumber);
    const { timestamp } = await dexHelper.provider.getBlock(blockNumber);
    blockTimeMs = timestamp * 1000;
  });

  beforeEach(() => {
    boltLiquidity = new BoltLiquidity(
      network,
      dexKey,
      dexHelper,
      configAt(blockNumber),
    );
    boltLiquidity.eventPool.setState(state, blockNumber);
    boltLiquidity.eventPool.isTracking = () => true;
    nextBlock = blockNumber + 1;
  });

  afterEach(() => jest.restoreAllMocks());

  const replay = async (
    address: Address,
    iface: Interface,
    event: string,
    args: unknown[],
  ) => {
    const { data, topics } = iface.encodeEventLog(iface.getEvent(event), args);
    const block = nextBlock++;
    await boltLiquidity.eventPool.update(
      [
        {
          address,
          data,
          topics,
          logIndex: 0,
          transactionIndex: 0,
          transactionHash: `0x${'11'.repeat(32)}`,
          blockHash: `0x${'22'.repeat(32)}`,
          blockNumber: block,
        },
      ],
      { [block]: { number: block } as BlockHeader },
    );
  };
  const swapFeesEvent = (event: string, args: unknown[]) =>
    replay(boltLiquidity.config.swapFees, swapFeesIface, event, args);
  const sellingPools = (src: Token) =>
    boltLiquidity.getPoolIdentifiers(src, WETH, SwapSide.SELL, blockNumber);
  const reserves = (pool: Address) =>
    boltLiquidity.getPoolReserves().find(entry => entry.address === pool)
      ?.reserves;
  const sellUsdc = () => {
    // The prices expire seconds after they are posted
    jest.spyOn(Date, 'now').mockReturnValue(blockTimeMs);
    return boltLiquidity.getPricesVolume(
      USDC,
      WETH,
      amounts,
      SwapSide.SELL,
      blockNumber,
    );
  };

  it('quotes a quote token only while it has a fee config', async () => {
    const warn = jest.spyOn(boltLiquidity.logger, 'warn');
    const wethPoolId = `${dexKey}_${wethPool}`.toLowerCase();

    await replay(wethPool, poolIface, 'QuoteTokenAdded', [usdt, wethPool, 0n]);
    expect(await sellingPools(USDT)).toEqual([]);
    expect(await sellingPools(USDC)).toEqual([wethPoolId]);
    expect(reserves(wethPool)).toEqual({
      [`${usdc}_${weth}`]: expect.any(String),
    });
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(usdt));

    await swapFeesEvent('PoolFeeConfigAdded', [
      wethPool,
      usdt,
      feeConfig(5n * 10n ** 13n),
    ]);
    expect(await sellingPools(USDT)).toEqual([wethPoolId]);
    expect(reserves(wethPool)).toEqual({
      [`${usdc}_${weth}`]: expect.any(String),
      [`${usdt}_${weth}`]: expect.any(String),
    });

    await swapFeesEvent('PoolFeeConfigRemoved', [wethPool, usdc]);
    expect(await sellingPools(USDC)).toEqual([]);
    expect(await sellingPools(USDT)).toEqual([wethPoolId]);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(usdc));
  });

  it('stops quoting a pool when its last fee config is removed', async () => {
    const warn = jest.spyOn(boltLiquidity.logger, 'warn');
    await swapFeesEvent('PoolFeeConfigRemoved', [wethPool, usdc]);
    expect(await sellingPools(USDC)).toEqual([]);
    expect(reserves(wethPool)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(wethPool));
  });

  it('stops quoting a pool that blacklists the router or follows other contracts', async () => {
    const { router, oracle, swapFees } = boltLiquidity.config;
    const other = '0x000000000000000000000000000000000000beef';
    const wethPoolId = `${dexKey}_${wethPool}`.toLowerCase();

    await replay(wethPool, poolIface, 'BlacklistAdded', [router]);
    expect(await sellingPools(USDC)).toEqual([]);
    expect(reserves(wethPool)).toBeUndefined();
    await replay(wethPool, poolIface, 'BlacklistRemoved', [router]);
    expect(await sellingPools(USDC)).toEqual([wethPoolId]);

    await replay(wethPool, poolIface, 'OracleUpdated', [oracle, other]);
    expect(await sellingPools(USDC)).toEqual([]);
    await replay(wethPool, poolIface, 'OracleUpdated', [other, oracle]);
    expect(await sellingPools(USDC)).toEqual([wethPoolId]);

    await replay(wethPool, poolIface, 'SwapFeesUpdated', [swapFees, other]);
    expect(await sellingPools(USDC)).toEqual([]);
    await replay(wethPool, poolIface, 'SwapFeesUpdated', [other, swapFees]);
    expect(await sellingPools(USDC)).toEqual([wethPoolId]);
  });

  it('stops quoting a quote token the pool removes', async () => {
    await replay(wethPool, poolIface, 'QuoteTokenRemoved', [
      usdc,
      wethPool,
      0n,
    ]);
    expect(await sellingPools(USDC)).toEqual([]);
    expect(reserves(wethPool)).toBeUndefined();
  });

  it('quotes with an updated fee config', async () => {
    const prices = async () => (await sellUsdc())![0].prices;

    const before = await prices();
    await swapFeesEvent('PoolFeeConfigUpdated', [
      wethPool,
      usdc,
      feeConfig(10n ** 16n),
    ]);
    const after = await prices();
    expect(after[1]).toBeLessThan(before[1]);
    expect(after[2]).toBeLessThan(before[2]);
  });

  it('quotes nothing for a pair whose exposure is removed', async () => {
    expect(await sellUsdc()).not.toBeNull();
    await swapFeesEvent('ExposureRemoved', [weth, usdc, 0n, 0n]);
    expect(await sellUsdc()).toBeNull();
  });

  it('reads the state again in a block with a proxy upgrade', async () => {
    // SwapFees was upgraded in this block, which dropped its fee configs
    // with no event but Upgraded. They were added back with the same values
    // in blocks 533547442 and 533547500, so `state` stands in for the one
    // before the upgrade.
    const upgradeBlock = 533547361;
    boltLiquidity = new BoltLiquidity(
      network,
      dexKey,
      dexHelper,
      configAt(upgradeBlock),
    );
    boltLiquidity.eventPool.setState(state, upgradeBlock - 1);
    boltLiquidity.eventPool.isTracking = () => true;
    nextBlock = upgradeBlock;
    const warn = jest.spyOn(boltLiquidity.logger, 'warn');

    await swapFeesEvent('Upgraded', [
      '0x28f81a6fa7788c67492ec32ab4cda76368ed4221',
    ]);
    expect(boltLiquidity.eventPool.getState(upgradeBlock)).toEqual(
      await boltLiquidity.eventPool.generateState(upgradeBlock),
    );
    for (const pool of boltLiquidity.config.pools) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(pool));
    }
  });
});
