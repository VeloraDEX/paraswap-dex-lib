import 'dotenv/config';
import { Interface } from '@ethersproject/abi';
import { DummyDexHelper } from '../../dex-helper';
import { Network } from '../../constants';
import { testEventSubscriber } from '../../../tests/utils-events';
import ABI from '../../abi/oswap/multi-asset.abi.json';
import { OSwapConfig } from './config';
import { OSwapMultiAssetPool } from './oswap-multi-asset-pool';

jest.setTimeout(120000);

describe('OSwap multi-asset event replay', () => {
  const helper = new DummyDexHelper(Network.MAINNET);
  const iface = new Interface(ABI);
  const pools = OSwapConfig.OSwap[Network.MAINNET].pools.filter(
    p => p.multiAsset,
  );
  const eventBlocks = new Map<string, number>();

  beforeAll(async () => {
    const latest = await helper.provider.getBlockNumber();
    for (const address of new Set(pools.map(p => p.address))) {
      const logs = await helper.provider.getLogs({
        address,
        topics: [iface.getEventTopic('TraderateChanged')],
        fromBlock: latest - 10000,
        toBlock: latest,
      });
      expect(logs.length).toBeGreaterThan(0);
      eventBlocks.set(address, logs[logs.length - 1].blockNumber);
    }
  });

  for (const pool of pools) {
    it(`replays a per-asset price event and refreshes shared liquidity for ${pool.id}`, async () => {
      const subscriber = new OSwapMultiAssetPool(
        'OSwap',
        pool,
        Network.MAINNET,
        helper,
        helper.getLogger('OSwap'),
      );
      await testEventSubscriber(
        subscriber,
        subscriber.addressesSubscribed,
        block => subscriber.generateState(block),
        eventBlocks.get(pool.address)!,
        pool.id,
        helper.provider,
      );
    });
  }
});
