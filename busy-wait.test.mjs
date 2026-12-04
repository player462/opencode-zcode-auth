// What this fork adds to upstream 0.1.77 for a busy account: a request ZCode
// refuses as too many in progress (3008) is asked again as ZCode's own client
// does, after 1s and 2s, and past them it waits for the account, asked again
// gently meanwhile, instead of going back as a 429 for magpie to take to
// another account. A wait that runs out goes back as upstream's 429, the
// firewall hold still stops it, and a caller's abort ends it. The requests go
// to a local Bun.serve that counts the asks; nothing reaches z.ai.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { realpathSync } from "node:fs"
import { ZCodeAuthPlugin, _internal } from "./index.mjs"

const { BUSY_WAITS, BUSY_WAIT_WAITS, busyWaitPace, busyHold, startGate } = _internal
const WAITS = [...BUSY_WAITS]
const LONG = [...BUSY_WAIT_WAITS]
const GATE = { ...startGate, lanes: undefined, narrow: undefined }
const GAP = busyWaitPace.gap // as shipped, before any test scales it
if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run in HOME=$(mktemp -d) bun test")

let server
let answer = null // () => Response, what the fake answers
const got = [] // every ask the fake took: when, whose
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const who = req.headers.get("authorization") ?? ""
      const path = new URL(req.url).pathname
      got.push({ at: Date.now(), who, path })
      await req.text()
      return answer ? answer({ who, path }) : Response.json({ type: "message", content: [] })
    },
  })
})
afterAll(() => server?.stop(true))

const real = globalThis.fetch
const HOSTS = ["https://zcode.z.ai", "https://api.z.ai", "https://open.bigmodel.cn"]
beforeEach(() => {
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const host = HOSTS.find((h) => url.startsWith(h + "/"))
    if (!host) throw new Error("no network in tests: " + url)
    return real(`http://127.0.0.1:${server.port}/${new URL(host).host}${url.slice(host.length)}`, init)
  }
  got.length = 0
  answer = null
  _internal.routes.clear()
  process.env.ZCODE_BUSY_WAIT = "off" // as test.setup.mjs leaves it
  BUSY_WAIT_WAITS.splice(0, BUSY_WAIT_WAITS.length, 20, 20, 20)
  busyWaitPace.next = 0
  busyWaitPace.gap = 0
})
afterEach(() => {
  globalThis.fetch = real
  process.env.ZCODE_BUSY_WAIT = "off"
  BUSY_WAITS.splice(0, BUSY_WAITS.length, ...WAITS)
  BUSY_WAIT_WAITS.splice(0, BUSY_WAIT_WAITS.length, ...LONG)
  busyWaitPace.next = 0
  busyWaitPace.gap = GAP
  startGate.inflight = GATE.inflight
  startGate.address = GATE.address
  startGate.wait = GATE.wait
  startGate.lanes.clear()
  startGate.narrow.clear()
  startGate.now = () => Date.now()
  busyHold.until = 0
  busyHold.hits.length = 0
  busyHold.now = () => Date.now()
  _internal.edge.until = 0
})

const DEVICE = "11111111-2222-4333-8444-555555555555"
const jwtOf = (n = 1) => ["{}", JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, n })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
const startAuth = (n = 1) => {
  const jwt = jwtOf(n)
  return { type: "oauth", access: jwt, refresh: JSON.stringify({ site: "zai", device: DEVICE, jwt, plan: "Start Plan" }), expires: 0 }
}
const planAuth = () => ({ type: "api", key: "one.secret", metadata: { site: "zai" } })
const BODY = JSON.stringify({ model: "GLM-5.3", max_tokens: 16, messages: [{ role: "user", content: "hi" }] })
const CAP = () => Response.json({ code: 3008, msg: "user concurrency limit exceeded" }, { status: 429 })
const OK = () => Response.json({ type: "message", content: [] })
const messages = () => got.filter((r) => r.path.endsWith("/messages"))
const ok = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } })
// a dual account: a coding plan's key, and a gift whose live bucket serves
// glm-5.3-flash, as dual.test.mjs has it
const now = Math.trunc(Date.now() / 1000)
const balance = {
  server_time: now,
  plans: [{ plan_id: "zai-start-plan", user_plan_id: "up1", name: "Start Plan", status: "active", ends_at: now + 7 * 86400, entitlements: [{ entitlement_id: "e1", period: "daily" }] }],
  balances: [{ plan_id: "zai-start-plan", user_plan_id: "up1", entitlement_id: "e1", show_name: "Trust Build", capabilities: ["model:glm-5.3-flash"], total_units: 1000, used_units: 250, remaining_units: 750, expires_at: now + 3600 }],
}
const coding = () => {
  const jwt = jwtOf(7)
  return { type: "oauth", access: "dual.secret", refresh: JSON.stringify({ site: "zai", base: "https://api.z.ai/api/anthropic", key: "dual.secret", jwt, device: DEVICE, plan: "GLM Coding Pro" }), expires: 0 }
}
// the reads a dual account's request makes before it is sent, then `to` for the request itself
const dualAnswers = (to) => (ask) => {
  if (ask.path.endsWith("/subscription/list")) return ok([{ productName: "GLM Coding Pro", status: "VALID" }])
  if (ask.path.endsWith("/billing/balance")) return ok(balance)
  return to(ask.path)
}
const giftAsks = () => messages().filter((m) => m.path.includes("/zcode-plan/"))
const planAsks = () => messages().filter((m) => !m.path.includes("/zcode-plan/"))
const FLASH = JSON.stringify({ model: "GLM-5.3-Flash", max_tokens: 16, messages: [{ role: "user", content: "hi" }] })
// a wait of n seconds: the default is two minutes, too long for a test
const waiting = (seconds) => (process.env.ZCODE_BUSY_WAIT = seconds)

