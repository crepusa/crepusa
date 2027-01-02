// The attacks an independent reviewer proved on 2027-01-02, with the real deploy settings. Each one must now fail or lose money.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { bookName, perpName } = require("../scripts/names.cjs");
const U = (n) => ethers.parseUnits(Number(n).toFixed(6), 6), H = (n) => BigInt(Math.round(n * 1e6)), D = (v) => Number(v) / 1e6;
const MIN = 60, HOUR = 3600, MAX = ethers.MaxUint256, KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForTheRenterOnly1 renter@test";
const warp = async (s) => { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); };
const say = (...a) => process.env.SAY && console.log("       >", ...a);

async function market({ lp$ = 20_000 } = {}) {
  const S = await ethers.getSigners();
  const [arb, prov, a, b, c, lp, honest, honest2, atkProv] = S;
  const usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
  const book = await (await ethers.getContractFactory(bookName)).deploy(usdc, "H100", arb.address);
  const perp = await (await ethers.getContractFactory(perpName)).deploy(usdc, book, H(100_000), U(10_000));
  for (const s of S) { await usdc.mint(s.address, U(1_000_000)); await usdc.connect(s).approve(book, MAX); await usdc.connect(s).approve(perp, MAX); }
  let cur = 0;
  await book.connect(prov).post(U(2), 600);
  await warp(15 * MIN);
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) { try { await book.print(); } catch { await warp(15 * MIN); await book.print(); } try { await perp.poke(); } catch {} await warp(15 * MIN); } };
  await tick(5);
  if (lp$) await perp.connect(lp).deposit(U(lp$), 0);
  // the honest book reprices: old quote leaves, the new one is aged
  const reprice = async (to) => { const id = (await book.counts())[0]; await book.connect(prov).cancel(cur); await book.connect(prov).post(U(to), 600); cur = id; await tick(1); };
  const bal = async (...w) => { let t = 0n; for (const x of w) t += await usdc.balanceOf(x); return t; };
  return { S, usdc, book, perp, arb, prov, a, b, c, lp, honest, honest2, atkProv, tick, reprice, bal, cur: () => cur };
}
const px = async (perp) => D((await perp.mark())[0]);

