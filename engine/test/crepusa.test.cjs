const { expect } = require("chai");
const { ethers } = require("hardhat");

const U = (n) => ethers.parseUnits(String(n), 6); // stable units
const H = (n) => BigInt(Math.round(n * 1e6)); // perp size in GPU-hours
const MIN = 60, HOUR = 3600;
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICrepusaTestKeyForTheRenter renter@test";

async function warp(s) { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); }

async function setup() {
  const [arb, prov, prov2, renter, trader, lp, keeper] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
  const book = await (await ethers.getContractFactory("CrepusaBook")).deploy(usdc, "H100 80GB SXM, 1 GPU-hour", arb.address);
  const perp = await (await ethers.getContractFactory("CrepusaPerp")).deploy(usdc, book, H(100_000), U(1_000_000));
  for (const s of [prov, prov2, renter, trader, lp, keeper]) {
    await usdc.mint(s.address, U(1_000_000));
    await usdc.connect(s).approve(book, ethers.MaxUint256);
    await usdc.connect(s).approve(perp, ethers.MaxUint256);
  }
  return { usdc, book, perp, arb, prov, prov2, renter, trader, lp, keeper };
}

describe("CrepusaBook", () => {
  it("post, fill, deliver, beat, claim and finish pays the provider in full and returns the bond", async () => {
    const { usdc, book, prov, renter } = await setup();
    const p0 = await usdc.balanceOf(prov);
    await book.connect(prov).post(U(2), 10); // $2/h, 10 hours -> bond $40
    expect(p0 - (await usdc.balanceOf(prov))).to.equal(U(40));

    await book.connect(renter).fill(0, 2, KEY); // pays $4
    await book.connect(prov).deliver(0, "ssh ubuntu@203.0.113.7 -p 22");
    for (let i = 0; i < 12; i++) { await warp(4 * MIN); await book.connect(prov).beat(0); } // 48 min proven
    const earned = await book.earned(0);
    expect(earned).to.be.closeTo(U(4) * 48n / 120n, U(0.01));
    await book.connect(prov).claim(0);

    for (let i = 0; i < 18; i++) { await warp(4 * MIN); await book.connect(prov).beat(0); } // reaches the 2-hour end
    await expect(book.connect(prov).beat(0)).to.be.revertedWithCustomError(book, "Bad"); // nothing left to prove
    await book.finish(0); // anyone may finish
    // provider: -40 bond, +4 payment, +8 fill bond back; 8 hours (bond 32) still listed
    expect((await usdc.balanceOf(prov)) - p0).to.equal(U(4) + U(8) - U(40));
    await book.connect(prov).cancel(0);
    await warp(15 * MIN);
    await book.connect(prov).withdraw(0);
    expect((await usdc.balanceOf(prov)) - p0).to.equal(U(4));
  });

  it("no delivery in 10 minutes: renter gets the payment and twice its value back, provider is blacklisted and pulled", async () => {
    const { usdc, book, prov, renter } = await setup();
    await book.connect(prov).post(U(3), 5);
    await book.connect(prov).post(U(4), 5);
    await book.connect(renter).fill(0, 5, KEY); // $15
    const r0 = await usdc.balanceOf(renter);
    await expect(book.slash(0)).to.be.revertedWithCustomError(book, "TooEarly");
    await warp(10 * MIN + 1);
    await expect(book.connect(prov).deliver(0, "ssh x@y")).to.be.revertedWithCustomError(book, "TooLate");
    await expect(book.slash(0)).to.emit(book, "Slashed");
    expect((await usdc.balanceOf(renter)) - r0).to.equal(U(15) + U(30));
    expect((await book.activeQuotes()).length).to.equal(0); // second quote pulled
    await expect(book.connect(prov).post(U(1), 1)).to.be.revertedWithCustomError(book, "NotAllowed");
    await warp(7 * 24 * HOUR);
    await book.connect(prov).post(U(1), 1);
  });

  it("missed beat: proven time is paid, the rest and the bond go to the renter", async () => {
    const { usdc, book, prov, renter } = await setup();
    await book.connect(prov).post(U(6), 1);
    await book.connect(renter).fill(0, 1, KEY); // $6
    await book.connect(prov).deliver(0, "ssh ubuntu@198.51.100.2");
    await warp(5 * MIN - 2); await book.connect(prov).beat(0);
    await warp(5 * MIN - 2); await book.connect(prov).beat(0); // 10 min proven = $1
    const p0 = await usdc.balanceOf(prov), r0 = await usdc.balanceOf(renter);
    await warp(6 * MIN);
    await expect(book.connect(prov).beat(0)).to.be.revertedWithCustomError(book, "TooLate");
    await book.slash(0);
    const toProv = (await usdc.balanceOf(prov)) - p0;
    expect(toProv).to.be.closeTo(U(1), U(0.01));
    expect((await usdc.balanceOf(renter)) - r0).to.equal(U(6) - toProv + U(12));
  });

  it("a cancel takes 15 minutes: the quote stays fillable and in the index until then", async () => {
    const { book, prov, renter } = await setup();
    await book.connect(prov).post(U(2), 100);
    await warp(15 * MIN); // old enough to count in the index
    await book.connect(prov).cancel(0);
    await expect(book.connect(prov).withdraw(0)).to.be.revertedWithCustomError(book, "TooEarly");
    expect((await book.preview()).depth).to.equal(100n);
    await book.connect(renter).fill(0, 10, KEY);
    await warp(15 * MIN);
    expect((await book.preview()).depth).to.equal(0n);
    await expect(book.connect(renter).fill(0, 1, KEY)).to.be.revertedWithCustomError(book, "NotAllowed");
    await book.connect(prov).withdraw(0);
  });

  it("index = depth-weighted price of the cheapest 500 fillable hours, printed every 15 minutes", async () => {
    const { book, prov, prov2, keeper } = await setup();
    await book.connect(prov).post(U(2.0), 300);
    await book.connect(prov2).post(U(2.4), 400); // only 200 of these count
    await book.connect(prov).post(U(1.8), 100);
    await book.connect(prov2).post(U(9.0), 50); // above the window
    expect((await book.preview()).depth).to.equal(0n); // younger than MIN_AGE: not in the index yet
    await warp(15 * MIN);
    const v = await book.preview();
    // (1.8*100 + 2.0*300 + 2.4*100) / 500 = 2.04
    expect(v.index).to.equal(U(2.04));
    expect(v.depth).to.equal(500n);
    expect(v.open).to.equal(850n);
    await book.connect(keeper).print();
    await expect(book.print()).to.be.revertedWithCustomError(book, "TooEarly");
    await warp(15 * MIN);
    await book.print();
    const p = await book.prints(1);
    expect(p.thin).to.equal(false);
  });

  it("a book under 500 hours prints thin", async () => {
    const { book, prov } = await setup();
    await book.print();
    expect((await book.prints(0)).index).to.equal(0n);
    await book.connect(prov).post(U(2), 120);
    await warp(15 * MIN);
    await book.print();
    const p = await book.prints(1);
    expect(p.thin).to.equal(true);
    expect(p.depth).to.equal(120n);
    expect(p.index).to.equal(U(2));
  });

  it("dispute: the arbiter rules; at fault slashes with nothing earned, otherwise the fill runs on", async () => {
    const { usdc, book, arb, prov, renter } = await setup();
    await book.connect(prov).post(U(2), 4);
    await book.connect(renter).fill(0, 2, KEY);
    await book.connect(renter).fill(0, 2, KEY);
    await book.connect(prov).deliver(0, "ssh a@b");
    await book.connect(prov).deliver(1, "ssh a@b");
    await book.connect(renter).dispute(0, "connection refused");
    await book.connect(renter).dispute(1, "slow");
    await expect(book.connect(renter).resolve(0, true)).to.be.revertedWithCustomError(book, "NotAllowed");
    await warp(4 * MIN); await book.connect(prov).beat(0);
    await book.connect(arb).resolve(1, false);
    const r0 = await usdc.balanceOf(renter);
    await book.connect(arb).resolve(0, true);
    expect((await usdc.balanceOf(renter)) - r0).to.equal(U(4) + U(8));
  });

  it("refuses bad input", async () => {
    const { book, prov, renter } = await setup();
    await expect(book.connect(prov).post(0, 1)).to.be.revertedWithCustomError(book, "Bad");
    await book.connect(prov).post(U(1), 2);
    await expect(book.connect(prov).fill(0, 1, KEY)).to.be.revertedWithCustomError(book, "NotAllowed");
    await expect(book.connect(renter).fill(0, 3, KEY)).to.be.revertedWithCustomError(book, "Bad");
    await expect(book.connect(renter).fill(0, 1, "short")).to.be.revertedWithCustomError(book, "Bad");
    await book.connect(renter).fill(0, 1, KEY);
    await expect(book.connect(renter).deliver(0, "ssh x@y")).to.be.revertedWithCustomError(book, "NotAllowed");
  });
});

