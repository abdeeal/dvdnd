# Fee sponsorship (issue #11)

## Goal

Let verified investors claim tokens/dividends, lock/unlock vault positions, and place or cancel SDEX offers on dvdnd share tokens without holding spendable XLM beyond their account base reserves.

## Mechanism (CAP-15 fee-bump transactions)

Stellar's CAP-15 `FeeBumpTransaction` wraps a signed inner transaction from the investor (`innerTransaction.source = investor`) in an outer envelope signed by a platform sponsor account (`feeSource = sponsor`). Stellar deducts the entire inclusion + Soroban resource fee from `feeSource` instead of the inner source account, so an investor account sitting at 0 spendable XLM above its reserve floor can still execute transactions.

```text
Browser (investor signs inner tx; pays 0 XLM)
   │  POST /api/sponsor { xdr: innerTx.toXDR() }
   ▼
Server (/api/sponsor, server-only)
   ├─ Feature flag + testnet gate
   ├─ OFAC screening on innerTx.source
   ├─ Decode XDR (must be Transaction, never FeeBumpTransaction)
   ├─ Verify inner source signature cryptographically
   ├─ Strict operation allowlist (single operation only)
   ├─ Fee bounds (innerFee <= MAX_INNER_FEE, sponsorFee <= MAX_SPONSOR_FEE)
   ├─ Per-account sliding-window rate limit + global daily stroop budget
   └─ Wrap with TransactionBuilder.buildFeeBumpTransaction + sign with DVDND_SPONSOR_SECRET
   │
   ▼
Soroban RPC sendTransaction(feeBump) → confirm
```

## Where the sponsor key lives

- **Never client-side.** The sponsor secret is stored only in the server-only environment variable `DVDND_SPONSOR_SECRET` (enforced via `import "server-only"` in `app/src/lib/fee-sponsor.ts`). It must never use a `NEXT_PUBLIC_` prefix, appear in browser storage, or be returned by any API route (`GET /api/sponsor` exposes only `{ enabled, sponsor }` public address).
- **Dedicated hot wallet, separate from admin.** Do not reuse `DVDND_ADMIN_SECRET`. The sponsor key holds no contract admin, compliance, or credential-issuance authority; it only signs fee-bump envelopes.
- **Production custody.** Before any mainnet enablement, move signing into a KMS/HSM signer with low-balance hot-wallet funding, automated balance alerts, and hard per-day spend limits.

## Operation allowlist

The sponsor endpoint accepts **exactly one operation** per inner transaction and refuses everything else:

| Operation | Contract / Asset Rule | Additional Check |
| --- | --- | --- |
| `invokeHostFunction` (`invokeContract`) | `CONTRACTS.vault` · `claim`, `lock`, `unlock` | `holder` argument must equal `innerTx.source` |
| `invokeHostFunction` (`invokeContract`) | `CONTRACTS.offering` · `claim_tokens` | `investor` argument must equal `innerTx.source` |
| `manageSellOffer` / `manageBuyOffer` | One leg is `USDC` (`USDC_ISSUER`), the other leg is an active dvdnd share token resolved from on-chain `listListings()` | Rejects arbitrary non-dvdnd assets |

Rejected unconditionally: multi-operation transactions, nested `FeeBumpTransaction`, `payment`, `createAccount`, `changeTrust`, `accountMerge`, `setOptions`, admin/company contract methods (`distribute`, `invest`, `clawback`, `freeze_holder`, `open_raise`), and calls targeting another account as `holder`/`investor`.

## Threat model & abuse limits

| Threat | Mitigation |
| --- | --- |
| **Fee-draining spam from one wallet** | Sliding-window per-account rate limit (`DEFAULT_MAX_PER_ACCOUNT = 10` tx / hour per `innerTx.source`). |
| **Sybil fee drain across many wallets** | Global rolling 24-hour spend budget (`DEFAULT_DAILY_BUDGET_STROOPS = 50_000_000` = 5 XLM/day on testnet), strict cap on inner fee (`MAX_INNER_FEE_STROOPS = 2_000_000` = 0.2 XLM) and outer fee bump (`MAX_SPONSOR_FEE_STROOPS = 2_500_000` = 0.25 XLM), plus allowlist limited to dvdnd contracts/share assets. |
| **Unsigned / spoofed-source griefing** | Server verifies an Ed25519 signature from `innerTx.source` over `innerTx.hash()` before consuming rate-limit budget or wrapping. |
| **Sponsoring actions on someone else's position** | For contract calls, the `holder`/`investor` ScVal argument must match `innerTx.source`. |
| **Sanctioned wallet sponsorship** | `isSanctioned(innerTx.source)` checked fail-closed before wrapping. |
| **Key compromise blast radius** | Dedicated key (`DVDND_SPONSOR_SECRET`) with small funded XLM balance and no admin privileges; never bundled in client code. |
| **Accidental mainnet rollout** | Double-gated: requires `IS_TESTNET`, `NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED=1`, and `DVDND_SPONSOR_SECRET`. |

## Reserve boundary

CAP-15 fee sponsorship covers **transaction fees** (base fee + Soroban resource fee), not Stellar ledger **base reserves** (1 XLM account reserve + 0.5 XLM per trustline/open offer). An investor account with 0 spendable XLM beyond its active reserves cannot pay fees directly, and fee sponsorship allows it to claim dividends/tokens, lock/unlock, and manage offers with 0 XLM deducted from its balance. Account creation and trustline reserve sponsorship (CAP-33 `beginSponsoringFutureReserves`) are out of scope for this iteration.

## Configuration (testnet only)

Set in `app/.env.local` (never commit):

```sh
NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED=1
DVDND_SPONSOR_SECRET=S...
```

When disabled (default), all transactions continue signing and submitting directly from the investor's wallet with zero change in behavior.
