# Fee sponsorship (issue #11)

## Goal

Let verified investors claim tokens/dividends, lock/unlock vault positions, and place or cancel SDEX offers on dvdnd share tokens without holding spendable XLM beyond their account base reserves.

## Mechanism (CAP-15 fee-bump transactions)

Stellar's CAP-15 `FeeBumpTransaction` wraps a signed inner transaction from the investor (`innerTransaction.source = investor`) in an outer envelope signed by a platform sponsor account (`feeSource = sponsor`). Stellar deducts the entire inclusion + Soroban resource fee from `feeSource` instead of the inner source account, so an investor account sitting at 0 spendable XLM above its reserve floor can still execute transactions.

```text
Browser (investor signs inner tx; pays 0 XLM if sponsored)
   │  POST /api/sponsor { xdr: innerTx.toXDR() }
   ▼
Server (/api/sponsor, server-only)
   ├─ Feature flag + testnet gate
   ├─ Decode XDR (must be Transaction, never FeeBumpTransaction)
   ├─ Verify inner source signature cryptographically
   ├─ Strict operation allowlist (single operation only)
   ├─ OFAC screening on innerTx.source
   ├─ Simulate Soroban resource fee & enforce dynamic fee ceiling
   ├─ Best-effort per-instance rate/budget soft brake
   └─ Wrap with TransactionBuilder.buildFeeBumpTransaction + sign with DVDND_SPONSOR_SECRET
   │
   ├─ Refused before submission (rate limit, budget, sponsor down/unfunded)
   │    └─► Browser submits the already-signed inner tx directly (for funded wallets)
   │
   └─► Soroban RPC sendTransaction(feeBump) → confirm
        (never blindly resubmitted after timeout or post-submission error)
```

## Where the sponsor key lives

- **Never client-side.** The sponsor secret is stored only in the server-only environment variable `DVDND_SPONSOR_SECRET` (enforced via `import "server-only"` in `app/src/lib/fee-sponsor.ts`). It must never use a `NEXT_PUBLIC_` prefix, appear in browser storage, or be returned by any API route (`GET /api/sponsor` exposes only `{ enabled, sponsor }` public address).
- **Dedicated hot wallet, separate from admin.** Do not reuse `DVDND_ADMIN_SECRET`. The sponsor key holds no contract admin, compliance, or credential-issuance authority; it only signs fee-bump envelopes.
- **Small funded balance as the real spend cap.** Keep only a small spendable XLM balance (e.g., 5–10 XLM above the 1 XLM base reserve) on the dedicated testnet sponsor account and top it up manually or on low-balance alerts. Because the ledger refuses fee-bump transactions once the sponsor wallet hits its reserve floor, the sponsor account balance is the true protocol-level hard cap.
- **Production custody.** Before any mainnet enablement, move signing into a KMS/HSM signer with low-balance hot-wallet funding, automated balance alerts, and a shared store (e.g., Redis/KV) for global rate and budget enforcement.

## Operation allowlist

The sponsor endpoint accepts **exactly one operation** per inner transaction and refuses everything else:

| Operation | Contract / Asset Rule | Additional Check |
| --- | --- | --- |
| `invokeHostFunction` (`invokeContract`) | `CONTRACTS.vault` · `claim`, `lock`, `unlock` | `holder` argument must equal `innerTx.source` |
| `invokeHostFunction` (`invokeContract`) | `CONTRACTS.offering` · `claim_tokens` | `investor` argument must equal `innerTx.source` |
| `manageSellOffer` / `manageBuyOffer` | One leg is `USDC` (`USDC_ISSUER`), the other leg is an active dvdnd share token resolved from on-chain `listListings()` | Rejects arbitrary non-dvdnd assets |

Rejected unconditionally: multi-operation transactions, nested `FeeBumpTransaction`, `payment`, `createAccount`, `changeTrust`, `accountMerge`, `setOptions`, admin/company contract methods (`distribute`, `invest`, `clawback`, `freeze_holder`, `open_raise`), and calls targeting another account as `holder`/`investor`.

## Threat model, fee ceiling & abuse limits

### Serverless scope of in-memory limits

`SponsorRateLimiter` stores its sliding windows in process memory. On Vercel, each serverless instance maintains its own memory and resets on a cold start, so neither the hourly per-account limit (`DEFAULT_MAX_PER_ACCOUNT = 10`) nor the rolling 24-hour budget (`DEFAULT_DAILY_BUDGET_STROOPS = 50_000_000` = 5 XLM) is global across concurrent instances. Treat `SponsorRateLimiter` as a **best-effort per-instance soft brake**; **the real hard spend cap on testnet is the small funded XLM balance on the sponsor account itself**. Multi-instance global rate limiting requires backing the limiter with a shared store (such as Upstash Redis or Vercel KV).

