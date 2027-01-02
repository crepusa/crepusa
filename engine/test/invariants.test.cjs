// Random actions from many wallets; after each one the contracts must still hold every unit they owe.
//   FUZZ_STEPS=5000 FUZZ_SEED=7 npx hardhat test test/invariants.test.cjs
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { bookName, perpName } = require("../scripts/names.cjs");
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForTheRenterOnly1 renter@test", MAX = ethers.MaxUint256, U = (n) => ethers.parseUnits(n.toFixed(6), 6);
describe("Invariants", () => {
  for (const seed of process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : [1, 2, 3]) it(`the contracts stay solvent through random use (seed ${seed})`, async function () {
    this.timeout(300_000);
    let x = seed * 7919; const rnd = () => ((x = (x * 48271) % 2147483647) / 2147483647), int = (n) => Math.floor(rnd() * n);
    const S = (await ethers.getSigners()).slice(0, 12), arb = S[0], us = S.slice(1);
    const usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
    const book = await (await ethers.getContractFactory(bookName)).deploy(usdc, "H100", arb.address);
    const perp = await (await ethers.getContractFactory(perpName)).deploy(usdc, book, U(100000), U(1000000));
    const [B, P] = [await book.getAddress(), await perp.getAddress()];
    for (const s of us) { await usdc.mint(s.address, U(1e6)); await usdc.connect(s).approve(B, MAX); await usdc.connect(s).approve(P, MAX); }
    await book.connect(us[0]).post(U(2), 5000); await perp.connect(us[1]).deposit(U(50000), 0);
    const done = {}, go = async (k, f) => { try { await f(); done[k] = (done[k] || 0) + 1; } catch (e) { if (!/revert/i.test(e.message)) throw e; if (/panic/i.test(e.message)) throw new Error(`${k}: ${e.message}`); } };
    const steps = Number(process.env.FUZZ_STEPS || 700);
    for (let i = 0; i < steps; i++) {
      const w = us[int(us.length)], nQ = Number((await book.counts())[0]), nF = Number((await book.counts())[1]), f = int(Math.max(1, nF)), r = int(20);
      const px = 1 + rnd() * 3;
      if (r < 5) { await ethers.provider.send("evm_increaseTime", [[60, 240, 900, 900, 901, 90000][int(6)]]); await ethers.provider.send("evm_mine", []); await go("print", () => book.print()); await go("poke", () => perp.poke()); }
      else if (r === 5) await go("post", () => book.connect(w).post(U(px), 1 + int(900)));
      else if (r === 6) await go("cancel", () => book.connect(w).cancel(int(nQ)));
      else if (r === 7) await go("sweep", () => book.sweep(int(nQ)));
      else if (r === 8) await go("fill", () => book.connect(w).fill(int(nQ), 1 + int(3), KEY));
      else if (r === 9 && nF) { const o = await ethers.getSigner((await book.fills(f)).provider); await go("deliver", () => book.connect(o).deliver(f, "ssh a@b")); await go("beat", () => book.connect(o).beat(f)); await go("claim", () => book.connect(o).claim(f)); }
      else if (r === 10 && nF) { await go("slash", () => book.slash(f)); await go("finish", () => book.finish(f)); }
      else if (r === 11 && nF) { const o = await ethers.getSigner((await book.fills(f)).renter); await go("dispute", () => book.connect(o).dispute(f, "x")); if (rnd() < .7) await go("resolve", () => book.connect(arb).resolve(f, rnd() < .5)); }
      else if (r < 15) await go("open", () => perp.connect(w).open(rnd() < .5, U(1 + rnd() * 3000), U(1 + rnd() * 3000), rnd() < .5 ? MAX : 0));
      else if (r < 17) { const p = await perp.positions(w.address); await go("close", () => perp.connect(w).close(p.isLong ? 0 : MAX, 0)); }
      else if (r === 17) for (const t of us) { if (await perp.liquidatable(t)) await go("liquidate", () => perp.liquidate(t)); }
      else if (r === 18) await go("deposit", () => perp.connect(w).deposit(U(1 + rnd() * 5000), 0));
      else await go("withdraw", async () => perp.connect(w).withdraw((await perp.shares(w)) / BigInt(1 + int(3)), 0));

      let margin = 0n, L = 0n, Sh = 0n, sh = (await perp.totalShares()) ? 1000000n : 0n, fL = 0n, fS = 0n;
      for (const s of us) { const p = await perp.positions(s.address); margin += p.margin; if (p.isLong) { L += p.size; fL += p.size * p.fundingAt; } else { Sh += p.size; fS += p.size * p.fundingAt; } sh += await perp.shares(s.address); }
      expect(await usdc.balanceOf(P), "perp cash").to.equal((await perp.lpCash()) + margin);
      expect([await perp.longSize(), await perp.shortSize(), await perp.totalShares()], "perp totals").to.deep.equal([L, Sh, sh]);
      expect([await perp.longFunding(), await perp.shortFunding()], "funding totals").to.deep.equal([fL, fS]);
      if (i % 10 && i !== steps - 1) continue;
      let due = 0n; const c = await book.counts();
      for (let q = 0; q < Number(c[0]); q++) { const z = await book.quotes(q); due += 2n * z.price * z.hoursOpen; }
      for (let q = 0; q < Number(c[1]); q++) { const z = await book.fills(q); if (z.state < 3n) due += 3n * z.price * z.hoursBought - z.paid; }
      expect(await usdc.balanceOf(B), "book cash").to.equal(due);
    }
    console.log("      ", Object.entries(done).map(([k, v]) => `${k} ${v}`).join(", "));
    for (const k of ["open", "close", "fill", "slash", "deposit"]) expect(done[k] || 0, k).to.be.gt(0);
  });
});
