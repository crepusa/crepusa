// Attacks found in the review of 2027-01-02. Each one worked against the contracts as they were before it.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { bookName, perpName } = require("../scripts/names.cjs");
const U = (n) => ethers.parseUnits(String(n), 6), H = (n) => BigInt(Math.round(n * 1e6)), MIN = 60, HOUR = 3600, MAX = ethers.MaxUint256;
const warp = async (s) => { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); };

async function market() {
  const [arb, prov, prov2, a, b, lp, lp2] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
  const book = await (await ethers.getContractFactory(bookName)).deploy(usdc, "H100", arb.address);
  const perp = await (await ethers.getContractFactory(perpName)).deploy(usdc, book, H(100_000), U(1_000_000));
  for (const s of [prov, prov2, a, b, lp, lp2]) { await usdc.mint(s.address, U(1_000_000)); await usdc.connect(s).approve(book, MAX); await usdc.connect(s).approve(perp, MAX); }
  await book.connect(prov).post(U(2), 600);
  await warp(15 * MIN);
  for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
  await book.print(); await perp.poke(); await perp.connect(lp).deposit(U(50_000), 0); await perp.connect(lp2).deposit(U(50_000), 0);
  // the book moves from $2.00 to `to`: the old quote leaves, the new one is old enough to count
  const moveBook = async (to) => { await book.connect(prov).cancel(0); await book.connect(prov2).post(U(to), 600); await warp(15 * MIN); };
  const settle = async (n = 9) => { for (let i = 0; i < n; i++) { await book.print(); await perp.poke(); await warp(15 * MIN); } await book.print(); await perp.poke(); };
  return { usdc, book, perp, prov, prov2, a, b, lp, lp2, moveBook, settle };
}

describe("Review (2027-01-02)", () => {
  it("two opposite positions cannot take money from the vault while the price stands still", async () => {
    const { usdc, perp, a, b } = await market();
    const total = async () => (await usdc.balanceOf(a)) + (await usdc.balanceOf(b)), t0 = await total(), v0 = await perp.vaultValue();
    for (const order of [[a, b], [b, a]]) {
      await perp.connect(a).open(true, H(5_000), U(2_100), MAX); await perp.connect(b).open(false, H(5_000), U(2_100), 0);
      for (const w of order) await perp.connect(w).close(w === a ? 0 : MAX, 0);
    }
    expect((await total()) - t0).to.be.lt(0n);
    expect(await perp.vaultValue()).to.be.gt(v0);
  });

  it("opening the other side cannot make a healthy trader liquidatable", async () => {
    const { perp, a, b } = await market();
    await perp.connect(a).open(true, H(1_000), U(410), MAX);
    await perp.connect(b).open(false, H(5_000), U(5_000), 0);
    expect(await perp.liquidatable(a)).to.equal(false);
  });

  it("one side holds at most 5% of the skew scale", async () => {
    const { perp, a } = await market();
    expect(await perp.maxSide()).to.equal(H(5_000));
    await expect(perp.connect(a).open(true, H(5_001), U(5_000), MAX)).to.be.revertedWithCustomError(perp, "Cap");
  });

  for (const to of [2.2, 1.8]) it(`a long and a short held together cannot take the lag from the vault (book goes to $${to})`, async () => {
    const { usdc, perp, a, b, moveBook, settle } = await market();
    const total = async () => (await usdc.balanceOf(a)) + (await usdc.balanceOf(b)), t0 = await total();
    await perp.connect(a).open(true, H(5_000), U(5_000), MAX); await perp.connect(b).open(false, H(5_000), U(5_000), 0);
    await moveBook(to); // everyone sees the move, the mark does not yet
    const [loser, winner] = to > 2 ? [b, a] : [a, b];
    await perp.connect(loser).close(loser === a ? 0 : MAX, 0);
    await settle();
    await perp.connect(winner).close(winner === a ? 0 : MAX, 0);
    expect((await total()) - t0).to.be.lte(0n);
  });

  it("an LP cannot withdraw at the old mark and leave a visible loss to the others", async () => {
    const { usdc, book, perp, a, lp, lp2, moveBook, settle } = await market();
    await perp.connect(a).open(true, H(5_000), U(5_000), MAX);
    await warp(24 * HOUR); for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
    await moveBook(2.3);
    const b0 = await usdc.balanceOf(lp), b1 = await usdc.balanceOf(lp2);
    await perp.connect(lp).withdraw(await perp.shares(lp), 0);
    await settle(); await perp.connect(a).close(0, 0);
    await perp.connect(lp2).withdraw(await perp.shares(lp2), 0);
    const first = (await usdc.balanceOf(lp)) - b0, second = (await usdc.balanceOf(lp2)) - b1;
    expect(first).to.be.lte(second + U(50)); // leaving first is not worth more than staying (fees aside)
  });

  it("a deposit does not get shares at a price everyone can see is too low", async () => {
    const { perp, a, lp, lp2, moveBook, settle } = await market();
    await perp.connect(a).open(true, H(5_000), U(5_000), MAX);
    await moveBook(2.4); await settle(10); // the long is well up, and the vault value is lower for it
    const before = await perp.shares(lp2);
    expect(await perp.vaultValue()).to.be.lt(await perp.lpCash());
    await perp.connect(lp2).deposit(U(1_000), 0);
    const got = (await perp.shares(lp2)) - before;
    await perp.connect(a).close(0, 0); // whatever the long takes or pays back, the newcomer must not have gained from it
    expect(got * (await perp.vaultValue()) / (await perp.totalShares())).to.be.lte(U(1_001));
    expect(await perp.shares(lp)).to.equal(U(49_999)); // $1 stays in the vault for good
  });

  it("a fake cheap book cannot liquidate a long, and moves its exit by 20% at most", async () => {
    const { book, perp, a, prov2 } = await market();
    await perp.connect(a).open(true, H(100), U(100), MAX);
    const mark = (await perp.mark()).price;
    await book.connect(prov2).post(U(0.01), 500); await warp(15 * MIN); // enters the window; the next print would be about one cent
    expect(await perp.liquidatable(a)).to.equal(false);
    const q = await perp.closeQuote(a);
    expect(q.exitPrice).to.be.gte(mark * 795n / 1000n);
    expect((await perp.equityOf(a)).exitPrice).to.be.gt(q.exitPrice);
  });

  it("a thin book or a stale print does not move the exit price", async () => {
    const { book, perp, prov, prov2, a } = await market();
    await perp.connect(a).open(true, H(100), U(100), MAX);
    await book.connect(prov).cancel(0); await book.connect(prov2).post(U(1), 100); await warp(31 * MIN);
    expect((await perp.closeQuote(a)).exitPrice).to.be.gte((await perp.mark()).price); // the mark, plus this trade's own skew
  });

  it("dust positions are refused", async () => {
    const { perp, a } = await market();
    await expect(perp.connect(a).open(true, 1n, 1n, MAX)).to.be.revertedWithCustomError(perp, "Bad");
  });
});
