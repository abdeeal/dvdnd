// Server-only CAP-15 fee-sponsorship relay (testnet feature-flagged).
// Validates allowlisted investor transactions, wraps them in a FeeBumpTransaction
// signed with DVDND_SPONSOR_SECRET (never exposed to the browser), and submits
// them to Stellar RPC so investors with 0 spendable XLM can claim and trade.

import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { listListings } from "@/lib/chain";
import { FEE_SPONSORSHIP_ENABLED, IS_TESTNET } from "@/lib/config";
import {
  defaultSponsorLimiter,
  SponsorError,
  validateSponsorableTransaction,
  wrapWithFeeBump,
  type AllowedShareAsset,
} from "@/lib/fee-sponsor";
import { isSanctioned } from "@/lib/ofac";
import { read, simulateResourceFee, submitTransaction, TxError } from "@/lib/stellar";

function sponsorKeypair(): Keypair | null {
  const secret = process.env.DVDND_SPONSOR_SECRET;
  const enabled = FEE_SPONSORSHIP_ENABLED || (IS_TESTNET && process.env.NEXT_PUBLIC_FEE_SPONSORSHIP_ENABLED === "1");
  if (!IS_TESTNET || !enabled || !secret) return null;
  try {
    return Keypair.fromSecret(secret);
  } catch {
    return null;
  }
}

async function loadAllowedShareAssets(): Promise<AllowedShareAsset[]> {
  const listings = await listListings().catch(() => []);
  const resolved = await Promise.all(
    listings.map(async (l): Promise<AllowedShareAsset | null> => {
      const name = await read<string>(l.raise.token, "name").catch(() => null);
      if (!name || !name.includes(":")) return null;
      const [code, issuer] = name.split(":");
      return code && issuer ? { code, issuer } : null;
    }),
  );
  return resolved.filter((a): a is AllowedShareAsset => a !== null);
}

function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}

/** Exposes only whether testnet fee sponsorship is active and the public sponsor address. */
export async function GET() {
  const kp = sponsorKeypair();
  if (!kp) return NextResponse.json({ enabled: false });
  return NextResponse.json({ enabled: true, sponsor: kp.publicKey() });
}

export async function POST(req: Request) {
  const kp = sponsorKeypair();
  if (!kp) {
    return NextResponse.json(
      {
        error: "Fee sponsorship is disabled on this deployment.",
        code: "DISABLED",
        submitted: false,
        fallbackAllowed: true,
      },
      { status: 503 },
    );
  }

  const body = (await req.json().catch(() => ({}))) as { xdr?: string };
  let submissionStarted = false;

  try {
    const allowedShareAssets = await loadAllowedShareAssets();
    const { innerTx, action } = validateSponsorableTransaction(body.xdr ?? "", { allowedShareAssets });

    if (await isSanctioned(innerTx.source).catch(() => true)) {
      throw new SponsorError("This wallet is not eligible for fee sponsorship.", 403, "SANCTIONED", false);
    }

    let simulatedResourceFeeStroops: bigint | undefined;
    if (action.kind === "vault" || action.kind === "offering") {
      try {
        simulatedResourceFeeStroops = await simulateResourceFee(innerTx);
      } catch (e) {
        if (e instanceof TxError) {
          throw new SponsorError(`Transaction simulation failed: ${e.message}`, 400, "SIMULATION_FAILED", false);
        }
        return NextResponse.json(
          {
            error: "Fee sponsor could not simulate the transaction right now.",
            code: "SPONSOR_UNAVAILABLE",
            submitted: false,
            fallbackAllowed: true,
          },
          { status: 503 },
        );
      }
    }

    const { feeBump, sponsorFeeStroops } = wrapWithFeeBump(innerTx, kp, {
      action,
      simulatedResourceFeeStroops,
    });
    defaultSponsorLimiter.checkAndRecord(innerTx.source, sponsorFeeStroops);

    submissionStarted = true;
    const res = await submitTransaction(feeBump);
    return NextResponse.json({
      hash: res.hash,
      returnValue: jsonSafe(res.returnValue),
      sponsor: kp.publicKey(),
      action: action.kind,
      feeBumpXdr: feeBump.toXDR(),
    });
  } catch (e) {
    if (e instanceof SponsorError) {
      return NextResponse.json(
        {
          error: e.message,
          code: e.code,
          submitted: false,
          fallbackAllowed: e.fallbackAllowed,
        },
        { status: e.status },
      );
    }
    if (e instanceof TxError && e.code === "INSUFFICIENT_BALANCE") {
      return NextResponse.json(
        {
          error: "Fee sponsor account has insufficient XLM balance.",
          code: "BUDGET_EXCEEDED",
          submitted: false,
          fallbackAllowed: true,
        },
        { status: 503 },
      );
    }
    if (!submissionStarted) {
      return NextResponse.json(
        {
          error: "Fee sponsor is temporarily unavailable.",
          code: "SPONSOR_UNAVAILABLE",
          submitted: false,
          fallbackAllowed: true,
        },
        { status: 503 },
      );
    }
    if (e instanceof TxError) {
      return NextResponse.json(
        { error: e.message, hash: e.hash, submitted: true, fallbackAllowed: false },
        { status: 502 },
      );
    }
    return NextResponse.json(
      { error: "Couldn't sponsor the transaction.", submitted: true, fallbackAllowed: false },
      { status: 502 },
    );
  }
}
