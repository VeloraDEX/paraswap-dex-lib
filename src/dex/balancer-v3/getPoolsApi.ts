import axios from 'axios';
import {
  apiUrl,
  BalancerV3Config,
  disabledPoolIds,
  SUPPORTED_POOLS,
} from './config';
import { CommonImmutablePoolState, ImmutablePoolStateMap } from './types';
import { parseUnits } from 'ethers/lib/utils';
import { HooksConfigMap } from './hooks/balancer-hook-event-subscriber';
import { getUniqueHookNames } from './utils';
import { GyroECLPImmutableString } from './gyroECLPPool';
import { ReClammApiName } from './reClammPool';

const API_TIMEOUT_MS = 30_000;
// Pools below this TVL are mostly spam (e.g. ~1.5k empty GyroE pools on mainnet)
// and only add on-chain refresh cost.
const MIN_TVL_USD = 100;

interface PoolToken {
  address: string;
  index: number;
  weight: string | null;
  canUseBufferForSwaps: boolean | null;
  underlyingToken: {
    address: string;
  } | null;
}

export type ApiPool = {
  id: string;
  type: string;
  version: number;
  poolTokens: PoolToken[];
  hook: {
    address: string;
  } | null;
  dynamicData: {
    totalLiquidity: string;
  };
} & GyroECLPImmutableString;

interface QueryResponse {
  data: {
    aggregatorPools: ApiPool[];
  };
  errors?: unknown[];
}

function createQuery(
  networkId: number,
  poolTypes: SUPPORTED_POOLS[],
  hooks: string,
  timestamp?: number,
  dexKey: string = 'BalancerV3',
): string {
  const poolTypesString = poolTypes.map(type => `${type}`).join(', ');
  const networkString = BalancerV3Config[dexKey][networkId].apiNetworkName;

  // Build the where clause conditionally
  const whereClause = {
    chainIn: networkString,
    protocolVersionIn: 3,
    poolTypeIn: `[${poolTypesString}]`,
    ...(timestamp && { createTime: `{lt: ${timestamp}}` }),
    ...(hooks && { includeHooks: `[${hooks}]` }),
  };

  // Convert where clause to string, filtering out undefined values
  const whereString = Object.entries(whereClause)
    .map(([key, value]) => `${key}: ${value}`)
    .join(', ');
  return `
    query MyQuery {
      aggregatorPools(
        where: {${whereString}}
      ) {
        id
        type
        version
        poolTokens {
          address
          index
          weight
          canUseBufferForSwaps
          underlyingToken {
            address
          }
        }
        hook {
          address
        }
        dynamicData {
          totalLiquidity
        }
        alpha
        beta
        c
        s
        lambda
        tauAlphaX
        tauAlphaY
        tauBetaX
        tauBetaY
        u
        v
        w
        z
        dSq
      }
    }
  `;
}

function toImmutablePoolStateMap(
  pools: ApiPool[],
  hooksConfigMap: HooksConfigMap,
): ImmutablePoolStateMap {
  return (
    pools
      // First filter out pools with hooks that aren't in hooksMap
      .filter(
        pool =>
          !pool.hook ||
          pool.type === ReClammApiName || // In reClamm the pool is also its own hook. We don't track hook state as its not needed for pricing
          pool.hook.address.toLowerCase() in hooksConfigMap,
      )
      // Filter out ReClamm pools that don't have version 1 or 2
      .filter(
        pool =>
          pool.type !== ReClammApiName ||
          pool.version === 1 ||
          pool.version === 2,
      )
      .reduce((map, pool) => {
        // Set poolType to RECLAMM_V2 for version 2 ReClamm pools
        const poolType =
          pool.type === ReClammApiName && pool.version === 2
            ? 'RECLAMM_V2'
            : pool.type;

        // Sort pool tokens by index in ascending order
        const sortedPoolTokens = [...pool.poolTokens].sort(
          (a, b) => a.index - b.index,
        );

        const immutablePoolState: CommonImmutablePoolState = {
          poolAddress: pool.id,
          version: pool.version,
          tokens: sortedPoolTokens.map(t => t.address),
          tokensUnderlying: sortedPoolTokens.map(t =>
            t.underlyingToken && t.canUseBufferForSwaps
              ? t.underlyingToken.address
              : null,
          ),
          weights: sortedPoolTokens.map(t => scaleOrDefault(t.weight, 18, 0n)),
          poolType: poolType,
          hookAddress: getHookAddress(pool.hook, poolType),
          hookType: getHookType(pool.hook, poolType, hooksConfigMap),
          supportsUnbalancedLiquidity: true, // can default to true as only required for add/remove maths which we don't use
          // GyroECLP
          // Parameters to configure the E-CLP pool, with 18 decimals
          paramsAlpha: scaleOrDefault(pool.alpha, 18, 0n),
          paramsBeta: scaleOrDefault(pool.beta, 18, 0n),
          paramsC: scaleOrDefault(pool.c, 18, 0n),
          paramsS: scaleOrDefault(pool.s, 18, 0n),
          paramsLambda: scaleOrDefault(pool.lambda, 18, 0n),
          // Parameters calculated off-chain based on eclpParams. 38 decimals for higher precision
          tauAlphaX: scaleOrDefault(pool.tauAlphaX, 38, 0n),
          tauAlphaY: scaleOrDefault(pool.tauAlphaY, 38, 0n),
          tauBetaX: scaleOrDefault(pool.tauBetaX, 38, 0n),
          tauBetaY: scaleOrDefault(pool.tauBetaY, 38, 0n),
          u: scaleOrDefault(pool.u, 38, 0n),
          v: scaleOrDefault(pool.v, 38, 0n),
          w: scaleOrDefault(pool.w, 38, 0n),
          z: scaleOrDefault(pool.z, 38, 0n),
          dSq: scaleOrDefault(pool.dSq, 38, 0n),
        };
        map[pool.id] = immutablePoolState;
        return map;
      }, {} as ImmutablePoolStateMap)
  );
}

