import { Interface, Result } from '@ethersproject/abi';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { extractSuccessAndValue } from '../../lib/decoders';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { Address } from '../../types';
import RouterABI from './abi/baibai-router-v2.json';
import VaultABI from './abi/prop-vault.json';
import { PairState, Pool, TokenState } from './types';

const routerInterface = new Interface(RouterABI);
export const vaultInterface = new Interface(VaultABI);

function call<T>(
  iface: Interface,
  target: Address,
  method: string,
  decode: (result: Result) => T,
  args: readonly unknown[] = [],
): MultiCallParams<T | null> {
  return {
    target,
    callData: iface.encodeFunctionData(method, args),
    decodeFunction: result => {
      const [success, data] = extractSuccessAndValue(result);
      return success && data !== '0x'
        ? decode(iface.decodeFunctionResult(method, data))
        : null;
    },
  };
}

const address = (value: string) => value.toLowerCase();
const addresses = ([values]: Result) => (values as string[]).map(address);

export async function discoverPools(
  dexHelper: IDexHelper,
  dexKey: string,
  router: Address,
  bases: Address[],
  block: number,
): Promise<Pool[]> {
  // Prefer dynamic discovery via router.routedBases() (governance-curated,
  // factory-approved vaults only); fall back to configured bases if needed.
  const [routed] = await dexHelper.multiWrapper.tryAggregate(
    false,
    [call(routerInterface, router, 'routedBases', addresses)],
    block,
    undefined,
    false,
  );
  const candidateBases =
    routed.success && routed.returnData
      ? [...new Set(routed.returnData)]
      : [...new Set(bases.map(address))];
  if (candidateBases.length === 0) return [];

  // Before the V2 upgrade the router does not expose vaultsFor.
  const vaultsByBase = await dexHelper.multiWrapper.tryAggregate(
    false,
    candidateBases.map(base =>
      call(routerInterface, router, 'vaultsFor', addresses, [base]),
    ),
    block,
    undefined,
    false,
  );
  const basesByVault = new Map<Address, Address[]>();
  vaultsByBase.forEach(({ success, returnData }, i) => {
    if (!success || !returnData) return;
    for (const vault of new Set(returnData)) {
      if (BigInt(vault) === 0n)
        throw new Error('BaibaiV2 router returned a zero vault address');
      const vaultBases = basesByVault.get(vault) ?? [];
      vaultBases.push(candidateBases[i]);
      basesByVault.set(vault, vaultBases);
    }
  });
  const vaults = [...basesByVault.keys()];
  if (vaults.length === 0) return [];
  const quoteTokens = await dexHelper.multiWrapper.aggregate(
    vaults.map(vault =>
      call(vaultInterface, vault, 'QUOTE_TOKEN', ([value]) => address(value)),
    ),
    block,
  );
  return vaults.flatMap((vault, i) => {
    const quote = quoteTokens[i];
    if (!quote || BigInt(quote) === 0n)
      throw new Error(`BaibaiV2 vault ${vault} returned no quote token`);
    return basesByVault.get(vault)!.map(base => ({
      id: `${dexKey}_${vault}_${base}`.toLowerCase(),
      vault,
      base,
      quote,
    }));
  });
}

function decodeTokenState(state: Result): TokenState {
  return {
    cumAtoms: BigInt(state.cumAtoms),
    protocolFeesOwed: BigInt(state.protocolFeesOwed),
    bucketAvail: BigInt(state.bucketAvail),
    bucketCap: BigInt(state.bucketCap),
    refillRatePerSec: BigInt(state.refillRatePerSec),
    lastRefillTs: BigInt(state.lastRefillTs),
  };
}

function decodePairState([state]: Result): PairState {
  const c = state.config;
  return {
    config: {
      quoteStore: address(c.quoteStore),
      refSqrtX96: BigInt(c.refSqrtX96),
      refEpoch: BigInt(c.refEpoch),
      bandPpm: BigInt(c.bandPpm),
      offsetStepPpb: BigInt(c.offsetStepPpb),
      lot: BigInt(c.lot),
      ageStepPips: BigInt(c.ageStepPips),
      ageSlopePipsPerBlock: BigInt(c.ageSlopePipsPerBlock),
      protocolFeePips: BigInt(c.protocolFeePips),
      baseDecimals: Number(c.baseDecimals),
      quoteDecimals: Number(c.quoteDecimals),
      listed: c.listed,
      paused: c.paused,
      minCliffBlocks: BigInt(c.minCliffBlocks),
      maxAgeBlocks: BigInt(c.maxAgeBlocks),
      priorityTipFloorMwei: BigInt(c.priorityTipFloorMwei),
      priorityPipsPerMwei: BigInt(c.priorityPipsPerMwei),
      priorityCapPips: BigInt(c.priorityCapPips),
      pricer: address(c.pricer),
      pricerVersion: BigInt(c.pricerVersion),
    },
    baseState: decodeTokenState(state.baseState),
    quoteState: decodeTokenState(state.quoteState),
    word: BigInt(state.word),
    freeBaseBalance: BigInt(state.freeBaseBalance),
    freeQuoteBalance: BigInt(state.freeQuoteBalance),
    b20Paused: state.b20Paused,
  };
}

export async function fetchPoolState(
  dexHelper: IDexHelper,
  { vault, base }: Pool,
  callers: Address[],
  block: number,
): Promise<{
  state: PairState;
  minSurcharge: bigint;
  maxSurcharge: bigint;
} | null> {
  // getPairState reads QuoteStore with empty calldata and returns the same
  // refilled buckets and B20 checks used by swap. Read fees in the same block.
  const [pair, ...fees] = await dexHelper.multiWrapper.tryAggregate<
    PairState | bigint | null
  >(
    false,
    [
      call<PairState | bigint>(
        vaultInterface,
        vault,
        'getPairState',
        decodePairState,
        [base],
      ),
      ...callers.map(caller =>
        call<PairState | bigint>(
          vaultInterface,
          vault,
          'callerSurchargePips',
          ([value]) => BigInt(value),
          [caller, base],
        ),
      ),
    ],
    block,
  );
  if (!pair.success || !pair.returnData || typeof pair.returnData === 'bigint')
    return null;
  let minSurcharge: bigint | undefined;
  let maxSurcharge = 0n;
  for (const fee of fees) {
    if (!fee.success || typeof fee.returnData !== 'bigint') return null;
    const pips = fee.returnData;
    if (minSurcharge === undefined || pips < minSurcharge) minSurcharge = pips;
    if (pips > maxSurcharge) maxSurcharge = pips;
  }
  if (minSurcharge === undefined) return null;
  return { state: pair.returnData, minSurcharge, maxSurcharge };
}
