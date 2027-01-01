#!/usr/bin/env node
// crepusa: the GPU-hour index on Robinhood Chain, from your terminal.
// Read only. It reads the CrepusaBook and CrepusaPerp contracts straight from the chain. No keys, no signatures, no dependencies.
const SITE = (process.env.CREPUSA_SITE || 'https://crepusa.xyz').replace(/\/$/, '')
const RPC = process.env.CREPUSA_RPC || SITE + '/rpc'
const args = process.argv.slice(2), json = args.includes('--json'), pos = args.filter((a) => !a.startsWith('-')), cmd = pos[0] || 'index'
const tty = process.stdout.isTTY && !process.env.NO_COLOR
const rgb = (r, g, b) => (s) => (tty ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m` : s)
const accent = rgb(255, 168, 115), sand = rgb(255, 214, 176), ok = rgb(127, 194, 139), bad = rgb(212, 106, 106)
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s), bold = (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s)
const vis = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').length
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - vis(s)))
const lpad = (s, w) => ' '.repeat(Math.max(0, w - vis(s))) + s
const usd = (v, d = 2) => '$' + (Number(v) / 1e6).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
const hrs = (v) => (Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })
const n = (x) => Number(x).toLocaleString('en-US')
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4)
const ago = (t) => { const s = Math.max(1, Math.round(Date.now() / 1000 - Number(t))); return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + 'm ago' : s < 172800 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago' }

// ---------------------------------------------------------------- chain
let rid = 0
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'crepusa-cli' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(30_000) })
  const j = await r.json().catch(() => ({}))
  if (j.error) throw new Error(j.error.message || 'RPC error')
  if (!r.ok) throw new Error(`RPC HTTP ${r.status}`)
  return j.result
}
const arg = (v) => BigInt(v).toString(16).padStart(64, '0')
async function call(to, sel, ...a) {
  const out = await rpc('eth_call', [{ to, data: sel + a.map(arg).join('') }, 'latest'])
  if (!out || out === '0x') throw new Error('empty answer from ' + to)
  return out
}
const W = (hex, i) => BigInt('0x' + hex.slice(2 + i * 64, 2 + (i + 1) * 64))
const S = (hex, i) => BigInt.asIntN(256, W(hex, i))
const A = (hex, i) => '0x' + hex.slice(2 + i * 64 + 24, 2 + (i + 1) * 64)
const SEL = {
  preview: '0xefae2305', counts: '0x817cc1ea', prints: '0x873e1db8', quotes: '0xa61cf0d4', activeQuotes: '0x1caab1c3', fillableHours: '0x492306c1',
  mark: '0x8c0d0c29', fundingRate: '0x41d3c84c', longSize: '0xcd70796e', shortSize: '0xc715f893', vaultValue: '0x8c21c9e1', sideCap: '0xfa264b18',
}

async function deployment() {
  let dep
  if (process.env.CREPUSA_DEPLOYMENT) dep = JSON.parse((await import('node:fs')).readFileSync(process.env.CREPUSA_DEPLOYMENT, 'utf8'))
  else {
    const r = await fetch(SITE + '/deployment.json', { headers: { 'user-agent': 'crepusa-cli' }, signal: AbortSignal.timeout(20_000) }).catch(() => null)
    dep = r && r.ok ? await r.json().catch(() => null) : null
  }
  if (!dep || !dep.book) {
    const e = new Error(`The Crepusa contracts are not on Robinhood Chain yet. See ${SITE} for the launch.`); e.soon = true; throw e
  }
  dep.explorer = dep.explorer || 'https://robinhoodchain.blockscout.com'
  return dep
}

async function lastPrints(dep, k) {
  const nP = W(await call(dep.book, SEL.counts), 2), out = []
  for (let i = nP - 1n; i >= 0n && out.length < k; i--) {
    const p = await call(dep.book, SEL.prints, i)
    out.push({ id: Number(i), at: Number(W(p, 0)), index: W(p, 1), depth: Number(W(p, 2)), open: Number(W(p, 3)), thin: W(p, 4) === 1n })
  }
  return out
}

// ---------------------------------------------------------------- commands
function help() {
  console.log(`${accent(bold('crepusa'))} ${dim('· the price of a GPU hour, set by quotes you can actually take')}

  npx crepusa-cli               the index: last print, live preview, book size
  npx crepusa-cli book          open quotes, cheapest first
  npx crepusa-cli prints [n]    the last n index prints (default 10)
  npx crepusa-cli perp          perp mark, funding and open interest
  npx crepusa-cli contracts     contract addresses and explorer links
  add --json to any command for the raw data

  ${dim('Read only. Nothing to sign, nothing to connect. Robinhood Chain via ' + SITE)}`)
}

async function index() {
  const dep = await deployment()
  const [pv, c, last] = await Promise.all([call(dep.book, SEL.preview), call(dep.book, SEL.counts), lastPrints(dep, 1)])
  const live = { index: W(pv, 0), depth: Number(W(pv, 1)), open: Number(W(pv, 2)) }
  const counts = { quotes: Number(W(c, 0)), fills: Number(W(c, 1)), prints: Number(W(c, 2)), activeQuotes: Number(W(c, 3)) }
  const p = last[0]
  if (json) return out({ market: dep.market, lastPrint: p || null, preview: live, counts })
  console.log('\n  ' + accent(bold('CREPUSA INDEX')) + '  ' + dim(dep.market || 'H100 80GB SXM, 1 GPU-hour'))
  if (p) {
    console.log('\n  ' + bold(sand(p.index > 0n ? usd(p.index, 3) : 'no supply')) + dim(' per GPU-hour') + '   ' + dim(`print #${p.id} · ${ago(p.at)}`) + (p.thin ? '  ' + bad('THIN') : '  ' + ok('FULL')))
    console.log('  ' + dim(`depth ${p.depth}/500 hours · ${p.open} open hours in the book at the print`))
  } else console.log('\n  ' + dim('No index prints yet. The keeper prints every 15 minutes.'))
  console.log('\n  ' + pad('Live preview', 22) + lpad(live.index > 0n ? usd(live.index, 3) : '—', 12) + dim(`   ${live.depth}/500 fillable hours`))
  console.log('  ' + pad('Quotes posted', 22) + lpad(n(counts.quotes), 12) + dim(`   ${counts.activeQuotes} open now`))
  console.log('  ' + pad('Fills', 22) + lpad(n(counts.fills), 12))
  console.log('  ' + pad('Index prints', 22) + lpad(n(counts.prints), 12))
  if (live.depth < 500) console.log('\n  ' + dim('Under 500 fillable hours the print is flagged thin and the perp stays frozen.'))
  console.log('\n  ' + dim(`npx crepusa-cli book   ·   ${SITE}/app`) + '\n')
}