// rig is the plugin's fetch for one account, and what it said to the log
async function rig(auth, magpie) {
  const lines = []
  const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} }, app: { log: (x) => lines.push(x.body) } }, magpie })
  const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
  return { opts, lines, hooks }
}

// one sends a request through opts and reads its answer to the end, as an
// agent's client does
async function one(opts, signal, body = BODY) {
  const res = await opts.fetch("https://api.z.ai/api/anthropic/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "zcode", "anthropic-version": "2023-06-01" },
    body,
    signal,
  })
  return { status: res.status, text: await res.text(), headers: res.headers }
}

test("the defaults: two minutes, asked again after 4s, 6s and then every 10s, one such ask at a time per 10s", () => {
  expect(_internal.DEFAULT_BUSY_WAIT).toBe(120_000)
  expect(LONG).toEqual([4000, 6000, 10_000])
  expect(GAP).toBe(10_000)
})

test("the provider's editor has the switch, on, and magpie keeps it: its key and words are as magpie takes them", async () => {
  const { hooks } = await rig(startAuth())
  const option = hooks.auth.options.find((o) => o.key === "busy_wait")
  expect(option?.default).toBe(true)
  // magpie leaves out a switch whose key is not [a-z0-9_-], and cuts its
  // words: a label at 60, a description at 300 (its plugin host, optionsOf)
  expect(option.key).toMatch(/^[a-z0-9_-]{1,40}$/)
  expect(option.label.length).toBeLessThanOrEqual(60)
  expect(option.description.length).toBeLessThanOrEqual(300)
  for (const words of [option.labels, option.descriptions]) for (const text of Object.values(words)) expect(text.length).toBeLessThanOrEqual(300)
})

test("a request refused as busy waits for its account, and is served by it", async () => {
  waiting("2")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  let n = 0
  answer = () => (++n <= 3 ? CAP() : OK())
  const { opts, lines } = await rig(startAuth())
  const res = await one(opts)
  expect(res.status).toBe(200)
  // three refusals, as upstream's own asks, then the ask that got through
  expect(messages().length).toBe(4)
  // said as it began and as it ended
  expect(lines.length).toBe(2)
  expect(lines[0]).toEqual({ service: "zcode-busy", level: "info", message: "ZCode says too many requests are in progress on this account: waiting for it, up to 2s" })
  expect(lines[1].message).toMatch(/^asked again \d+s after the first refusal, and answered \(HTTP 200\)$/)
})

test("the wait is named by the account", async () => {
  waiting("2")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  let n = 0
  answer = () => (++n <= 3 ? CAP() : OK())
  const auth = { ...startAuth(), accountId: "dewmhlmn" }
  const { opts, lines } = await rig(auth)
  await one(opts)
  expect(lines[0].message).toBe("dewmhlmn: ZCode says too many requests are in progress on this account: waiting for it, up to 2s")
})

