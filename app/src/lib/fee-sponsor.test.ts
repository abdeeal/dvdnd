import {
  Account,
  Asset,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sc } from "./chain";
import { CONTRACTS, USDC_ISSUER } from "./config";
import {
  MAX_INNER_FEE_STROOPS,
  SponsorError,
  SponsorRateLimiter,
  validateSponsorableTransaction,
  wrapWithFeeBump,
  type AllowedShareAsset,
} from "./fee-sponsor";

const TOKEN_CONTRACT = "CCL5K3BT7EKT47SLRIHL23AMKELXPY34WATWMRLKGW2ZWYOALE66Y2TZ";
const SHARE_ISSUER = Keypair.random().publicKey();
const SHARE_ASSET = new Asset("ANDES", SHARE_ISSUER);
const USDC_ASSET = new Asset("USDC", USDC_ISSUER);
const ALLOWED_ASSETS: AllowedShareAsset[] = [{ code: "ANDES", issuer: SHARE_ISSUER }];

function buildSignedTx(
  signer: Keypair,
  ops: xdr.Operation[],
  opts: { fee?: string; signWith?: Keypair | null; source?: string } = {},
) {
  const source = opts.source ?? signer.publicKey();
  const builder = new TransactionBuilder(new Account(source, "10"), {
    fee: opts.fee ?? "100000",
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(60).build();
  if (opts.signWith !== null) {
    tx.sign(opts.signWith ?? signer);
  }
  return tx;
}

describe("validateSponsorableTransaction allowlist", () => {
  const investor = Keypair.random();
  const other = Keypair.random();

  it("accepts vault.claim, vault.lock, and vault.unlock signed by the holder", () => {
    const claimTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey())),
    ]);
    const lockTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call(
        "lock",
        sc.address(TOKEN_CONTRACT),
        sc.address(investor.publicKey()),
        sc.i128(50_000_000n),
      ),
    ]);
    const unlockTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call(
        "unlock",
        sc.address(TOKEN_CONTRACT),
        sc.address(investor.publicKey()),
        sc.i128(25_000_000n),
      ),
    ]);

    expect(
      validateSponsorableTransaction(claimTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }).action,
    ).toEqual({
      kind: "vault",
      method: "claim",
      source: investor.publicKey(),
      token: TOKEN_CONTRACT,
    });
    expect(
      validateSponsorableTransaction(lockTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }).action.kind,
    ).toBe("vault");
    expect(
      validateSponsorableTransaction(unlockTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }).action.kind,
    ).toBe("vault");
  });

  it("accepts offering.claim_tokens signed by the investor", () => {
    const tx = buildSignedTx(investor, [
      new Contract(CONTRACTS.offering).call("claim_tokens", sc.u32(1), sc.address(investor.publicKey())),
    ]);
    const res = validateSponsorableTransaction(tx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS });
    expect(res.action).toEqual({
      kind: "offering",
      method: "claim_tokens",
      source: investor.publicKey(),
      raiseId: 1,
    });
  });

  it("accepts SDEX sell and buy offers on listed dvdnd share tokens paired with USDC", () => {
    const sellTx = buildSignedTx(investor, [
      Operation.manageSellOffer({ selling: SHARE_ASSET, buying: USDC_ASSET, amount: "10.0000000", price: "1.2500000" }),
    ]);
    const buyTx = buildSignedTx(investor, [
      Operation.manageBuyOffer({ selling: USDC_ASSET, buying: SHARE_ASSET, buyAmount: "5.0000000", price: "1.1000000" }),
    ]);

    expect(
      validateSponsorableTransaction(sellTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }).action,
    ).toEqual({
      kind: "trade",
      op: "manageSellOffer",
      source: investor.publicKey(),
      asset: { code: "ANDES", issuer: SHARE_ISSUER },
    });
    expect(
      validateSponsorableTransaction(buyTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }).action,
    ).toEqual({
      kind: "trade",
      op: "manageBuyOffer",
      source: investor.publicKey(),
      asset: { code: "ANDES", issuer: SHARE_ISSUER },
    });
  });

  it("rejects non-allowlisted contract methods, mismatched holder args, and arbitrary assets", () => {
    // Disallowed vault method (distribute)
    const distributeTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call(
        "distribute",
        sc.address(TOKEN_CONTRACT),
        sc.address(investor.publicKey()),
        sc.i128(100n),
      ),
    ]);
    expect(() =>
      validateSponsorableTransaction(distributeTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(SponsorError);

    // Disallowed offering method (invest)
    const investTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.offering).call("invest", sc.u32(1), sc.address(investor.publicKey()), sc.i128(100n)),
    ]);
    expect(() =>
      validateSponsorableTransaction(investTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(SponsorError);

    // Attempting to sponsor a vault.claim for someone else's account
    const wrongHolderTx = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(other.publicKey())),
    ]);
    expect(() =>
      validateSponsorableTransaction(wrongHolderTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/own account/);

    // Arbitrary non-dvdnd SDEX offer
    const fakeShare = new Asset("SCAM", Keypair.random().publicKey());
    const badOfferTx = buildSignedTx(investor, [
      Operation.manageSellOffer({ selling: fakeShare, buying: USDC_ASSET, amount: "10.0000000", price: "1.0000000" }),
    ]);
    expect(() =>
      validateSponsorableTransaction(badOfferTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/listed dvdnd share token/);

    // Payment operation
    const payTx = buildSignedTx(investor, [
      Operation.payment({ destination: other.publicKey(), asset: Asset.native(), amount: "1.0000000" }),
    ]);
    expect(() =>
      validateSponsorableTransaction(payTx.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/not on the fee-sponsorship allowlist/);
  });

  it("rejects unsigned, wrongly signed, multi-op, high-fee, and already-bumped transactions", () => {
    const unsigned = buildSignedTx(
      investor,
      [new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey()))],
      { signWith: null },
    );
    expect(() =>
      validateSponsorableTransaction(unsigned.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/signed by its source account/);

    const wrongSig = buildSignedTx(
      investor,
      [new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey()))],
      { signWith: other },
    );
    expect(() =>
      validateSponsorableTransaction(wrongSig.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/signed by its source account/);

    const multiOp = buildSignedTx(investor, [
      Operation.manageSellOffer({ selling: SHARE_ASSET, buying: USDC_ASSET, amount: "1.0000000", price: "1.0000000" }),
      Operation.manageSellOffer({ selling: SHARE_ASSET, buying: USDC_ASSET, amount: "2.0000000", price: "1.0000000" }),
    ]);
    expect(() =>
      validateSponsorableTransaction(multiOp.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/exactly one/);

    const highFee = buildSignedTx(
      investor,
      [new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey()))],
      { fee: (MAX_INNER_FEE_STROOPS + 1n).toString() },
    );
    expect(() =>
      validateSponsorableTransaction(highFee.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/exceeds the sponsorship cap/);

    const valid = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey())),
    ]);
    const sponsor = Keypair.random();
    const { feeBump } = wrapWithFeeBump(valid, sponsor);
    expect(() =>
      validateSponsorableTransaction(feeBump.toXDR(), { allowedShareAssets: ALLOWED_ASSETS }),
    ).toThrow(/Already-wrapped/);
  });
});

