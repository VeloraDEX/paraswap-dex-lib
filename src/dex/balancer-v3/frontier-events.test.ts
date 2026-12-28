// npx jest src/dex/balancer-v3/frontier-events.test.ts
/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import _ from 'lodash';
import { BalancerV3EventPool } from './balancer-v3-pool';
import { Network } from '../../constants';
import { Address } from '../../types';
import { DummyDexHelper } from '../../dex-helper/index';
import { testEventSubscriber } from '../../../tests/utils-events';
import { PoolStateMap } from './types';
import { BalancerV3Config } from './config';

jest.setTimeout(50 * 1000);

async function fetchPoolState(
  eventPools: BalancerV3EventPool,
  blockNumber: number,
  poolAddress: string,
): Promise<PoolStateMap> {
  const pools = await eventPools.generateState(blockNumber);
  return Object.entries(_.cloneDeep(pools) as PoolStateMap)
    .filter(([address]) => address.toLowerCase() === poolAddress.toLowerCase())
    .reduce((acc, [address, pool]) => {
      acc[address] = pool;
      return acc;
    }, {} as PoolStateMap);
}

describe('Frontier EventPool', () => {
  const dexKey = 'Frontier';

  describe('Mainnet', () => {
    const network = Network.MAINNET;
    const vaultAddress = BalancerV3Config.Frontier[network].vaultAddress;

    const eventsToTest: Record<
      Address,
      { poolAddress: string; blocks: Record<string, number[]> }
    > = {
      // Weighted WETH/ALCX pool
      '0x16b14c92bc1926d64a5ded68528a5135e4c00d23': {
        poolAddress: '0x16b14c92bc1926d64a5ded68528a5135e4c00d23',
        blocks: {
          Swap: [26579624],
        },
      },
      // Weighted PRL/WETH pool
      '0xbf596e932c2476165264b211ef8d6f4574a9a1a6': {
        poolAddress: '0xbf596e932c2476165264b211ef8d6f4574a9a1a6',
        blocks: {
          LiquidityAdded: [26577686],
        },
      },
    };

    Object.values(eventsToTest).forEach(({ poolAddress, blocks }) => {
      Object.entries(blocks).forEach(([eventName, blockNumbers]) => {
        describe(eventName, () => {
          blockNumbers.forEach(blockNumber => {
            it(`State after ${eventName} on ${poolAddress} at block ${blockNumber}`, async () => {
              const dexHelper = new DummyDexHelper(network);
              const logger = dexHelper.getLogger(dexKey);
              const eventPools = new BalancerV3EventPool(
                dexKey,
                network,
                dexHelper,
                logger,
              );
              await testEventSubscriber(
                eventPools,
                [vaultAddress],
                (_blockNumber: number) =>
                  fetchPoolState(eventPools, _blockNumber, poolAddress),
                blockNumber,
                `${dexKey}_${poolAddress}`,
                dexHelper.provider,
              );
            });
          });
        });
      });
    });
  });
});