async function book() {
  const dep = await deployment()
  const a = await call(dep.book, SEL.activeQuotes), len = Number(W(a, 1)), ids = []
  for (let i = 0; i < len; i++) ids.push(W(a, 2 + i))
  const rows = await Promise.all(ids.map(async (id) => {
    const [q, f] = await Promise.all([call(dep.book, SEL.quotes, id), call(dep.book, SEL.fillableHours, id)])
    return { id: Number(id), provider: A(q, 0), price: W(q, 1), hoursOpen: Number(W(q, 2)), hoursTotal: Number(W(q, 3)), cancelAt: Number(W(q, 4)), fillable: Number(f) }
  }))
  rows.sort((x, y) => (x.price < y.price ? -1 : x.price > y.price ? 1 : x.id - y.id))
  if (json) return out(rows)
  console.log('\n  ' + accent(bold('OPEN QUOTES')) + '  ' + dim('cheapest first · every quote carries a 2× bond'))
  if (!rows.length) return console.log('\n  ' + dim('The book is empty. Providers post quotes at ' + SITE + '/app') + '\n')
  console.log('\n  ' + dim(pad('#', 6) + pad('provider', 14) + lpad('price/h', 10) + lpad('fillable', 10) + lpad('bond', 12)))
  let cum = 0
  for (const r of rows) {
    const inWindow = cum < 500; cum += r.fillable
    const line = pad(String(r.id), 6) + pad(short(r.provider), 14) + lpad(usd(r.price, 3), 10) + lpad(r.fillable + ' h', 10) + lpad(usd(r.price * BigInt(r.hoursOpen) * 2n), 12)
    console.log('  ' + (inWindow ? line : dim(line)) + (r.cancelAt ? ' ' + bad('cancelling') : ''))
  }
  console.log('\n  ' + dim(`${n(cum)} fillable hours in all · the cheapest 500 set the index`) + '\n')
}

