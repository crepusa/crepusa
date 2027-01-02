// Attacks found in the review of 2026-12-30. Each one worked against the contracts as inherited.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const U = (n) => ethers.parseUnits(String(n), 6), H = (n) => BigInt(Math.round(n * 1e6));
const MIN = 60, HOUR = 3600, MAX = ethers.MaxUint256;
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForTheRenterOnly1 renter@test";
const warp = async (s) => { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); };
const { bookName, perpName } = require("../scripts/names.cjs");

async function market() {
  const [arb, prov, prov2, renter, trader, lp, keeper] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
  const book = await (await ethers.getContractFactory(bookName)).deploy(usdc, "H100", arb.address);
  const perp = await (await ethers.getContractFactory(perpName)).deploy(usdc, book, H(100_000), U(1_000_000));
  for (const s of [prov, prov2, renter, trader, lp, keeper]) { await usdc.mint(s.address, U(1_000_000)); await usdc.connect(s).approve(book, MAX); await usdc.connect(s).approve(perp, MAX); }
  await book.connect(prov).post(U(2), 600);
  await warp(15 * MIN);
  for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
  await book.print(); await perp.poke(); await perp.connect(lp).deposit(U(100_000), 0);
  return { usdc, book, perp, arb, prov, prov2, renter, trader, lp, keeper };
}

describe("Hardening (2026-12-30)", () => {
  it("calling poke() many times in one interval cannot beat the 2% move limit", async () => {
    const { book, perp, prov2, keeper } = await market();
    await book.connect(prov2).post(U(0.01), 500);
    await warp(15 * MIN);
    for (let i = 0; i < 4; i++) { await book.print(); await perp.poke(); await warp(15 * MIN); }
    await book.print();
    const before = (await perp.mark()).price;
    for (let i = 0; i < 40; i++) await perp.connect(keeper).poke();
    expect((await perp.mark()).price).to.be.gte(before * 97n / 100n);
  });

  it("frequent poke() calls cannot hold the mark still either", async () => {
    const { book, perp, prov, prov2 } = await market();
    await book.connect(prov).cancel(0); await book.connect(prov2).post(U(3), 600);
    await warp(15 * MIN);
    for (let i = 0; i < 6; i++) { await book.print(); for (let k = 0; k < 3; k++) { await perp.poke(); await warp(5 * MIN); } }
    expect((await perp.mark()).price).to.be.gt(U(2) * 107n / 100n);
  });

  it("a keeper outage does not open the move limit wide", async () => {
    const { book, perp, prov, prov2 } = await market();
    await book.connect(prov).cancel(0); await book.connect(prov2).post(U(4), 600);
    await warp(24 * HOUR);
    for (let i = 0; i < 4; i++) { await book.print(); await warp(15 * MIN); }
    expect((await perp.mark()).price).to.be.lte(U(2) * 1081n / 1000n);
  });

  it("the lag between book and mark is not free money: a long pays the price the mark is heading to", async () => {
    const { usdc, book, perp, prov, prov2, trader } = await market();
    await book.connect(prov).cancel(0); await book.connect(prov2).post(U(2.2), 600);
    await warp(15 * MIN); // everyone can now see the next prints will be $2.20 while the mark still says $2.00
    const t0 = await usdc.balanceOf(trader);
    await perp.connect(trader).open(true, H(1_000), U(1_000), MAX);
    for (let i = 0; i < 9; i++) { await book.print(); await perp.poke(); await warp(15 * MIN); }
    await book.print();
    await perp.connect(trader).close(0, 0);
    expect((await usdc.balanceOf(trader)) - t0).to.be.lte(0n);
  });

  it("no position opens while the live book is thinner than the window", async () => {
    const { book, perp, prov, trader } = await market();
    await book.connect(prov).cancel(0); await warp(15 * MIN);
    await expect(perp.connect(trader).open(true, H(10), U(10), MAX)).to.be.revertedWithCustomError(perp, "Frozen");
  });

  it("a deposit cannot jump in for one realised loss and leave: LP money stays at least a day", async () => {
    const { perp, keeper, lp } = await market();
    await perp.connect(keeper).deposit(U(50_000), 0);
    const s = await perp.shares(keeper);
    await expect(perp.connect(keeper).withdraw(s, 0)).to.be.reverted;
    await warp(24 * HOUR);
    await perp.connect(keeper).withdraw(s, 0);
    await expect(perp.connect(lp).withdraw(0, 0)).to.be.reverted;
  });

  it("a renter gets one dispute per rental: a lost one cannot be reopened to block the provider's pay", async () => {
    const { book, arb, prov, renter } = await market();
    await book.connect(renter).fill(0, 2, KEY); await book.connect(prov).deliver(0, "ssh a@b");
    await book.connect(renter).dispute(0, "slow"); await book.connect(arb).resolve(0, false);
    await expect(book.connect(renter).dispute(0, "slow again")).to.be.reverted;
  });
});
