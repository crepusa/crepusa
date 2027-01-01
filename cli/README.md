# crepusa-cli

The price of a GPU hour, set by quotes you can actually take, from your terminal.

Crepusa providers post binding H100 GPU-hour quotes backed by a 2× bond. Every 15 minutes the cheapest 500 fillable hours become the index, and a perpetual trades against it. Everything runs on Robinhood Chain in USDG.

```sh
node cli/bin/crepusa.mjs               # the index: last print, live preview, book size
node cli/bin/crepusa.mjs book          # open quotes, cheapest first
node cli/bin/crepusa.mjs prints 20     # the last 20 index prints
node cli/bin/crepusa.mjs perp          # perp mark, funding and open interest
node cli/bin/crepusa.mjs contracts     # contract addresses and explorer links
```

Add `--json` to any command for the raw data. `NO_COLOR=1` turns colours off.

Read only: nothing to sign, nothing to connect, no dependencies. It reads the CrepusaBook and CrepusaPerp contracts through `https://crepusa.xyz/rpc`. Set `CREPUSA_RPC` to use your own Robinhood Chain RPC.

- Site: https://crepusa.xyz
- App: https://crepusa.xyz/app

MIT