async function prints() {
  const dep = await deployment(), k = Math.min(50, Math.max(1, Number(pos[1]) || 10)), rows = await lastPrints(dep, k)
  if (json) return out(rows)
  console.log('\n  ' + accent(bold('INDEX PRINTS')) + '  ' + dim('newest first'))
  if (!rows.length) return console.log('\n  ' + dim('No prints yet.') + '\n')
  console.log()
  for (const p of rows) console.log('  ' + pad(dim('#' + p.id), 8) + lpad(p.index > 0n ? usd(p.index, 3) : 'no supply', 11) + '  ' + pad(`${p.depth}/500 h`, 12) + pad(ago(p.at), 10) + (p.thin ? bad('thin') : ok('full')))
  console.log()
}

async function perp() {
  const dep = await deployment()
  const [m, f, l, s, v, cap] = await Promise.all(['mark', 'fundingRate', 'longSize', 'shortSize', 'vaultValue', 'sideCap'].map((k) => call(dep.perp, SEL[k])))
  const r = { mark: W(m, 0), live: W(m, 1) === 1n, fundingBpsPerHour: Number(S(f, 0)) / 1e6, longHours: W(l, 0), shortHours: W(s, 0), vault: W(v, 0), sideCap: W(cap, 0) }
  if (json) return out(r)
  console.log('\n  ' + accent(bold('GPU-HOUR PERP')) + '  ' + dim('1-hour TWAP of the index · settled in USDG'))
  console.log('\n  ' + pad('Mark', 22) + lpad(r.mark > 0n ? usd(r.mark, 3) : '—', 12) + '   ' + (r.live ? ok('LIVE') : bad('FROZEN') + dim('  needs four full prints in the last hour')))
  console.log('  ' + pad('Funding', 22) + lpad((r.fundingBpsPerHour >= 0 ? '+' : '') + r.fundingBpsPerHour.toFixed(4) + ' bps/h', 12) + dim(r.fundingBpsPerHour > 0 ? '   longs pay shorts' : r.fundingBpsPerHour < 0 ? '   shorts pay longs' : ''))
  console.log('  ' + pad('Long open interest', 22) + lpad(hrs(r.longHours) + ' h', 12))
  console.log('  ' + pad('Short open interest', 22) + lpad(hrs(r.shortHours) + ' h', 12))
  console.log('  ' + pad('LP vault', 22) + lpad(usd(r.vault), 12) + dim(`   cap ${usd(r.sideCap, 0)} per side`))
  console.log()
}

async function contracts() {
  const dep = await deployment()
  if (json) return out(dep)
  console.log('\n  ' + accent(bold('CONTRACTS')) + '  ' + dim(`Robinhood Chain (${dep.chainId}) · deployed ${String(dep.deployedAt || '').slice(0, 10)}`) + '\n')
  for (const [k, a] of [['CrepusaBook', dep.book], ['CrepusaPerp', dep.perp], ['USDG', dep.stable], ['Arbiter', dep.arbiter]]) if (a) console.log('  ' + pad(k, 12) + a + '\n  ' + pad('', 12) + dim(`${dep.explorer}/address/${a}`))
  console.log()
}

const out = (v) => console.log(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2))
const CMDS = { index, book, prints, perp, contracts }
if (args.includes('-h') || args.includes('--help') || cmd === 'help') help()
else if (args.includes('-v') || args.includes('--version')) console.log((await import('node:module')).createRequire(import.meta.url)('../package.json').version)
else if (!CMDS[cmd]) { help(); process.exitCode = 1 }
else {
  try { await CMDS[cmd]() }
  catch (e) {
    if (json) console.log(JSON.stringify({ error: e.message, soon: !!e.soon }))
    else console.log('\n  ' + (e.soon ? accent('soon') : bad('error')) + '  ' + e.message + '\n')
    process.exitCode = e.soon ? 0 : 1
  }
}