test("ZCode's own waits come first, then the fork's: 4s, 6s and every 10s, scaled", async () => {
  waiting("1")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  BUSY_WAIT_WAITS.splice(0, BUSY_WAIT_WAITS.length, 40, 60, 80)
  answer = CAP
  const { opts } = await rig(startAuth())
  const res = await one(opts)
  expect(res.status).toBe(429)
  const at = messages().map((m) => m.at)
  expect(at.length).toBeGreaterThan(7)
  const gap = (i) => at[i + 1] - at[i]
  // the first two gaps are ZCode's own 1s and 2s, scaled here to 1ms
  expect(gap(0)).toBeLessThan(30)
  expect(gap(1)).toBeLessThan(30)
  expect(gap(2)).toBeGreaterThanOrEqual(35)
  expect(gap(2)).toBeLessThan(100)
  expect(gap(3)).toBeGreaterThanOrEqual(55)
  expect(gap(3)).toBeLessThan(120)
  expect(gap(4)).toBeGreaterThanOrEqual(75)
  expect(gap(4)).toBeLessThan(150)
  for (let i = 5; i < at.length - 1; i++) expect(gap(i)).toBeGreaterThanOrEqual(75)
})

test("a wait that runs out goes back as upstream's 429, saying how long it waited", async () => {
  waiting("1")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  answer = CAP
  const { opts, lines } = await rig(startAuth())
  const t0 = Date.now()
  const res = await one(opts)
  expect(res.status).toBe(429)
  // it lasted about the second asked of it, and asked more than upstream's three
  expect(Date.now() - t0).toBeGreaterThanOrEqual(950)
  expect(Date.now() - t0).toBeLessThan(2500)
  expect(messages().length).toBeGreaterThan(3)
  const said = JSON.parse(res.text)
  expect(said.msg).toContain("user concurrency limit exceeded (429, code 3008)")
  expect(said.msg).toContain("after waiting 1s, so this request goes back to magpie for another account")
  expect(said.msg).not.toContain("asked again after 1s and 2s") // it was asked again for longer than that
  // magpie reads a rate limit, as before
  expect(said.code).toBe(3008)
  expect(lines.at(-1).message).toMatch(/^still busy 1s after the first refusal: the request goes back to magpie for another account$/)
})

test("off, it is upstream's: three asks and the 429", async () => {
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  answer = CAP
  // as test.setup.mjs leaves it
  let { opts, lines } = await rig(startAuth())
  let res = await one(opts)
  expect(res.status).toBe(429)
  expect(messages().length).toBe(3)
  expect(JSON.parse(res.text).msg).toContain("asked again after 1s and 2s")
  expect(lines.length).toBe(0)

  // ZCODE_BUSY_WAIT=0, =off and =false say the same
  for (const v of ["0", "off", "false"]) {
    waiting(v)
    got.length = 0
    ;({ opts, lines } = await rig(startAuth()))
    res = await one(opts)
    expect(res.status).toBe(429)
    expect(messages().length).toBe(3)
    expect(lines.length).toBe(0)
  }
})

test("the provider's switch off is upstream's too: magpie's switch, or busyWait: false in its options JSON", async () => {
  delete process.env.ZCODE_BUSY_WAIT // the default: on, unless a switch says otherwise
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  let n = 0
  answer = () => (++n <= 3 ? CAP() : OK())
  // magpie's switch, as its editor writes it (busy_wait)
  let { opts } = await rig(startAuth(), { options: () => ({ busy_wait: false }) })
  expect((await one(opts)).status).toBe(429)
  // the provider config's own options JSON (busyWait, as freeFirst is)
  n = 0
  got.length = 0
  const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
  opts = await hooks.auth.loader(async () => startAuth(), { id: "zcode", options: { busyWait: false } })
  expect((await one(opts)).status).toBe(429)
  expect(messages().length).toBe(3) // counted from this request alone
  // and the plugin's own option, as a JSON given to it
  n = 0
  got.length = 0
  const own = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } }, { busyWait: false })
  opts = await own.auth.loader(async () => startAuth(), { id: "zcode" })
  expect((await one(opts)).status).toBe(429)
  expect(messages().length).toBe(3)
  // and on: the fourth ask is served
  n = 0
  got.length = 0
  ;({ opts } = await rig(startAuth()))
  expect((await one(opts)).status).toBe(200)
  expect(messages().length).toBe(4)
})

test("the coding plan's request waits too: it has no gate of the plugin's", async () => {
  waiting("2")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  let n = 0
  answer = () => (++n <= 3 ? CAP() : OK())
  const { opts, lines } = await rig(planAuth())
  const res = await one(opts)
  expect(res.status).toBe(200)
  expect(messages().length).toBe(4)
  expect(messages()[0].path).toContain("api.z.ai/api/anthropic")
  expect(lines[1].message).toContain("and answered (HTTP 200)")
  // and off, three asks and the 429, as upstream
  process.env.ZCODE_BUSY_WAIT = "off"
  answer = CAP
  const bare = await rig(planAuth())
  expect((await one(bare.opts)).status).toBe(429)
  expect(messages().length).toBe(7)
})