describe("CrepusaPerp", () => {
  async function liveMarket(price = 2) {
    const ctx = await setup();
    const { book, prov, perp, lp } = ctx;
    await book.connect(prov).post(U(price), 600);
    for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
    await book.print();
    await perp.connect(lp).deposit(U(100_000), 0);
    return ctx;
  }

  it("is frozen until four good prints exist", async () => {
    const { book, perp, prov, trader, lp } = await setup();
    await perp.connect(lp).deposit(U(1000), 0);
    await expect(perp.connect(trader).open(true, H(10), U(10), U(100))).to.be.revertedWithCustomError(perp, "Frozen");
    await book.connect(prov).post(U(2), 600);
    await warp(15 * MIN);
    for (let i = 0; i < 3; i++) { await book.print(); await warp(15 * MIN); }
    expect((await perp.mark()).live).to.equal(false);
    await book.print();
    const m = await perp.mark();
    expect(m.live).to.equal(true);
    expect(m.price).to.equal(U(2));
  });

  it("a long profits when the index rises, pays a fee and respects leverage", async () => {
    const { usdc, book, perp, prov2, trader } = await liveMarket(2);
    await expect(perp.connect(trader).open(true, H(1000), U(100), U(100))).to.be.revertedWithCustomError(perp, "Cap"); // $2000 on $100 = 20x
    await perp.connect(trader).open(true, H(1000), U(500), U(3)); // ~$2000 at 4x
    const t0 = await usdc.balanceOf(trader);
    // cheaper supply leaves, a pricier book sets a higher index
    await book.connect((await ethers.getSigners())[1]).cancel(0);
    await warp(16 * MIN);
    await book.connect(prov2).post(U(2.5), 600);
    // the mark follows at most 2% per print interval: about 3 hours to catch up with a 25% move
    for (let i = 0; i < 14; i++) { await warp(15 * MIN); await book.print(); await perp.poke(); }
    expect((await perp.mark()).price).to.equal(U(2.5));
    await perp.connect(trader).close(0, 0);
    const gain = (await usdc.balanceOf(trader)) - t0;
    expect(gain).to.be.greaterThan(U(500) + U(400)); // margin back plus most of the $500 move
  });

  it("the heavy side pays funding", async () => {
    const { perp, trader, keeper } = await liveMarket(2);
    await perp.connect(trader).open(true, H(2000), U(2000), U(3));
    await perp.connect(keeper).open(false, H(500), U(500), 0);
    expect(await perp.fundingRate()).to.be.greaterThan(0n);
    await warp(24 * HOUR);
    const longF = (await perp.equityOf(trader.address)).funding;
    const shortF = (await perp.equityOf(keeper.address)).funding;
    expect(longF).to.be.greaterThan(0n); // long pays
    expect(shortF).to.be.lessThan(0n); // short receives
  });

  it("liquidates a position under 5% maintenance", async () => {
    const { book, perp, trader, keeper, prov2, usdc } = await liveMarket(2);
    await perp.connect(trader).open(true, H(1000), U(420), U(3)); // ~4.8x
    await book.connect((await ethers.getSigners())[1]).cancel(0);
    await warp(16 * MIN);
    await book.connect(prov2).post(U(1.6), 600);
    for (let i = 0; i < 14; i++) { await warp(15 * MIN); await book.print(); await perp.poke(); }
    await expect(perp.connect(keeper).liquidate(keeper.address)).to.be.revertedWithCustomError(perp, "Bad");
    const k0 = await usdc.balanceOf(keeper);
    await perp.connect(keeper).liquidate(trader.address);
    expect((await perp.positions(trader.address)).size).to.equal(0n);
    expect(await usdc.balanceOf(keeper)).to.be.greaterThanOrEqual(k0);
  });

  it("a thin print freezes new positions; closes still work at the last good mark", async () => {
    const { book, perp, trader, keeper } = await liveMarket(2);
    await perp.connect(trader).open(true, H(100), U(100), U(3));
    await book.connect((await ethers.getSigners())[1]).cancel(0);
    await warp(16 * MIN);
    await book.print(); // empty book -> thin
    expect((await perp.mark()).live).to.equal(false);
    await expect(perp.connect(keeper).open(true, H(10), U(10), U(3))).to.be.revertedWithCustomError(perp, "Frozen");
    await perp.connect(trader).close(0, 0);
  });

  it("caps open interest at half the vault", async () => {
    const { perp, trader } = await liveMarket(2);
    await expect(perp.connect(trader).open(true, H(30_000), U(20_000), U(10))).to.be.revertedWithCustomError(perp, "Cap"); // $60k > $50k
  });
});

