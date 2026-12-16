// Server-only CAP-15 fee sponsorship: validates allowlisted investor
// transactions, enforces per-account and global budget limits, and wraps
// signed inner transactions in a sponsor-paid FeeBumpTransaction.

import "server-only";
import {
  Address,
  Asset,
  FeeBumpTransaction,
  Keypair,
  scValToNative,
  StrKey,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { CONTRACTS, NETWORK, USDC_ISSUER } from "./config";

/** Vault methods eligible for fee sponsorship (holder arg is index 1). */
export const ALLOWED_VAULT_METHODS = new Set(["claim", "lock", "unlock"]);

/** Offering methods eligible for fee sponsorship (investor arg is index 1). */
export const ALLOWED_OFFERING_METHODS = new Set(["claim_tokens"]);

/** Maximum inner transaction fee the sponsor will accept (0.2 XLM). */
export const MAX_INNER_FEE_STROOPS = 2_000_000n;

/** Maximum outer fee-bump ceiling the sponsor will sign (0.25 XLM). */
export const MAX_SPONSOR_FEE_STROOPS = 2_500_000n;

/** Per-account sliding window defaults: 10 sponsored transactions per hour. */
export const DEFAULT_ACCOUNT_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_PER_ACCOUNT = 10;

/** Global rolling 24h sponsor spend cap (5 XLM on testnet). */
export const DEFAULT_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DAILY_BUDGET_STROOPS = 50_000_000n;

export type AllowedShareAsset = { code: string; issuer: string };

export type SponsorAction =
  | { kind: "vault"; method: "claim" | "lock" | "unlock"; source: string; token: string }
  | { kind: "offering"; method: "claim_tokens"; source: string; raiseId: number }
  | { kind: "trade"; op: "manageSellOffer" | "manageBuyOffer"; source: string; asset: AllowedShareAsset };

export class SponsorError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code:
      | "DISABLED"
      | "INVALID_XDR"
      | "NOT_ALLOWED"
      | "INVALID_SIGNATURE"
      | "FEE_TOO_HIGH"
      | "RATE_LIMITED"
      | "BUDGET_EXCEEDED"
      | "SANCTIONED",
  ) {
    super(message);
  }
}

export type ValidationContext = {
  networkPassphrase?: string;
  vaultContract?: string;
  offeringContract?: string;
  usdcIssuer?: string;
  allowedShareAssets: readonly AllowedShareAsset[];
  maxInnerFeeStroops?: bigint;
};

export type ValidatedSponsorRequest = {
  innerTx: Transaction;
  action: SponsorAction;
  innerFeeStroops: bigint;
};

type ParsedInvokeHostFunctionOp = {
  type: "invokeHostFunction";
  func: {
    type?: string;
    invokeContract?: {
      contractAddress: xdr.ScAddress;
      functionName: { toString(encoding?: BufferEncoding): string } | Buffer | Uint8Array | string;
      args: xdr.ScVal[];
    };
  };
};

function isUsdc(asset: Asset, usdcIssuer: string): boolean {
  return !asset.isNative() && asset.code === "USDC" && asset.issuer === usdcIssuer;
}

function matchShareAsset(asset: Asset, allowed: readonly AllowedShareAsset[]): AllowedShareAsset | null {
  if (asset.isNative()) return null;
  return allowed.find((a) => a.code === asset.code && a.issuer === asset.issuer) ?? null;
}

function hasValidSourceSignature(tx: Transaction): boolean {
  if (!StrKey.isValidEd25519PublicKey(tx.source)) return false;
  if (!tx.signatures.length) return false;
  const kp = Keypair.fromPublicKey(tx.source);
  const hash = tx.hash();
  return tx.signatures.some((decorated) => {
    try {
      return kp.verify(hash, decorated.signature);
    } catch {
      return false;
    }
  });
}

function decodeFnName(
  raw: { toString(encoding?: BufferEncoding): string } | Buffer | Uint8Array | string,
): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}

type ParsedOperation = Transaction["operations"][number];

