# FluxDEX

FluxDEX is a testnet AMM dApp for QMS Network (EVM, chain ID `19480`). It contains a Solidity/Hardhat workspace and a Next.js App Router frontend. **This is experimental testnet software, not audited, and must not be used with real funds.** The faucet distributes fixed-supply test assets from a finite inventory.

The installed dependency tree currently reports transitive npm advisories (including high-severity issues) in the RainbowKit/Wagmi connector graph. Non-breaking `npm audit fix` does not resolve them; forcing the available fixes would cross the peer-supported Wagmi/Next.js major versions. Review and upgrade that dependency graph, then complete a security audit before any real-fund use.

## Requirements

- Node.js 20 or newer and npm
- A QMS Testnet wallet for connected frontend use once an active deployment is available
- A wallet project ID for WalletConnect if using WalletConnect (optional for injected wallets)

## Install

From the repository root:

```bash
npm install
```

Local record generation and read-only verification use the configured Hardhat test node and official QMS HTTPS endpoint. The release workflow keeps signing with a separately approved operator-controlled signer.

## Compile and test contracts

```bash
npm run compile
npm test
```

The tests cover pair deployment, LP mint/burn, swap quoting and execution, 0.30% fee math, minimum-output/deadline reverts, WQMS, QMS swaps, and the mock-token faucet.

## Deployment records

QMS writes remain disabled until a reviewed deployment record is explicitly selected for the current QMS chain ID and genesis. The historical addresses in `frontend/src/constants/contracts.json` are preserved for reference. The existing `deploy:testnet` command exits without sending a transaction during this phase.

The guarded release workflow separates read-only plan generation, approved unsigned requests, receipt reconciliation, independent verification and activation review. [Testnet 2 operator procedure](docs/audit/24-guarded-testnet-deployment-preparation.md)

From the repository root, check the official QMS endpoint and reproduce the compiler runtimes locally:

```powershell
npm run preflight --workspace contracts
```

To produce a local deployment record and independently verify it against the same isolated chain, keep a persistent Hardhat node running in a separate terminal:

```powershell
Set-Location contracts
node ../node_modules/hardhat/internal/cli/cli.js node --hostname 127.0.0.1 --port 8545 2>&1 | Select-String '^Started HTTP'
```

Then run from the repository root:

```powershell
$env:FLUXDEX_RECORD_RPC = 'http://127.0.0.1:8545'
$env:FLUXDEX_RECORD_FILE = Join-Path ([IO.Path]::GetTempPath()) ('fluxdex-' + [guid]::NewGuid() + '.json')
npm run deploy:local --workspace contracts
npm run verify:record --workspace contracts
```

The local command deploys the five contracts without seeding pools, writes a separate record and receipt journal, and leaves the active registry unchanged. [Deployment record procedure](docs/audit/11-step-1.2-implementation.md)

## Run the frontend

```bash
cd frontend
copy .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Optionally set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` in `frontend/.env.local` to enable WalletConnect. Browser-injected wallets remain available without it. No fallback project ID is invented. The app prompts connected wallets to switch to QMS Testnet. Transaction actions require a verified deployment selected for the current QMS genesis.

The token picker uses verified deployment roles. The Faucet tab links to the separate official QMS Testnet gas faucet and shows the verified claim amount and remaining tUSDC or tUSDT inventory when available. These test assets have no guaranteed redemption value.

FluxDEX permits one wallet operation at a time across Swap, Liquidity, and Faucet. The operation panel shows its captured account and transaction status when changing tabs. If receipt status is unknown, do not resubmit: recheck the original hash in FluxDEX or inspect wallet activity if no hash was returned.

Production build and typecheck:

```bash
npm run typecheck --workspace frontend
npm run build
```

## Network details

| Setting | Value |
|---|---|
| Network | QMS Testnet |
| Chain ID | `19480` (`0x4c18`) |
| Currency | QMS |
| HTTP RPC | `https://rpc.testnet.qms.finance` |
| WebSocket RPC | `wss://rpc.testnet.qms.finance` |
| Explorer | `https://testnet.qmsscan.io` |

## Contract notes

- Swaps use the constant-product invariant with a 0.30% input fee.
- The pair is non-upgradeable; its lock protects pair state-changing operations against reentrancy.
- The 0.30% swap fee remains in pool reserves for liquidity providers; no protocol fee is taken.
- `MockERC20.faucet()` transfers a fixed amount from a finite inventory. The contract issues its full supply at construction. The deployment tool has no seeding path and records zero protocol-funded QMS exposure. Users can still fund permissionless pools at their own risk.

### Reset-aware asset demo

Open FluxDEX and inspect the deployment ribbon before selecting a pair. On an
unconfigured testnet, Swap and Liquidity show an unset counterpart, QMS remains
available through the official faucet, and the test-token claim rows remain
unavailable. Open **Faucet → All assets** for external acquisition links, and
**Liquidity → Pools** for the bounded FluxDEX pool directory. A connected wallet
does not turn a historical release into an active deployment.

Run the isolated fixture journeys with `npm test` and the bounded live read-only
check with `npm run preflight --workspace contracts`. See the
[Step 8.1 report](docs/audit/23-step-8.1-implementation.md) for the release
checkpoint and the independent local record workflow.