function scaleOrDefault(
  original: string | null,
  decimals: number,
  defaultValue: bigint,
): bigint {
  return original ? parseUnits(original, decimals).toBigInt() : defaultValue;
}

function getHookType(
  hook: {
    address: string;
  } | null,
  poolType: string,
  hooksConfigMap: HooksConfigMap,
) {
  if (!hook) return undefined;
  else if (poolType === ReClammApiName || poolType === 'RECLAMM_V2')
    return undefined; // The hook is not used for pricing so we just treat as non-existent
  else {
    const configs = hooksConfigMap[hook.address.toLowerCase()];
    // Return the type from the first config (all configs for same hook address should have same type)
    return configs && configs.length > 0 ? configs[0].type : undefined;
  }
}

function getHookAddress(
  hook: {
    address: string;
  } | null,
  poolType: string,
) {
  if (!hook) return undefined;
  else if (poolType === ReClammApiName || poolType === 'RECLAMM_V2')
    return undefined; // The hook is not used for pricing so we just treat as non-existent
  else return hook.address.toLowerCase();
}

// Raw API response, before any local filtering. Kept as-is so it can be cached
// and re-parsed once the API is no longer available.
export async function fetchApiPools(
  network: number,
  hooksConfigMap: HooksConfigMap,
  timestamp?: number,
  dexKey: string = 'BalancerV3',
): Promise<ApiPool[]> {
  const config = BalancerV3Config[dexKey][network];
  const supportedPools =
    config.supportedPools ?? Object.values(SUPPORTED_POOLS);
  const includeReClamm = supportedPools.includes(SUPPORTED_POOLS.RECLAMM);
  const query = createQuery(
    network,
    supportedPools,
    getUniqueHookNames(hooksConfigMap, includeReClamm),
    timestamp,
    dexKey,
  );
  const response = await axios.post<QueryResponse>(
    config.apiUrl ?? apiUrl,
    {
      query,
    },
    {
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: API_TIMEOUT_MS,
    },
  );

  if (response.data?.errors?.length) {
    throw new Error(
      `${dexKey} API returned errors for network ${network}: ${JSON.stringify(
        response.data.errors,
      )}`,
    );
  }

  const pools = response.data?.data?.aggregatorPools;
  if (!pools?.length) {
    throw new Error(`${dexKey} API returned no pools for network ${network}`);
  }
  return pools;
}

export function parseApiPools(
  network: number,
  pools: ApiPool[],
  hooksConfigMap: HooksConfigMap,
  dexKey: string = 'BalancerV3',
): ImmutablePoolStateMap {
  const disabled = disabledPoolIds[dexKey]?.[network] ?? [];
  return toImmutablePoolStateMap(
    pools.filter(
      pool =>
        !disabled.includes(pool.id.toLowerCase()) &&
        Number(pool.dynamicData.totalLiquidity) >= MIN_TVL_USD,
    ),
    hooksConfigMap,
  );
}

// Any data from API will be immutable. Mutable data such as balances, etc will be fetched via onchain/event state.
export async function getPoolsApi(
  network: number,
  hooksConfigMap: HooksConfigMap,
  timestamp?: number,
  dexKey: string = 'BalancerV3',
): Promise<ImmutablePoolStateMap> {
  const pools = await fetchApiPools(network, hooksConfigMap, timestamp, dexKey);
  return parseApiPools(network, pools, hooksConfigMap, dexKey);
}
