// npx jest src/dex/balancer-v3/frontier-api.test.ts
/* eslint-disable no-console */
import { Network } from '../../constants';
import { getPoolsApi } from './getPoolsApi';
import { getTopPoolsApi } from './getTopPoolsApi';
import { loadHooksConfig } from './hooks/loadHooksConfig';

jest.setTimeout(30 * 1000);

describe('Frontier API Tests', () => {
  const dexKey = 'Frontier';

  for (const [label, network] of [
    ['Mainnet', Network.MAINNET],
    ['Base', Network.BASE],
  ] as const) {
    describe(label, () => {
      const hooksConfigMap = loadHooksConfig(network, dexKey);

      it('fetches pools via getPoolsApi and getTopPoolsApi', async () => {
        const pools = await getPoolsApi(
          network,
          hooksConfigMap,
          undefined,
          dexKey,
        );
        const poolAddresses = Object.keys(pools);
        expect(poolAddresses.length).toBeGreaterThan(0);

        const topPools = await getTopPoolsApi(
          network,
          poolAddresses,
          5,
          hooksConfigMap,
          dexKey,
        );
        expect(topPools.length).toBeGreaterThan(0);
        expect(topPools.length).toBeLessThanOrEqual(5);
      });
    });
  }
});