describe("SponsorRateLimiter", () => {
  it("enforces per-account limits, isolates accounts, resets after the window, and enforces global budget", () => {
    let clock = 1_700_000_000_000;
    const limiter = new SponsorRateLimiter({
      accountWindowMs: 60_000,
      maxPerAccount: 2,
      budgetWindowMs: 3_600_000,
      dailyBudgetStroops: 500_000n,
      now: () => clock,
    });

    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();

    limiter.checkAndRecord(a, 100_000n);
    limiter.checkAndRecord(a, 100_000n);
    expect(() => limiter.checkAndRecord(a, 100_000n)).toThrow(/limit reached/);

    // Account B has its own quota.
    limiter.checkAndRecord(b, 150_000n);
    limiter.checkAndRecord(b, 150_000n);

    // Advance past account window, but still inside daily budget window (500_000 stroops spent).
    clock += 61_000;
    expect(() => limiter.checkAndRecord(a, 100_000n)).toThrow(/budget exhausted/);

    // Advance past daily budget window -> both account and budget recover.
    clock += 3_600_000;
    expect(() => limiter.checkAndRecord(a, 100_000n)).not.toThrow();
  });
});

describe("POST /api/sponsor (0 spendable XLM investor claim flow)", () => {
  const originalFlag = process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED;
  const originalSecret = process.env.DVDND_SPONSOR_SECRET;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED;
    else process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED = originalFlag;

    if (originalSecret === undefined) delete process.env.DVDND_SPONSOR_SECRET;
    else process.env.DVDND_SPONSOR_SECRET = originalSecret;

    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("allows an investor with 0 spendable XLM beyond reserves to claim dividends with sponsor paying fees", async () => {
    const sponsor = Keypair.random();
    const investor = Keypair.random();

    process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED = "1";
    process.env.DVDND_SPONSOR_SECRET = sponsor.secret();

    // Ledger simulation: investor has 2.0 XLM total and 2.0 XLM locked in base reserves -> 0 spendable XLM!
    const ledger = {
      investor: { totalStroops: 20_000_000n, minReserveStroops: 20_000_000n },
      sponsor: { totalStroops: 500_000_000n, minReserveStroops: 10_000_000n },
    };

    const submitMock = vi.fn(async (tx: unknown) => {
      if (!(tx instanceof FeeBumpTransaction)) {
        throw new Error("Insufficient XLM: investor has 0 spendable XLM beyond reserves");
      }
      // Verify CAP-15 outer sponsor signature and inner investor signature cryptographically.
      expect(tx.feeSource).toBe(sponsor.publicKey());
      expect(tx.innerTransaction.source).toBe(investor.publicKey());
      expect(Keypair.fromPublicKey(sponsor.publicKey()).verify(tx.hash(), tx.signatures[0]!.signature)).toBe(true);
      expect(
        Keypair.fromPublicKey(investor.publicKey()).verify(
          tx.innerTransaction.hash(),
          tx.innerTransaction.signatures[0]!.signature,
        ),
      ).toBe(true);

      const feeStroops = BigInt(tx.fee);
      const sponsorSpendable = ledger.sponsor.totalStroops - ledger.sponsor.minReserveStroops;
      expect(sponsorSpendable).toBeGreaterThanOrEqual(feeStroops);
      ledger.sponsor.totalStroops -= feeStroops;

      // Investor spends 0 XLM and receives claimed USDC dividend (25.00 USDC = 250_000_000n stroops).
      return { hash: "ab".repeat(32), returnValue: 250_000_000n };
    });

    vi.doMock("@/lib/chain", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./chain")>();
      return { ...actual, listListings: vi.fn(async () => []) };
    });
    vi.doMock("@/lib/ofac", () => ({ isSanctioned: vi.fn(async () => false) }));
    vi.doMock("@/lib/stellar", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./stellar")>();
      return { ...actual, read: vi.fn(async () => null), submitTransaction: submitMock };
    });

    const route = await import("@/app/api/sponsor/route");

    // GET exposes only enabled + sponsor public key (never the secret).
    const statusRes = await route.GET();
    const statusBody = (await statusRes.json()) as { enabled: boolean; sponsor?: string };
    expect(statusRes.status).toBe(200);
    expect(statusBody).toEqual({ enabled: true, sponsor: sponsor.publicKey() });
    expect(JSON.stringify(statusBody)).not.toContain(sponsor.secret());

    // Investor signs vault.claim inner tx with 0 spendable XLM.
    const innerClaim = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey())),
    ]);

    const res = await route.POST(
      new Request("http://localhost/api/sponsor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ xdr: innerClaim.toXDR() }),
      }),
    );

    const body = (await res.json()) as {
      hash: string;
      returnValue: string;
      sponsor: string;
      action: string;
      feeBumpXdr: string;
    };
    expect(res.status).toBe(200);
    expect(body.hash).toBe("ab".repeat(32));
    expect(body.returnValue).toBe("250000000");
    expect(body.sponsor).toBe(sponsor.publicKey());
    expect(body.action).toBe("vault");
    expect(submitMock).toHaveBeenCalledTimes(1);

    // Investor balance remained 100% untouched at 0 spendable XLM; sponsor paid the CAP-15 fee bump
    // (for a 1-op inner tx with 100,000 stroop inclusion fee and 0 Soroban resource fee: 2 * 100,000).
    expect(ledger.investor.totalStroops).toBe(20_000_000n);
    expect(ledger.investor.totalStroops - ledger.investor.minReserveStroops).toBe(0n);
    expect(ledger.sponsor.totalStroops).toBe(500_000_000n - 200_000n);
  });

  it("returns 503 when fee sponsorship feature flag is disabled", async () => {
    delete process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED;
    delete process.env.DVDND_SPONSOR_SECRET;

    const route = await import("@/app/api/sponsor/route");
    const statusRes = await route.GET();
    expect(await statusRes.json()).toEqual({ enabled: false });

    const postRes = await route.POST(
      new Request("http://localhost/api/sponsor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ xdr: "AAAA" }),
      }),
    );
    expect(postRes.status).toBe(503);
  });

  it("refuses sanctioned wallets fail-closed", async () => {
    const sponsor = Keypair.random();
    const investor = Keypair.random();
    process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED = "1";
    process.env.DVDND_SPONSOR_SECRET = sponsor.secret();

    vi.doMock("@/lib/chain", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./chain")>();
      return { ...actual, listListings: vi.fn(async () => []) };
    });
    vi.doMock("@/lib/ofac", () => ({ isSanctioned: vi.fn(async () => true) }));
    vi.doMock("@/lib/stellar", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./stellar")>();
      return { ...actual, read: vi.fn(async () => null), submitTransaction: vi.fn() };
    });

    const route = await import("@/app/api/sponsor/route");
    const innerClaim = buildSignedTx(investor, [
      new Contract(CONTRACTS.vault).call("claim", sc.address(TOKEN_CONTRACT), sc.address(investor.publicKey())),
    ]);
    const res = await route.POST(
      new Request("http://localhost/api/sponsor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ xdr: innerClaim.toXDR() }),
      }),
    );
    expect(res.status).toBe(403);
  });
});
