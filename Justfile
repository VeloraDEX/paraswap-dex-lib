# Without a tag, the recipe takes evm-outpost's latest release; pass a tag for a
# specific one. The ABIs have to match the contracts deployed on Arbitrum, so
# pass the matching release when the latest one is ahead.

# Needs gh, signed in with access to phi-labs-ltd/evm-outpost, and jq.

# Rewrite src/abi/bolt-liquidity from an evm-outpost release, keeping what the integration uses
bolt-liquidity-abis $tag="":
    #!/usr/bin/env bash
    set -euo pipefail
    tag=${tag:-$(gh release view --repo phi-labs-ltd/evm-outpost --json tagName --jq .tagName)}
    echo "evm-outpost $tag"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    gh release download "$tag" --repo phi-labs-ltd/evm-outpost --dir "$tmp" \
        --pattern BoltRouter.json --pattern LiquidityPool.json \
        --pattern PriceOracle.json --pattern SwapFees.json
    trim() {
        local contract=$1
        shift
        jq --args '
            [.abi[] | select(.type == "function" or .type == "event")] as $abi
            | [$ARGS.positional[] | select(. as $n | [$abi[] | select(.name == $n)] | length != 1)] as $bad
            | if ($bad | length) > 0
              then error("not exactly one function or event named \($bad | join(", "))")
              else [$abi[] | select(.name | IN($ARGS.positional[]))]
              end' "$@" < "$tmp/$contract.json" > "$tmp/$contract.trimmed.json"
    }
    trim BoltRouter swapBuy
    trim LiquidityPool getBaseDeposited getBaseReserve getConfig getQuoteTokens isBlacklisted \
        simulateSwap BlacklistAdded BlacklistRemoved Deposited OracleUpdated QuoteTokenAdded \
        QuoteTokenRemoved SwapExecuted SwapFeesUpdated Upgraded Withdrawn
    trim PriceOracle getAllPrices AssetPairRemoved PriceUpdated Upgraded
    trim SwapFees getAllExposures getAllPoolFeeConfigs getPoolFeeConfig ExposureRemoved \
        ExposureUpdated PoolFeeConfigAdded PoolFeeConfigRemoved PoolFeeConfigUpdated \
        SwapExposureMoved Upgraded
    for contract in BoltRouter LiquidityPool PriceOracle SwapFees; do
        cp "$tmp/$contract.trimmed.json" "src/abi/bolt-liquidity/$contract.json"
    done
    ./node_modules/.bin/prettier --write src/abi/bolt-liquidity > /dev/null
