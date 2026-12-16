"use client";

import { motion, useReducedMotion } from "framer-motion";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ease, Heading } from "@/components/onboard";
import { Toast } from "@/components/ui";
import { eligibleUntil } from "@/lib/chain";
import { IS_TESTNET } from "@/lib/config";
import { isUserCancel, walletError } from "@/lib/kit";
import type { Signer } from "@/lib/stellar";
import { isEligible, useWallet, type Role } from "@/lib/wallet";

const PATHS: { role: Role; kicker: string; title: string; body: string }[] = [
  {
    role: "investor",
    kicker: "Investor",
    title: "I'm investing.",
    body: "Own a share of profitable businesses at a fixed price and get paid dividends in USDC. Open to people outside the US, and to accredited investors in the US.",
  },
  {
    role: "company",
    kicker: "Company",
    title: "I'm raising.",
    body: "Verify your business, commit a share of profit, and raise USDC from investors worldwide in an all-or-nothing escrow.",
  },
];

type Busy = { role: Role; how: "connect" | "demo" | "import" } | null;

export default function SignIn() {
  const router = useRouter();
  const { create, connect, importSecret, signer } = useWallet();
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<Role | null>(null);
  const [secret, setSecret] = useState("");
  const still = useReducedMotion();

  async function go(role: Role, how: NonNullable<Busy>["how"]) {
    setBusy({ role, how });
    setError(null);
    try {
      const s: Signer = how === "connect" ? await connect(role) : how === "import" ? await importSecret(role, secret) : await create(role);
      setSecret("");
      if (role === "company") router.push("/company");
      else router.push(isEligible(await eligibleUntil(s.publicKey)) ? "/discover" : "/verify");
    } catch (e) {
      // Closing the wallet picker or declining in the wallet isn't an error worth showing.
      if (!isUserCancel(e)) setError(walletError(e).message);
      setBusy(null);
    }
  }

  return (
    <main id="main-content" className="page onb" style={{ maxWidth: 1040 }}>
      <Heading
        kicker="Sign in"
        title="Welcome to dvdnd."
        lede={
          IS_TESTNET
            ? "Connect a Stellar wallet such as Freighter, xBull or Lobstr, set to Testnet. Or use a demo wallet created in this browser, with nothing to install."
            : "Connect a Stellar wallet such as Freighter, xBull or Lobstr."
        }
      />
      <div className="onb-roles">
        {PATHS.map((p, i) => {
          const existing = signer[p.role];
          const mine = busy?.role === p.role;
          return (
            <motion.div
              key={p.role}
              className="onb-role"
              initial={still ? false : { opacity: 0, y: 28 }}
              animate={{ opacity: 1, y: 0, transition: { delay: still ? 0 : 0.1 + i * 0.12, duration: 0.55, ease } }}
            >
              <div className="label">{p.kicker}</div>
              <h2 className="onb-role-title">{p.title}</h2>
              <p className="muted" style={{ flex: 1 }}>
                {p.body}
              </p>
              {existing && (
                <div className="small" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span>{existing.label}</span>
                  <span className="mono">
                    {existing.publicKey.slice(0, 6)}…{existing.publicKey.slice(-6)}
                  </span>
                </div>
              )}
              {existing ? (
                <button type="button" className="btn btn-primary btn-block" onClick={() => router.push(p.role === "company" ? "/company" : "/discover")}>
                  Continue →
                </button>
              ) : (
                <>
                  <button type="button" className="btn btn-primary btn-block" onClick={() => go(p.role, "connect")} disabled={busy !== null}>
                    {mine && busy?.how === "connect" ? "Waiting for your wallet…" : "Connect a Stellar wallet"}
                  </button>
                  {IS_TESTNET && <>
                  <button type="button" className="btn btn-secondary btn-block" onClick={() => go(p.role, "demo")} disabled={busy !== null}>
                    {mine && busy?.how === "demo" ? "Creating demo wallet…" : "Use a testnet demo wallet"}
                  </button>
                  {importing === p.role ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void go(p.role, "import");
                      }}
                      style={{ display: "flex", flexDirection: "column", gap: 8 }}
                    >
                      <label className="field" htmlFor={`secret-${p.role}`}>
                        <span>Demo wallet secret key</span>
                        <span className="input-wrap">
                          <input id={`secret-${p.role}`} type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="S…" />
                        </span>
                      </label>
                      <button type="submit" className="btn btn-secondary btn-sm" disabled={busy !== null || !secret.trim()}>
                        {mine && busy?.how === "import" ? "Restoring…" : "Restore wallet"}
                      </button>
                    </form>
                  ) : (
                    <button type="button" className="btn btn-link btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => setImporting(p.role)}>
                      Restore a demo wallet from its secret key
                    </button>
                  )}
                  </>}
                </>
              )}
            </motion.div>
          );
        })}
      </div>
      {busy?.how === "demo" && (
        <Toast kind="pending" title="Setting up your testnet wallet">
          Funding it with 10,000 test XLM from Friendbot. Usually takes a few seconds.
        </Toast>
      )}
      {error && <Toast kind="error" title="Couldn't sign in">{error}</Toast>}
    </main>
  );
}