describe("Second review (2027-01-02)", function () {
  this.timeout(120_000);

  it("1a. deposit at a vault value pushed down by the depositor's own straddle (no price move at all)", async () => {
    const { perp, a, b, c, lp, bal, tick } = await market();
    const t0 = await bal(a, b, c), v0 = await perp.vaultValue();
    for (let i = 0; i < 5; i++) {
      await perp.connect(a).open(false, H(5000), U(2100), 0);
      await perp.connect(b).open(true, H(5000), U(2100), MAX);
      if (!i) say("vault value", D(v0), "->", D(await perp.vaultValue()), "while the true value is", D(await perp.lpCash()));
      await perp.connect(c).deposit(U(40_000), 0);
      await perp.connect(b).close(0, 0); await perp.connect(a).close(MAX, 0);
    }
    await tick(97);
    await perp.connect(c).withdraw(await perp.shares(c), 0);
    const gain = (await bal(a, b, c)) - t0, l0 = await bal(lp);
    await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    say("attacker profit", D(gain), " honest LP gets", D((await bal(lp)) - l0), "of 20000");
    expect(gain).to.be.lte(0n);
  });

  for (const big of [60_000, 180_000]) it(`1c. same with a straddle held through a 12% move, depositing ${big}`, async () => {
    const { perp, a, b, c, lp, bal, tick, reprice } = await market();
    const t0 = await bal(a, b, c);
    await perp.connect(b).open(false, H(5000), U(2100), 0); await perp.connect(a).open(true, H(5000), U(2100), MAX);
    await reprice(1.76); await tick(8);
    say("vault value", D(await perp.vaultValue()), "cash", D(await perp.lpCash()));
    await perp.connect(c).deposit(U(big), 0); await perp.connect(a).close(0, 0); await perp.connect(b).close(MAX, 0);
    await tick(97); await perp.connect(c).withdraw(await perp.shares(c), 0);
    const gain = (await bal(a, b, c)) - t0, l0 = await bal(lp); await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    say("attacker profit", D(gain), " honest LP", D((await bal(lp)) - l0) - 20000); expect(gain).to.be.lte(0n);
  });

  it("1b. deposit just before a trader's loss is realized, and take most of it from the LPs who carried the risk", async () => {
    const { perp, a, c, lp, honest, bal, tick, reprice } = await market();
    await perp.connect(honest).open(true, H(4800), U(2100), MAX);
    await reprice(1.6);
    for (let i = 0; i < 20 && !(await perp.liquidatable(honest)); i++) await tick(1);
    expect(await perp.liquidatable(honest)).to.equal(true);
    const t0 = await bal(a, c);
    await perp.connect(c).deposit(U(180_000), 0); await perp.liquidate(honest); // by someone else: the reward is not part of this
    await tick(97); await perp.connect(c).withdraw(await perp.shares(c), 0);
    const gain = (await bal(a, c)) - t0, l0 = await bal(lp); await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    say("loss realized 2100; late depositor profit", D(gain), " honest LP profit", D((await bal(lp)) - l0) - 20000);
    expect(gain).to.be.lte(0n);
  });

  it("2a. a swarm of tiny quotes cannot push the honest quote out or freeze the market", async () => {
    const { book, perp, prov, honest, atkProv, tick } = await market();
    let posted = 0; for (let i = 0; i < 128; i++) { try { await book.connect(atkProv).post(U(1.99), 1); posted++; } catch { break; } }
    expect(posted).to.equal(127); expect((await book.quotes(0)).closed).to.equal(false);
    await book.connect(prov).post(U(2), 600); // and a real quote still gets in
    await perp.connect(honest).open(true, H(10), U(10), MAX); await tick(8);
    expect((await perp.mark())[1]).to.equal(true);
    say("gas in a full book: print", (await book.print.estimateGas()).toString(), "open", (await perp.connect(prov).open.estimateGas(true, H(10), U(10), MAX)).toString(), "close", (await perp.connect(honest).close.estimateGas(0, 0)).toString());
    expect(await perp.connect(prov).open.estimateGas(true, H(10), U(10), MAX)).to.be.lt(20_000_000n); // Robinhood Chain allows 32M per transaction
  });

  for (const evade of [false, true]) it(`2b. straddle through an honest move $2.00 -> $1.60, ${evade ? "freezing the book to escape the visible price" : "control: no freeze"}`, async () => {
    const { book, perp, a, b, atkProv, lp, bal, tick, reprice } = await market();
    const t0 = await bal(a, b, atkProv), v0 = await perp.lpCash();
    await perp.connect(b).open(false, H(5000), U(2100), 0); await perp.connect(a).open(true, H(5000), U(2100), MAX);
    await reprice(1.6); await book.print(); await perp.poke(); // full print at 1.60
    say("mark", await px(perp), "visible", D((await book.preview())[0]), "long exit now", D((await perp.closeQuote(a)).exitPrice));
    if (evade) {
      const first = Number((await book.counts())[0]); for (let i = 0; i < 128; i++) await book.connect(atkProv).post(U(1.59), 1).catch(() => {});
      expect((await book.quotes(first - 1)).closed).to.equal(false);
      await warp(15 * MIN); await book.print(); // thin: the visible price is gone
      say("after the freeze: mark", await px(perp), "long exit", D((await perp.closeQuote(a)).exitPrice));
    }
    await perp.connect(a).close(0, 0);
    if (evade) {
      await warp(15 * MIN);
    }
    await tick(20);
    await perp.connect(b).close(MAX, 0);
    const gain = (await bal(a, b, atkProv)) - t0;
    say("attacker total", D(gain), " vault", D((await perp.lpCash()) - v0));
    expect(gain).to.be.lte(0n);
  });

  it("2c. the same escape by renting 101 of the 600 honest hours (no eviction needed)", async () => {
    const { usdc, book, perp, prov, a, b, c, bal, tick, reprice } = await market();
    const t0 = await bal(a, b, c);
    await perp.connect(b).open(false, H(5000), U(2100), 0); await perp.connect(a).open(true, H(5000), U(2100), MAX);
    await reprice(1.6); await book.print(); await perp.poke();
    await book.connect(c).fill((await book.counts())[0] - 1n, 101, KEY);
    await warp(15 * MIN); await book.print(); await perp.connect(a).close(0, 0);
    await book.connect(prov).post(U(1.6), 600); await warp(15 * MIN); await tick(20); await perp.connect(b).close(MAX, 0);
    say("attacker total", D((await bal(a, b, c)) - t0), "after paying 161.6 for 101 real GPU-hours"); expect((await bal(a, b, c)) - t0).to.be.lte(0n);
  });

  for (const dir of ["down", "up"]) it(`3. open against a quote change that is on chain but younger than MIN_AGE / in its cancel delay (${dir})`, async () => {
    const { book, perp, prov, a, bal, tick } = await market();
    const t0 = await bal(a), v0 = await perp.lpCash(), up = dir === "up";
    await book.connect(prov).post(U(up ? 2.4 : 1.6), 600); await book.connect(prov).cancel(0); // public now
    await expect(perp.connect(a).open(up, H(4800), U(2100), up ? MAX : 0)).to.be.revertedWithCustomError(perp, "Cap"); // no margin left at the mark
    await perp.connect(a).open(up, H(2000), U(2100), up ? MAX : 0);
    say("entry", D((await perp.positions(a)).entry));
    await warp(15 * MIN); await tick(16); await perp.connect(a).close(up ? 0 : MAX, 0);
    say("trader profit", D((await bal(a)) - t0), " vault", D((await perp.lpCash()) - v0));
    expect((await bal(a)) - t0).to.be.lte(0n);
  });

  it("3b. straddle: drop the losing side while the new quote is still too young to count", async () => {
    const { book, perp, prov, a, b, bal, tick } = await market();
    const t0 = await bal(a, b);
    await perp.connect(b).open(false, H(5000), U(2100), 0); await perp.connect(a).open(true, H(5000), U(2100), MAX);
    await tick(4);
    await book.connect(prov).post(U(1.6), 600); await book.connect(prov).cancel(0); // public, not in preview()
    await perp.connect(a).close(0, 0); await warp(15 * MIN); await tick(16); await perp.connect(b).close(MAX, 0);
    say("attacker profit", D((await bal(a, b)) - t0)); expect((await bal(a, b)) - t0).to.be.lte(0n);
  });

  it("4. an LP cannot empty the vault behind two hedged sides, and a capped payout needs the trader's consent", async () => {
    const { perp, a, lp, honest, tick, reprice } = await market();
    await tick(97);
    await perp.connect(honest).open(true, H(4400), U(2200), MAX); await perp.connect(a).open(false, H(4400), U(2200), 0);
    const sh = await perp.shares(lp);
    await expect(perp.connect(lp).withdraw(sh, 0)).to.be.revertedWithCustomError(perp, "Cap");
    let left = sh; for (let k = 0; k < 20; k++) { try { await perp.connect(lp).withdraw(left / 4n, 0); left -= left / 4n; } catch { break; } }
    expect(await perp.lpCash()).to.be.gt(U(2100)); // a quarter of the $8,800 side stays
    await reprice(2.24); await tick(12);
    const q = await perp.closeQuote(honest);
    await expect(perp.connect(honest).close(0, q.equity + 1n)).to.be.revertedWithCustomError(perp, "Slippage");
    await perp.connect(honest).close(0, q.equity - U(20));
  });

  it("5. one share cannot be made dear: $1 of shares belongs to nobody, a gift to the vault does not hurt the next LP", async () => {
    const { perp, c, honest, usdc, tick } = await market({ lp$: 0 });
    await expect(perp.connect(c).deposit(U(1), 0)).to.be.revertedWithCustomError(perp, "Bad");
    await perp.connect(c).deposit(U(1000), 0); await tick(97);
    await perp.connect(c).withdraw((await perp.shares(c)) - 1n, 0); await perp.connect(c).donate(U(1000));
    await expect(perp.connect(honest).deposit(U(1500), U(1500))).to.be.revertedWithCustomError(perp, "Slippage");
    await perp.connect(honest).deposit(U(1500), 0); await tick(97);
    const h0 = await usdc.balanceOf(honest); await perp.connect(honest).withdraw(await perp.shares(honest), 0);
    expect((await usdc.balanceOf(honest)) - h0).to.be.gt(U(1499));
  });

  it("6. funding owed to the light side is not in the vault value, so an LP leaves without paying its share", async () => {
    const { perp, lp, c, honest, honest2, bal, tick } = await market({ lp$: 40_000 });
    await perp.connect(c).deposit(U(40_000), 0); const c0 = await bal(c), l0 = await bal(lp);
    await perp.connect(honest).open(true, H(4800), U(9000), MAX); await perp.connect(honest2).open(false, H(2400), U(5000), 0);
    await tick(96 * 15);
    await perp.connect(honest).close(0, 0);
    const owed = -(await perp.equityOf(honest2)).funding; say("funding owed to the short", D(owed), "vault cash", D(await perp.lpCash()), "vault value", D(await perp.vaultValue()));
    await perp.connect(c).withdraw(await perp.shares(c), 0); await perp.connect(honest2).close(MAX, 0); await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    say("same stake: first out", D((await bal(c)) - c0), "last out", D((await bal(lp)) - l0));
    expect((await bal(c)) - c0).to.be.lte((await bal(lp)) - l0 + owed / 20n);
  });

  it("10. the skew refund still owed to a long is not in the vault value: an LP leaves, then its long collects it", async () => {
    const { perp, a, b, c, lp, bal, tick } = await market({ lp$: 22_000 });
    const t0 = await bal(a, b, c); await perp.connect(c).deposit(U(100_000), 0); await tick(97);
    await perp.connect(b).open(false, H(5000), U(2100), 0); await perp.connect(a).open(true, H(5000), U(2100), MAX); await perp.connect(b).close(MAX, 0);
    const q = await perp.closeQuote(a); say("vault value", D(await perp.vaultValue()), "cash", D(await perp.lpCash()), "long is owed", D(q.pnl));
    await perp.connect(c).withdraw(await perp.shares(c), 0); await perp.connect(a).close(0, 0);
    const gain = (await bal(a, b, c)) - t0, l0 = await bal(lp); await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    say("attacker profit", D(gain), " honest LP", D((await bal(lp)) - l0) - 22000); expect(gain).to.be.lte(0n);
  });

  it("9. the vault always has an owner: the last LP leaves $1, and a wiped out vault can be refilled", async () => {
    const { perp, lp, a, bal, tick } = await market();
    await tick(97); await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    expect(await perp.totalShares()).to.equal(1_000_000n); expect(await perp.lpCash()).to.equal(U(1));
    await perp.connect(a).deposit(U(100), U(100)); await tick(97);
    const a0 = await bal(a); await perp.connect(a).withdraw(U(100), U(100)); expect((await bal(a)) - a0).to.equal(U(100));
    await perp.connect(a).donate(U(5)); expect(await perp.vaultValue()).to.equal(U(6));
  });
});