function inspectOperation(op: ParsedOperation, source: string, ctx: Required<Omit<ValidationContext, "allowedShareAssets">> & { allowedShareAssets: readonly AllowedShareAsset[] }): SponsorAction {
  if (op.source && op.source !== source) {
    throw new SponsorError("Operation source override is not allowed for sponsored transactions.", 403, "NOT_ALLOWED");
  }

  if (op.type === "invokeHostFunction") {
    const parsed = op as unknown as ParsedInvokeHostFunctionOp;
    if (parsed.func?.type !== "hostFunctionTypeInvokeContract" || !parsed.func.invokeContract) {
      throw new SponsorError("Only contract invocation host functions can be sponsored.", 403, "NOT_ALLOWED");
    }
    const { contractAddress, functionName, args } = parsed.func.invokeContract;
    const contractId = Address.fromScAddress(contractAddress).toString();
    const method = decodeFnName(functionName);

    if (contractId === ctx.vaultContract && ALLOWED_VAULT_METHODS.has(method)) {
      if (args.length < 2) {
        throw new SponsorError("Invalid vault invocation arguments.", 400, "INVALID_XDR");
      }
      const token = String(scValToNative(args[0]!));
      const holder = String(scValToNative(args[1]!));
      if (holder !== source) {
        throw new SponsorError("Sponsored vault calls must act on the signing investor's own account.", 403, "NOT_ALLOWED");
      }
      return {
        kind: "vault",
        method: method as "claim" | "lock" | "unlock",
        source,
        token,
      };
    }

    if (contractId === ctx.offeringContract && ALLOWED_OFFERING_METHODS.has(method)) {
      if (args.length !== 2) {
        throw new SponsorError("Invalid offering invocation arguments.", 400, "INVALID_XDR");
      }
      const raiseId = Number(scValToNative(args[0]!));
      const investor = String(scValToNative(args[1]!));
      if (investor !== source) {
        throw new SponsorError("Sponsored token claims must target the signing investor's own account.", 403, "NOT_ALLOWED");
      }
      return { kind: "offering", method: "claim_tokens", source, raiseId };
    }

    throw new SponsorError(`Contract call ${contractId}.${method} is not on the fee-sponsorship allowlist.`, 403, "NOT_ALLOWED");
  }

  if (op.type === "manageSellOffer" || op.type === "manageBuyOffer") {
    const { selling, buying } = op;
    const sellShare = matchShareAsset(selling, ctx.allowedShareAssets);
    const buyShare = matchShareAsset(buying, ctx.allowedShareAssets);
    if (sellShare && isUsdc(buying, ctx.usdcIssuer)) {
      return { kind: "trade", op: op.type, source, asset: sellShare };
    }
    if (buyShare && isUsdc(selling, ctx.usdcIssuer)) {
      return { kind: "trade", op: op.type, source, asset: buyShare };
    }
    throw new SponsorError("Only offers pairing a listed dvdnd share token with USDC can be sponsored.", 403, "NOT_ALLOWED");
  }

  throw new SponsorError(`Operation "${op.type}" is not on the fee-sponsorship allowlist.`, 403, "NOT_ALLOWED");
}

/**
 * Decodes and validates a client-signed inner transaction against the strict
 * dvdnd fee-sponsorship policy.
 */
export function validateSponsorableTransaction(innerXdr: string, context: ValidationContext): ValidatedSponsorRequest {
  if (!innerXdr || typeof innerXdr !== "string") {
    throw new SponsorError("Missing transaction XDR.", 400, "INVALID_XDR");
  }

  const networkPassphrase = context.networkPassphrase ?? NETWORK.passphrase;
  const vaultContract = context.vaultContract ?? CONTRACTS.vault;
  const offeringContract = context.offeringContract ?? CONTRACTS.offering;
  const usdcIssuer = context.usdcIssuer ?? USDC_ISSUER;
  const maxInnerFeeStroops = context.maxInnerFeeStroops ?? MAX_INNER_FEE_STROOPS;

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(innerXdr, networkPassphrase);
  } catch {
    throw new SponsorError("Invalid Stellar transaction XDR.", 400, "INVALID_XDR");
  }

  if (parsed instanceof FeeBumpTransaction) {
    throw new SponsorError("Already-wrapped fee-bump transactions cannot be re-sponsored.", 400, "NOT_ALLOWED");
  }

  if (parsed.operations.length !== 1) {
    throw new SponsorError("Sponsored transactions must contain exactly one allowlisted operation.", 403, "NOT_ALLOWED");
  }

  const innerFeeStroops = BigInt(parsed.fee);
  if (innerFeeStroops > maxInnerFeeStroops) {
    throw new SponsorError(
      `Inner transaction fee (${innerFeeStroops} stroops) exceeds the sponsorship cap (${maxInnerFeeStroops} stroops).`,
      400,
      "FEE_TOO_HIGH",
    );
  }

  if (!hasValidSourceSignature(parsed)) {
    throw new SponsorError("Inner transaction must be signed by its source account.", 400, "INVALID_SIGNATURE");
  }

  const action = inspectOperation(parsed.operations[0]!, parsed.source, {
    networkPassphrase,
    vaultContract,
    offeringContract,
    usdcIssuer,
    allowedShareAssets: context.allowedShareAssets,
    maxInnerFeeStroops,
  });

  return { innerTx: parsed, action, innerFeeStroops };
}

function sorobanResourceFee(innerTx: Transaction): bigint {
  const env = innerTx.toEnvelope();
  if (env.type === "envelopeTypeTx") {
    const ext = env.value.tx.ext;
    if (ext.type === "sorobanData") {
      return BigInt(ext.value.resourceFee.toString());
    }
  }
  return 0n;
}

