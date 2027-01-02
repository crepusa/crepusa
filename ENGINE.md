# Crepusa engine

Two contracts on Robinhood Chain (mainnet, chain id 4663, gas in ETH), settled in USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` (6 decimals).

One market per deployment. The first is **H100 80GB SXM, 1 GPU-hour**.

## CrepusaBook: bonded quotes, fills and the index

Prices are USDG units per GPU-hour. Every rule below is a constant in `engine/contracts/CrepusaBook.sol`.

| Rule | Value |
|---|---|
| Bond behind a quote | 2 × price × hours |
| Endpoint deadline after a fill | 10 minutes |
| Heartbeat interval | at most 5 minutes |
| Cancel delay | 15 minutes |
| Blacklist after a slash | 7 days |
| Dispute window after delivery | 30 minutes |
| Print interval | 15 minutes |
| Index window | cheapest 500 fillable GPU-hours |
| Open quotes held at once | 128 |
| Smallest quote | price ≥ $0.01 per GPU-hour and price × hours ≥ $1 |
| Age before a quote counts in the index | 15 minutes |
| Unresolved dispute lapses | 3 days after the fill's end |

### Life of a quote

1. **post(price, hours)**: the provider locks the bond. The quote enters the book.
2. **fill(quoteId, hours, sshKey)**: a renter pays price × hours into escrow and hands over an OpenSSH public key. The fill's share of the bond (2 × its cost) is now tied to that fill.
3. **deliver(fillId, endpoint)**: within 10 minutes the provider publishes the endpoint (for example `ssh ubuntu@203.0.113.7 -p 22`). The renter's key is already on the machine, so only the renter can log in. Service time starts here.
4. **beat(fillId)**: at least every 5 minutes. Escrow streams to the provider up to the last beat; `claim` takes what has streamed.
5. **finish(fillId)**: after the hours run out with no missed beat, anyone can finish. The provider gets the rest of the payment and the fill's bond back.
6. **cancel / withdraw**: a cancel takes 15 minutes, and the quote stays fillable and in the index until then. Afterwards the provider calls `withdraw`, or anyone calls `sweep(quoteId)`; either way the bond on unfilled hours goes back to the provider.

When all 128 slots are taken, `post` first clears quotes whose cancel has run out. If the book is still full, the live quote worth the least (price × open hours) makes way for a bigger one (its bond goes back to its provider); a quote that is not bigger is refused. Size decides, so a swarm of tiny quotes cannot push real ones out.

If a payout fails (for example the stable token has frozen the address), the amount is recorded in `owed(address)` and the owner takes it later with `collect()`. A failed payout never blocks a slash or a finish.

### Slashing

Anyone can call `slash(fillId)` when the endpoint deadline or a heartbeat was missed. Then:

- the provider keeps pay for the minutes it proved (start to last beat);
- the renter gets the unearned payment back **plus the fill's whole 2× bond**;
- every other open quote from that provider is pulled (its bond on unfilled hours is returned) and the provider cannot post for 7 days.

A keeper earns nothing from a slash, so there is no incentive to slash anything but a real miss.

### Disputes

If the endpoint does not work, the renter can `dispute` within 30 minutes of delivery. The arbiter (a public address in the contract) calls `resolve(fillId, providerAtFault)`. Each rental can be disputed once.

- **At fault:** the served time is reset to zero and the fill is slashed as above.
- **Not at fault:** the fill runs on.
- **No ruling:** a dispute still open 3 days after the fill's end lapses; `finish` then pays the provider as usual (if it kept beating).

The arbiter has no other power over funds. It can hand its role to another address with `setArbiter`.

### The index

`print()` can be called by anyone once 15 minutes have passed since the last print. It:

1. takes every fillable quote (live, not past its cancel time, provider not blacklisted) that has been in the book for at least 15 minutes, so a quote cannot be posted, printed and pulled before anyone had the chance to take it;
2. picks the cheapest hours until 500 are counted (the last quote may count partly);
3. stores `index = Σ price × hours / Σ hours`, the depth counted, all fillable hours, and `thin = depth < 500`.

`preview()` returns what `print()` would store right now.

## CrepusaPerp: a perpetual on the index

Sizes use 6 decimals (1,000,000 = one GPU-hour). The vault is the counterparty to every position.

| Item | Rule |
|---|---|
| Mark | average of the last 4 prints (1 hour) |
| Live | all 4 prints are full (not thin, index > 0), the newest is at most 30 minutes old and the oldest at most 2 hours before it |
| Move limit | the mark moves at most 2% from the last good mark per full 15 minutes that have passed (about 8% an hour), however often it is poked, and at most 4 intervals at once after a quiet spell. The keeper calls `poke()` after every print to record the last good mark |
| Frozen | no new positions; `close` and `liquidate` use the last good mark |
| Entry price | the worst for the trader of the mark, the latest print, the live book (`preview()`) and the book as already announced (`upcoming()`: quotes too young to be printed count, quotes being cancelled do not), moved by the skew as below. The mark lags the book, so without this anyone could open on a move that is already visible |
| Live book | an open is refused while the live book has fewer than 500 fillable hours |
| Exit price | the worst for the trader of the mark, the last full print (however old, so thinning the book does not bring an older price back), a full live book and a full upcoming book, at most 20% from the mark, moved by the skew. `closeQuote(address)` shows it. Without this, a long and a short held together could close the losing side before the mark catches up. A profit is paid from the vault's cash; `minOut` in `close` refuses a payout that is cut short |
| Skew rule | price × (1 + average skew over the trade / skewScale), where skew = long size − short size |
| Fee | 0.10% of notional to the vault, on open and on close |
| Funding | accrues every second at (skew / maxSide) × 0.10% of notional per hour; the heavier side pays and the lighter side receives, with the vault in between |
| Leverage | notional ≤ 5 × margin, margin ≥ $1, and equity right after opening ≥ 10% of notional |
| Open interest | per side ≤ min(half the vault, sideCap), and ≤ `maxSide()` hours = 5% of skewScale. That keeps the whole price effect of skew under 5%, far inside the smallest margin, so a position cannot lose more than its margin to skew and leave the vault to pay its counterpart |
| Liquidation | when equity at the plain mark (no skew, no live book) < 5% of notional, so nobody can liquidate a healthy trader by opening the other side or posting an odd quote; 20% of what is left goes to the liquidator, the rest to the vault |
| Vault value | cash minus the unrealized profit of each side that is up; losses are only counted once realized (a loss can exceed the loser's margin). Deposits and withdrawals also count what the book already shows, on the side that favours the LPs who stay |
| LP deposit | priced with everything open counted, traders' losses and unpaid funding included, so a newcomer cannot buy into a loss that is about to be collected. `minShares` guards the price. $1 of the first deposit stays in the vault for good, so a share cannot be made absurdly dear. Refused while the vault is worth nothing and shares exist (`donate` can refill it); shares stay locked for 24 hours after the wallet's last deposit |
| LP withdraw | pays a share of cash minus everything traders are owed: winning sides, funding and the skew premium still to be paid back. `minOut` guards it. Refused if the net exposure (long size − short size) would be above half of what is left, or the larger side above four times what is left: in a hedged market the winners are paid first and need cash in the vault |

The deployment uses `skewScale = 100,000 GPU-hours` (so at most 5,000 hours per side) and `sideCap = $10,000` (immutable: kept small while the book is new and unaudited).

## Off-chain pieces

- `agent/provider.mjs` runs on the GPU machine:
  - installs the renter's key (tagged with the fill id);
  - delivers the endpoint;
  - beats every 3 minutes while `nvidia-smi` answers;
  - claims, finishes and removes the key at the end.

  If the health check fails it stops beating, and the fill becomes slashable. That is the point.
- `agent/keeper.mjs` prints every 15 minutes (an empty book is not printed twice in a row), pokes the perp, slashes missed deadlines, liquidates positions under maintenance and warns when its gas runs low. Anyone can run one.
- `site/` is the landing page and the app (`/app`). It reads the chain through `/rpc` and writes through the visitor's own wallet.

## Tests

`cd engine && npm test` runs 59 tests covering:

- full service;
- a missed delivery and a missed beat;
- the cancel delay;
- the index math, including thin books;
- disputes;
- input checks;
- the perp: freeze, profit and fee, funding direction, liquidation, thin-print freeze and the open-interest cap;
- the fixes from the December 2026 review: dead quotes swept, a full book making room, minimum quote size, young quotes left out of the index, the mark's move limit against fake prints, vault value per side, hedged positions not locking LPs, disputes lapsing and payouts to a frozen address;
- the hardening of 2026-12-30: repeated `poke()`, keeper outages, opening on a visible move, thin live book, LP lock, one dispute per rental;
- the review of 2027-01-02: two opposite wallets draining the vault through skew, forced liquidations, closing on a stale mark, LPs leaving before a visible loss, dust positions;
- the second review of 2027-01-02, with the real deployment settings: trading on a quote that is public but not yet counted, thinning the book to bring an old price back, swarms of tiny quotes, LPs joining just before a loss is collected or leaving before a debt is paid, share inflation, capped payouts;
- random use by 11 wallets with exact solvency checks after the actions (`FUZZ_STEPS` and `FUZZ_SEED` for longer or separate runs).

`agent/check-abi.mjs` checks that the agent ABI matches the compiled contracts, and that no output name collides with `Array.prototype` (ethers returns tuples as arrays).

## What is not in v1

- One market only. More GPU types mean more deployments of CrepusaBook.
- Heartbeats prove the machine answers `nvidia-smi`, not that the renter's workload is fast. Disputes cover a dead or wrong endpoint, not performance.
- The arbiter is one address at launch. Moving it to a multisig is a `setArbiter` call.
- The index is only as honest as the quotes in it. Cheap fake quotes are fillable by anyone (who then gets the GPU or the bond), they only count after 15 minutes, and the mark can move at most 2% per 15 minutes; a sustained, unfilled fake book can still drag the mark slowly. Keep `sideCap` and the vault small until the book has real depth.
- One trader with two wallets can hold both sides up to the caps and keep others out. It costs them margin and fees and takes nothing from the vault, but while the caps are small it is cheap.
- A provider can empty its own quote at once by filling it from a second wallet and not delivering. It gets its money back but is blacklisted, and the next print simply no longer sees that quote.
- A fake full-size quote can move exit prices by up to 20% until someone fills it. `limitPrice` protects a close, and liquidations ignore it.
- After a freeze the mark may catch up by up to 8% at once, so a position just above maintenance can end below zero; the vault carries that difference.
- The contracts have not had an outside audit.