### Simulated-fee ceiling

To prevent clients from padding fees to drain the sponsor budget in a handful of transactions, the server bounds fees against the simulated cost rather than a flat 0.25 XLM ceiling:

- **Inclusion fee cap:** `MAX_INCLUSION_FEE_STROOPS = 10_000` (0.001 XLM per op, up to 0.002 XLM outer inclusion fee). Classic SDEX offers have 0 Soroban resource fee, so they are capped at **0.002 XLM** per sponsored transaction.
- **Soroban dynamic ceiling:** Before wrapping a `vault` or `offering` call, `/api/sponsor` simulates `innerTx` on Soroban RPC (`minResourceFee`) and computes the outer ceiling as `min(MAX_SPONSOR_FEE_STROOPS, simulatedResourceFee * 1.25 + 10_000 + 2 * MAX_INCLUSION_FEE_STROOPS)`, where the hard absolute cap is `MAX_SPONSOR_FEE_STROOPS = 500_000` (**0.05 XLM**, 5x lower than 0.25 XLM). Failing contract calls are rejected during simulation before spending sponsor XLM.

### Safe client fallback

When `NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED=1` and `/api/sponsor` refuses **before submitting to Stellar** (e.g., disabled/unconfigured `503`, per-instance rate limit or budget `429`, sponsor wallet out of XLM rejected atomically before ledger admission, or fee above sponsor ceiling `400` with `submitted: false` and `fallbackAllowed: true`), the client automatically falls back to submitting the already-signed inner transaction directly via `submitTransaction(signedInner)`. Investors who hold enough XLM are never blocked when the sponsor is rate-limited, out of budget, or down.

If the sponsor request **times out**, loses the network connection, or fails with a post-submission error (`502`, `504`, `submitted: true`, or a returned `hash`), the client does **not** resubmit automatically because the fee-bump may already have landed on-chain.

| Threat | Mitigation |
| --- | --- |
| **Fee-draining spam from one wallet** | Best-effort per-instance sliding-window limit (`DEFAULT_MAX_PER_ACCOUNT = 10` tx / hour per `innerTx.source`), backed by a small sponsor wallet balance as the hard cap. |
| **Sybil fee drain across many wallets** | Small funded XLM balance on `DVDND_SPONSOR_SECRET` (real protocol-level cap), best-effort per-instance rolling 24h budget (`DEFAULT_DAILY_BUDGET_STROOPS = 50_000_000` = 5 XLM), simulated-fee dynamic ceiling (`1.25x minResourceFee + 10_000` stroops, hard cap `MAX_SPONSOR_FEE_STROOPS = 500_000` = 0.05 XLM, `MAX_INCLUSION_FEE_STROOPS = 10_000` = 0.001 XLM), plus allowlist limited to dvdnd contracts/share assets. |
| **Unsigned / spoofed-source griefing** | Server verifies an Ed25519 signature from `innerTx.source` over `innerTx.hash()` before consuming rate-limit budget or wrapping. |
| **Sponsoring actions on someone else's position** | For contract calls, the `holder`/`investor` ScVal argument must match `innerTx.source`. |
| **Sanctioned wallet sponsorship** | `isSanctioned(innerTx.source)` checked fail-closed before wrapping (`fallbackAllowed: false`). |
| **Key compromise blast radius** | Dedicated key (`DVDND_SPONSOR_SECRET`) with small funded XLM balance and no admin privileges; never bundled in client code. |
| **Accidental mainnet rollout** | Double-gated: requires `IS_TESTNET`, `NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED=1`, and `DVDND_SPONSOR_SECRET`. |
| **Double submission after sponsor timeout** | Client falls back to direct submission only on explicit pre-submission refusals (`submitted: false, fallbackAllowed: true` or pre-route `503`/`404`), never on `502`/`504`/network timeouts. |

## Reserve boundary

CAP-15 fee sponsorship covers **transaction fees** (base fee + Soroban resource fee), not Stellar ledger **base reserves** (1 XLM account reserve + 0.5 XLM per trustline/open offer). An investor account with 0 spendable XLM beyond its active reserves cannot pay fees directly, and fee sponsorship allows it to claim dividends/tokens, lock/unlock, and manage offers with 0 XLM deducted from its balance. Account creation and trustline reserve sponsorship (CAP-33 `beginSponsoringFutureReserves`) are out of scope for this iteration.

## Configuration (testnet only)

Set in `app/.env.local` (never commit):

```sh
NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED=1
DVDND_SPONSOR_SECRET=S...
```

When disabled (default), all transactions continue signing and submitting directly from the investor's wallet with zero change in behavior.