/**
 * Wraps a validated inner transaction in a CAP-15 FeeBumpTransaction signed by
 * the server-side sponsor keypair.
 */
export function wrapWithFeeBump(
  innerTx: Transaction,
  sponsor: Keypair,
  options: { networkPassphrase?: string; maxSponsorFeeStroops?: bigint; minBaseFeeStroops?: bigint } = {},
): { feeBump: FeeBumpTransaction; sponsorFeeStroops: bigint } {
  const networkPassphrase = options.networkPassphrase ?? NETWORK.passphrase;
  const maxSponsorFee = options.maxSponsorFeeStroops ?? MAX_SPONSOR_FEE_STROOPS;
  const minBaseFee = options.minBaseFeeStroops ?? 100n;
  const innerOps = BigInt(Math.max(innerTx.operations.length, 1));
  const resourceFee = sorobanResourceFee(innerTx);
  const innerFee = BigInt(innerTx.fee);
  const inclusionPool = innerFee > resourceFee ? innerFee - resourceFee : 0n;
  const innerInclusionFee = (inclusionPool + innerOps - 1n) / innerOps;
  // CAP-15 requires baseFee >= max(innerInclusionFee, BASE_FEE); outer total is
  // baseFee * (innerOps + 1) + sorobanResourceFee.
  const baseFee = innerInclusionFee > minBaseFee ? innerInclusionFee : minBaseFee;
  const expectedOuterFee = baseFee * (innerOps + 1n) + resourceFee;
  if (expectedOuterFee > maxSponsorFee) {
    throw new SponsorError(
      `Fee-bump total (${expectedOuterFee} stroops) exceeds sponsor ceiling (${maxSponsorFee} stroops).`,
      400,
      "FEE_TOO_HIGH",
    );
  }

  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    sponsor,
    baseFee.toString(),
    innerTx,
    networkPassphrase,
  );
  feeBump.sign(sponsor);
  return { feeBump, sponsorFeeStroops: BigInt(feeBump.fee) };
}

export type RateLimitOptions = {
  accountWindowMs?: number;
  maxPerAccount?: number;
  budgetWindowMs?: number;
  dailyBudgetStroops?: bigint;
  now?: () => number;
};

/**
 * In-memory per-account sliding-window rate limiter plus global rolling
 * spend-cap guard for testnet fee sponsorship.
 */
export class SponsorRateLimiter {
  private readonly accountWindowMs: number;
  private readonly maxPerAccount: number;
  private readonly budgetWindowMs: number;
  private readonly dailyBudgetStroops: bigint;
  private readonly now: () => number;
  private readonly perAccount = new Map<string, number[]>();
  private readonly spendLog: { at: number; stroops: bigint }[] = [];

  constructor(options: RateLimitOptions = {}) {
    this.accountWindowMs = options.accountWindowMs ?? DEFAULT_ACCOUNT_WINDOW_MS;
    this.maxPerAccount = options.maxPerAccount ?? DEFAULT_MAX_PER_ACCOUNT;
    this.budgetWindowMs = options.budgetWindowMs ?? DEFAULT_BUDGET_WINDOW_MS;
    this.dailyBudgetStroops = options.dailyBudgetStroops ?? DEFAULT_DAILY_BUDGET_STROOPS;
    this.now = options.now ?? (() => Date.now());
  }

  checkAndRecord(account: string, feeStroops: bigint): void {
    const ts = this.now();

    const accountCutoff = ts - this.accountWindowMs;
    const recent = (this.perAccount.get(account) ?? []).filter((t) => t > accountCutoff);
    if (recent.length >= this.maxPerAccount) {
      this.perAccount.set(account, recent);
      throw new SponsorError(
        `Fee sponsorship limit reached (${this.maxPerAccount} transactions per hour for this account).`,
        429,
        "RATE_LIMITED",
      );
    }

    const budgetCutoff = ts - this.budgetWindowMs;
    while (this.spendLog.length > 0 && this.spendLog[0]!.at <= budgetCutoff) {
      this.spendLog.shift();
    }
    const spent = this.spendLog.reduce((sum, item) => sum + item.stroops, 0n);
    if (spent + feeStroops > this.dailyBudgetStroops) {
      throw new SponsorError("Daily fee sponsorship budget exhausted. Try again later.", 429, "BUDGET_EXCEEDED");
    }

    recent.push(ts);
    this.perAccount.set(account, recent);
    this.spendLog.push({ at: ts, stroops: feeStroops });
  }

  reset(): void {
    this.perAccount.clear();
    this.spendLog.length = 0;
  }
}

export const defaultSponsorLimiter = new SponsorRateLimiter();