describe("Audit fixes (2026-12-20)", () => {
  async function honestPerp() {
    const ctx = await setup();
    const { book, prov, perp, lp } = ctx;
    await book.connect(prov).post(U(2), 600);
    await warp(15 * MIN);
    for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
    await book.print();
    await perp.poke();
    await perp.connect(lp).deposit(U(100_000), 0);
    return ctx;
  }

  it("dead quotes cannot brick the book: sweep and post clear them, the bond goes back to the owner", async () => {
    const { usdc, book, prov, prov2, keeper } = await setup();
    for (let i = 0; i < 128; i++) { await book.connect(prov2).post(U(0.01), 100); await book.connect(prov2).cancel(i); }
    await expect(book.connect(prov).post(U(0.01), 100)).to.be.revertedWithCustomError(book, "BookFull"); // still in their cancel delay
    await warp(15 * MIN);
    const b0 = await usdc.balanceOf(prov2);
    await expect(book.connect(keeper).sweep(0)).to.emit(book, "Withdrawn"); // anyone
    expect((await usdc.balanceOf(prov2)) - b0).to.equal(U(2)); // bond of 0.01 x 100 x 2 back to the owner
    await book.connect(prov).post(U(2), 100); // takes the freed slot
    await book.connect(prov).post(U(2.1), 100); // book full again: the 127 dead quotes are cleared
    expect((await book.activeQuotes()).length).to.equal(2);
    await expect(book.connect(keeper).sweep(1)).to.be.revertedWithCustomError(book, "TooEarly"); // already closed
  });

  it("a full book of live quotes: a bigger quote replaces the smallest one, tiny ones cannot push others out", async () => {
    const { book, prov, prov2 } = await setup();
    for (let i = 0; i < 128; i++) await book.connect(prov2).post(U(i === 77 ? 2 : 3), 1);
    await expect(book.connect(prov).post(U(1.99), 1)).to.be.revertedWithCustomError(book, "BookFull");
    await book.connect(prov).post(U(2), 600);
    expect((await book.quotes(77)).closed).to.equal(true); // the $2 quote made way
    await expect(book.connect(prov2).post(U(1.9), 1)).to.be.revertedWithCustomError(book, "BookFull");
    expect((await book.quotes(128)).closed).to.equal(false);
  });

  it("quotes under $0.01/h or worth under $1 are refused", async () => {
    const { book, prov } = await setup();
    await expect(book.connect(prov).post(1, 500)).to.be.revertedWithCustomError(book, "Bad");
    await expect(book.connect(prov).post(U(0.5), 1)).to.be.revertedWithCustomError(book, "Bad");
    await book.connect(prov).post(U(0.01), 100);
  });

  it("a quote posted and printed in the same block does not move the index", async () => {
    const { book, prov2 } = await honestPerp();
    await warp(15 * MIN);
    await book.connect(prov2).post(U(0.01), 500);
    await book.print();
    const n = (await book.counts())[2];
    expect((await book.prints(n - 1n)).index).to.equal(U(2));
  });

  it("the mark moves at most 2% per print interval, so fake cheap prints cannot drain the vault", async () => {
    const { usdc, book, perp, prov2, trader } = await honestPerp();
    const t0 = await usdc.balanceOf(trader);
    await perp.connect(trader).open(false, H(5_000), U(5_000), 0);
    // an attacker keeps 500 h at $0.01 in the book for an hour (nobody fills them) and prints
    await book.connect(prov2).post(U(0.01), 500);
    await warp(15 * MIN);
    for (let i = 0; i < 4; i++) { await book.print(); await perp.poke(); await warp(15 * MIN); }
    const [m] = await perp.mark();
    expect(m).to.be.gte(U(2) * 90n / 100n); // an hour of fake prints: at most ~8% (it would be $0.01 without the clamp)
    await perp.connect(trader).close(ethers.MaxUint256, 0);
    const profit = (await usdc.balanceOf(trader)) - t0;
    expect(profit).to.be.lt(U(2_500)); // the old contract paid out about $9,990 here
  });

  it("vault value does not count one trader's unrealized loss against another's gain", async () => {
    const { book, perp, prov, prov2, trader, lp, keeper } = await honestPerp();
    await perp.connect(trader).open(true, H(5_000), U(3_000), ethers.MaxUint256);
    await perp.connect(keeper).open(false, H(5_000), U(3_000), 0);
    const cash = await perp.lpCash();
    await book.connect(prov).cancel(0);
    await book.connect(prov2).post(U(3), 600);
    await warp(15 * MIN);
    for (let i = 0; i < 6; i++) { await book.print(); await perp.poke(); await warp(15 * MIN); }
    const [m] = await perp.mark();
    expect(m).to.be.gt(U(2.2));
    expect(await perp.vaultValue()).to.be.lt(cash); // the long's gain is a claim on the vault; the short's loss is not cash yet
  });

  it("hedged positions do not lock LP withdrawals", async () => {
    const { perp, trader, keeper, lp } = await honestPerp();
    await perp.connect(trader).open(true, H(5_000), U(8_000), ethers.MaxUint256);
    await perp.connect(keeper).open(false, H(5_000), U(8_000), 0);
    await warp(24 * HOUR); // LP money stays a day
    const s = await perp.shares(lp);
    await perp.connect(lp).withdraw(s * 9n / 10n, 0); // net exposure is ~0
  });

  it("an unresolved dispute lapses 3 days after the end; finish then pays the provider", async () => {
    const { usdc, book, prov, renter } = await setup();
    await book.connect(prov).post(U(2), 1);
    await book.connect(renter).fill(0, 1, KEY);
    await book.connect(prov).deliver(0, "ssh x@y");
    await book.connect(renter).dispute(0, "does not work");
    for (let i = 0; i < 15; i++) { await warp(4 * MIN); await book.connect(prov).beat(0); }
    await expect(book.finish(0)).to.be.revertedWithCustomError(book, "TooEarly");
    await warp(3 * 24 * HOUR);
    const p0 = await usdc.balanceOf(prov);
    await book.finish(0);
    expect((await usdc.balanceOf(prov)) - p0).to.equal(U(2) + U(4));
  });

  it("a frozen renter does not block the slash; their refund waits in owed", async () => {
    const { usdc, book, prov, renter, keeper } = await setup();
    await book.connect(prov).post(U(3), 5);
    await book.connect(renter).fill(0, 5, KEY);
    await warp(10 * MIN + 1);
    await usdc.freeze(renter.address, true);
    await expect(book.connect(keeper).slash(0)).to.emit(book, "Owed");
    expect(await book.owed(renter)).to.equal(U(15) + U(30));
    await usdc.freeze(renter.address, false);
    const r0 = await usdc.balanceOf(renter);
    await book.connect(renter).collect();
    expect((await usdc.balanceOf(renter)) - r0).to.equal(U(45));
  });
});
