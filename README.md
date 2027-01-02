![Crepusa](docs/banner.png)

# Crepusa

The price of a GPU hour, set by quotes you can actually take.

Providers post binding GPU-hour quotes backed by a 2× bond. Anyone can fill them. Every 15 minutes, the cheapest 500 fillable hours become the index, and a perpetual trades against that index.

Everything runs on Robinhood Chain in USDG.

- Site: https://crepusa.xyz
- App: https://crepusa.xyz/app
- X: [@usecrepusa](https://x.com/usecrepusa)
- Spec: [ENGINE.md](ENGINE.md)

## Contracts (Robinhood Chain, chain 4663)

| Contract | Address |
|---|---|
| CrepusaBook | not deployed yet |
| CrepusaPerp | not deployed yet |
| USDG | [`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`](https://robinhoodchain.blockscout.com/address/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168) |

A keeper prints the index every 15 minutes. The book fills as GPU providers post quotes; until 500 fillable hours are listed, prints are flagged thin and the perp stays frozen.

## Repository

| Path | What it is |
|---|---|
| `engine/contracts/CrepusaBook.sol` | quotes, bonds, fills, streaming escrow, heartbeats, slashing, disputes, index prints |
| `engine/contracts/CrepusaPerp.sol` | perpetual on the index: 1-hour TWAP mark, skew pricing, funding, LP vault, caps, freeze |
| `engine/test/` | Hardhat tests |
| `agent/provider.mjs` | runs on a GPU machine: installs renter keys, delivers, beats, claims, finishes |
| `agent/keeper.mjs` | prints the index and slashes missed deadlines |
| `site/` | landing page and app (static, no build step) |
| `cli/` | `node cli/bin/crepusa.mjs`: the index, the book and the perp from your terminal (read only) |

## From your terminal

```sh
node cli/bin/crepusa.mjs           # the index
node cli/bin/crepusa.mjs book      # open quotes, cheapest first
node cli/bin/crepusa.mjs perp      # mark, funding, open interest
```

## Run the tests

```sh
cd engine
npm install
npm test
```

## Rent out a GPU

1. Make a wallet for the provider and fund it with a little ETH (gas) and USDG (bond) on Robinhood Chain.
2. On the GPU machine, check that `nvidia-smi` works and SSH is reachable from outside.
3. Give renters a login of their own. They must never log in as the user that runs the agent, or they could read its key:

```sh
sudo useradd -m -s /bin/bash renter
sudo install -d -o "$USER" -m 755 /var/lib/crepusa
install -m 644 /dev/null /var/lib/crepusa/renter_keys      # the agent writes the renters' public keys here

# sshd reads that file for the renter user only
printf 'Match User renter\n  AuthorizedKeysFile none\n  AuthorizedKeysCommand /usr/bin/cat /var/lib/crepusa/renter_keys\n  AuthorizedKeysCommandUser nobody\n  PasswordAuthentication no\n' | sudo tee /etc/ssh/sshd_config.d/90-crepusa.conf
sudo sshd -t && sudo systemctl reload ssh                 # "sshd" on Fedora and RHEL

# lets the agent end a renter's session when the hours run out
echo "$USER ALL=(root) NOPASSWD: /usr/bin/pkill -KILL -u renter" | sudo tee /etc/sudoers.d/crepusa
```

4. Put the provider wallet's private key in `~/.crepusa-provider/key` (`chmod 600`) and start the agent:

```sh
cd agent && npm install
CREPUSA_BOOK=<CrepusaBook address> \
AUTHORIZED_KEYS=/var/lib/crepusa/renter_keys \
RENTER_USER=renter \
ENDPOINT="ssh renter@<public ip> -p 22" \
node provider.mjs
```

5. Post a quote at https://crepusa.xyz/app from the same wallet.

Keep the agent running for as long as you have open fills: a missed heartbeat sends the bond to the renter.

## Rent a GPU

1. Open https://crepusa.xyz/app and pick a quote.
2. Paste your SSH public key and pay.
3. The endpoint appears under **My fills** within 10 minutes. If it does not, press **Slash**: you get your payment back plus twice its value.

## Run a keeper

```sh
cd agent && npm install
CREPUSA_BOOK=<CrepusaBook address> KEEPER_KEY_FILE=~/.crepusa-keeper/key node keeper.mjs
```

## License

MIT
