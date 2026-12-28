import { BalancerV3Config } from './../config';
import { HooksConfigMap, HookConfig } from './balancer-hook-event-subscriber';

export function loadHooksConfig(
  network: number,
  dexKey: string = 'BalancerV3',
): HooksConfigMap {
  const hooks = BalancerV3Config[dexKey][network].hooks;

  if (!hooks) return {};

  // Group hooks by hookAddress to support multiple factories with the same hook address
  const grouped = hooks.reduce((acc, hook) => {
    const key = hook.hookAddress.toLowerCase();
    if (!acc[key]) {
      acc[key] = [];
    }
    acc[key].push(hook);
    return acc;
  }, {} as Record<string, HookConfig[]>);

  return grouped;
}