test("the hold still stops the wait", async () => {
  waiting("30")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  BUSY_WAIT_WAITS.splice(0, BUSY_WAIT_WAITS.length, 1000, 1000, 1000)
  answer = CAP
  const { opts, lines } = await rig(startAuth())
  // the firewall's countdown arms while the request waits
  setTimeout(() => (busyHold.until = Date.now() + 60_000), 150)
  const res = await one(opts)
  expect(res.status).toBe(429)
  expect(res.headers.get("x-magpie-busy-hold")).toBe("1")
  expect(res.text).toContain("turned away 5 requests in the last minute")
  expect(lines.at(-1).message).toMatch(/^ZCode's firewall hold stopped the wait after \d+s$/)
})

test("a caller's abort ends the wait at once, and its slot goes", async () => {
  waiting("30")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  BUSY_WAIT_WAITS.splice(0, BUSY_WAIT_WAITS.length, 10_000, 10_000, 10_000)
  answer = CAP
  const { opts } = await rig(startAuth())
  const ac = new AbortController()
  setTimeout(() => ac.abort(new DOMException("The user stopped the agent.", "AbortError")), 150)
  const t0 = Date.now()
  let threw = null
  try {
    await one(opts, ac.signal)
  } catch (e) {
    threw = e
  }
  expect(threw?.name).toBe("AbortError")
  expect(Date.now() - t0).toBeLessThan(1000) // not the 10s it was waiting
  await new Promise((r) => setTimeout(r, 20))
  expect(startGate.lanes.size).toBe(0) // its Start Plan slot is let go
})

test("the wait is one saturation signal to the hold, as upstream's three asks were", async () => {
  waiting("1")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  answer = CAP
  const { opts } = await rig(startAuth())
  await one(opts)
  expect(messages().length).toBeGreaterThan(3)
  // each ask again is not another: five in a minute would hold every account
  expect(busyHold.hits.length).toBe(1)
  expect(_internal.busyHeld()).toBe(false)
})

test("accounts waiting at once ask in turn, not together", async () => {
  waiting("1")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  busyWaitPace.gap = 150
  answer = CAP
  const A = startAuth(1)
  const B = startAuth(2)
  const a = await rig(A)
  const b = await rig(B)
  const [ra, rb] = await Promise.all([one(a.opts), one(b.opts)])
  expect(ra.status).toBe(429)
  expect(rb.status).toBe(429)
  // each account asked past ZCode's own two re-asks, and no two of those asks
  // came closer than the gap
  const jwt = (auth) => JSON.parse(auth.refresh).jwt
  const late = [A, B].map((auth) => messages().filter((m) => m.who.endsWith(jwt(auth))).slice(3).map((m) => m.at))
  expect(late[0].length).toBeGreaterThan(1)
  expect(late[1].length).toBeGreaterThan(1)
  for (const x of late[0]) for (const y of late[1]) expect(Math.abs(x - y)).toBeGreaterThanOrEqual(120)
})

// free first: the gift's cap is not waited for, as upstream has it — the
// plan answers the request at once, on the same account
test("free first's gift is not waited for: the plan answers it at once", async () => {
  waiting("30")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  answer = dualAnswers((path) => (path.includes("/zcode-plan/anthropic/") ? CAP() : OK()))
  const { opts, lines } = await rig(coding())
  const t0 = Date.now()
  const res = await one(opts, undefined, FLASH)
  expect(res.status).toBe(200)
  // ZCode's own two re-asks on the gift, then the plan: no wait
  expect(Date.now() - t0).toBeLessThan(1500)
  expect(giftAsks().length).toBe(3)
  expect(planAsks().length).toBe(1)
  expect(lines.length).toBe(0)
})

test("the plan's own cap is waited for, on the same account", async () => {
  waiting("2")
  BUSY_WAITS.splice(0, BUSY_WAITS.length, 1, 1)
  let n = 0
  answer = dualAnswers((path) => (path.includes("/zcode-plan/anthropic/") ? CAP() : ++n <= 3 ? CAP() : OK()))
  const { opts, lines } = await rig(coding())
  const res = await one(opts, undefined, FLASH)
  expect(res.status).toBe(200)
  expect(giftAsks().length).toBe(3) // the gift: asked as upstream asks, then let go
  expect(planAsks().length).toBe(4) // the plan: three refusals, then the ask that got through
  expect(lines.length).toBe(2)
  expect(lines[1].message).toContain("and answered (HTTP 200)")
})
