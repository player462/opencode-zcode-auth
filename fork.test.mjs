// What this fork adds to upstream 0.1.77: a claim ZCode guards with its
// security check is solved here — the scene's traceless check runs in a
// real browser (attest.mjs, said as it goes, per account and per plan) —
// and the tools that list and claim every account's gifts from one call.
// Upstream leaves guarded claims to the app by design; ZCODE_ATTEST=off
// keeps that behaviour.
import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// the solver is a real browser run; tests stand in for it and record the
// scene they were given
mock.module("./attest.mjs", () => ({
  solveCaptcha: async (scene) => {
    globalThis.__solverCalls = (globalThis.__solverCalls ?? 0) + 1
    ;(globalThis.__solverScenes ??= []).push(scene)
    return scene?.sceneId ? { param: `auto-solved-${globalThis.__solverCalls}`, region: scene.region } : { error: "no captcha scene" }
  },
}))

if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run in HOME=$(mktemp -d) bun test")
const loaded = await import("./index.mjs")
var resetClientConfigs = loaded.resetClientConfigs
const resetDayAnswers = loaded.resetDayAnswers
ZCodeAuthPlugin = loaded.ZCodeAuthPlugin
_internal = loaded._internal

const now = Math.trunc(Date.now() / 1000)
const jwt = (exp) => ["{}", JSON.stringify({ exp })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
const DEVICE = "11111111-2222-4333-8444-555555555555"
const TOKEN = jwt(now + 86400)
const ok = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } })
const env = (code, msg = "", data = null, status = 200) =>
  new Response(JSON.stringify({ code, msg, ...(data ? { data } : {}) }), { status, headers: { "content-type": "application/json" } })

const WK = "zcode-v3-start-plan-1030-wk"
const WK_NAME = "ZCODE WEEKEND BUILD"
const banner = (planId = WK, name = WK_NAME) => ({
  deliveries: [
    {
      campaign_id: "2101141259813175296",
      resource_position: "banner",
      banner: {
        buttons: [{ action: { type: "close", args: null } }, { action: { type: "claim_zcode_plan", args: { plan_id: planId } } }],
        background: { args: { zcode_plan: { plan_id: planId, name } } },
      },
    },
  ],
})
const CONFIGS_ON = { configs: { captcha: { enabled: true, prefix: "no8xfe", region: "cn", sceneId: "11xygtvd" } } }

const real = globalThis.fetch
let calls, claimReply, feed, configs
var ZCodeAuthPlugin, _internal
beforeEach(() => {
  resetDayAnswers?.()
  resetClientConfigs?.()
  _internal?.routes?.clear()
  calls = []
  claimReply = null
  feed = banner()
  configs = CONFIGS_ON
  globalThis.__solverCalls = 0
  globalThis.__solverScenes = []
  delete process.env.ZCODE_ATTEST
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const headers = Object.fromEntries(new Headers(init.headers ?? {}))
    calls.push({ path: url.pathname, method: init.method ?? "GET", headers, body: init.body })
    if (url.pathname.endsWith("/marketing/touch")) return feed ? ok(feed) : new Response("", { status: 500 })
    if (url.pathname.endsWith("/billing/claim")) {
      if (claimReply) return claimReply(calls.filter((c) => c.path.endsWith("/claim")).length, headers)
      return env(0, "Plan claimed successfully.", { server_time: now, plan: { plan_id: WK, status: "active" } })
    }
    if (url.pathname.endsWith("/client/configs")) return configs ? ok(configs) : new Response("", { status: 500 })
    if (url.pathname.endsWith("/billing/balance")) return ok({ server_time: now, plans: [], balances: [] })
    if (url.pathname === "/api/biz/subscription/list") return ok([])
    return new Response("", { status: 404 })
  }
})
afterEach(() => (globalThis.fetch = real))

const hooks = async () => ZCodeAuthPlugin({ client: {} })
const oauth = () => ({ type: "oauth", access: "", refresh: JSON.stringify({ site: "zai", jwt: TOKEN, device: DEVICE }), expires: 0 })
const claimCalls = () => calls.filter((c) => c.path.endsWith("/claim"))

test("a guarded claim is solved here and claimed in the same check-in", async () => {
  claimReply = (n) =>
    n === 1
      ? env(3007, "captcha verify failed", null, 400)
      : env(0, "Plan claimed successfully.", { server_time: now, plan: { plan_id: WK, status: "active" } })

  const h = await hooks()
  const r = await h.auth.checkin(async () => oauth(), { id: "zcode" })
  expect(r.outcome).toBe("claimed")
  expect(r.message).toContain(WK_NAME)

  // the solver ran once, on ZCode's own scene, and its param went on the retry
  expect(globalThis.__solverCalls).toBe(1)
  expect(globalThis.__solverScenes[0]).toEqual({ sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" })
  const claim = claimCalls().at(-1)
  expect(claim.headers["x-aliyun-captcha-verify-param"]).toBe("auto-solved-1")
  expect(claim.headers["x-aliyun-captcha-verify-region"]).toBe("cn")
})

test("ZCODE_ATTEST=off keeps upstream's behaviour: no solve, captcha reported", async () => {
  claimReply = () => env(3007, "captcha verify failed", null, 400)
  process.env.ZCODE_ATTEST = "off"
  const h = await hooks()
  const r = await h.auth.checkin(async () => oauth(), { id: "zcode" })
  expect(r.outcome).toBe("captcha")
  expect(r.message).toContain("claim it in the ZCode app")
  expect(globalThis.__solverCalls).toBe(0)
  expect(claimCalls().length).toBe(0) // the guard answers before any claim is posted
})

test("a solver that fails leaves upstream's captcha answer, the plan named for the app", async () => {
  claimReply = () => env(3007, "captcha verify failed", null, 400)
  configs = { configs: { captcha: { enabled: false } } } // no scene: the solver cannot run
  const h = await hooks()
  const r = await h.auth.checkin(async () => oauth(), { id: "zcode" })
  expect(r.outcome).toBe("captcha")
  expect(r.message).toContain("claim it in the ZCode app")
  expect(globalThis.__solverCalls).toBe(0)
})

test("each plan gets its own fresh param: the param is single-use", async () => {
  // two plans in the feed; each claim needs its own captcha
  feed = banner(WK, WK_NAME)
  claimReply = (n) =>
    n % 2 === 1
      ? env(3007, "captcha verify failed", null, 400)
      : env(0, "Plan claimed successfully.", { server_time: now, plan: { plan_id: WK, status: "active" } })
  // a second banner beside the first
  const two = structuredClone(banner(WK, WK_NAME))
  two.deliveries.push({
    campaign_id: "2", resource_position: "banner",
    banner: {
      buttons: [{ action: { type: "claim_zcode_plan", args: { plan_id: "zcode-v3-start-plan-1024" } } }],
      background: { args: { zcode_plan: { plan_id: "zcode-v3-start-plan-1024", name: "ZCode 1024 Dev Day" } } },
    },
  })
  feed = two
  const h = await hooks()
  const r = await h.auth.checkin(async () => oauth(), { id: "zcode" })
  expect(r.outcome).toBe("claimed")
  // one solve per plan, each with a distinct param
  expect(globalThis.__solverCalls).toBe(2)
  // each plan: the bare claim (3007) then the retried one with its own param
  const claimsAll = claimCalls()
  expect(claimsAll.length).toBe(4)
  expect(claimsAll[0].headers["x-aliyun-captcha-verify-param"]).toBeUndefined()
  expect(claimsAll[1].headers["x-aliyun-captcha-verify-param"]).toBe("auto-solved-1")
  expect(claimsAll[2].headers["x-aliyun-captcha-verify-param"]).toBeUndefined()
  expect(claimsAll[3].headers["x-aliyun-captcha-verify-param"]).toBe("auto-solved-2")
})

test("the tools list and claim every account's gift, per account", async () => {
  const home = join(realpathSync(tmpdir()), `zcstore-${Math.random().toString(36).slice(2)}`)
  mkdirSync(home, { recursive: true })
  const store = {
    zcode: { type: "oauth", access: "", refresh: JSON.stringify({ site: "zai", jwt: TOKEN, device: DEVICE }), expires: 0 },
    "zcode#z2": { type: "oauth", access: "", refresh: JSON.stringify({ site: "zai", jwt: jwt(now - 60), device: DEVICE }), expires: 0 },
  }
  writeFileSync(join(home, "plugin-auth.json"), JSON.stringify(store))
  process.env.MAGPIE_HOME = home
  try {
    const h = await hooks()
    const g = await h.tool.zcode_gifts.execute({})
    expect(g.claimable).toBe(1)
    expect(g.accounts.length).toBe(2)
    expect(g.accounts.find((a) => a.plans.length)?.plans[0].plan_id).toBe(WK)
    expect(g.accounts.find((a) => a.note)?.note).toContain("expired")

    // the claim says which account it is for, as magpie names it (not the
    // sign-in's token, which is what it fell back to)
    const said = []
    const named = await ZCodeAuthPlugin({ client: { app: { log: ({ body }) => said.push(body.message) } } })
    // guarded, so the claim says what it is doing for the account
    resetDayAnswers?.()
    const base = claimCalls().length
    claimReply = (n) =>
      n === base + 1
        ? env(3007, "captcha verify failed", null, 400)
        : env(0, "Plan claimed successfully.", { server_time: now, plan: { plan_id: WK, status: "active" } })
    const c = await named.tool.zcode_claim_gifts.execute({})
    expect(c.claimed).toBe(1)
    expect(JSON.parse(claimCalls().at(-1).body)).toEqual({ plan_id: WK })
    expect(said.length).toBeGreaterThan(0)
    expect(said.every((line) => line.startsWith("[zcode] "))).toBe(true)
  } finally {
    delete process.env.MAGPIE_HOME
  }
})

test("with no magpie store the tools say so rather than throw", async () => {
  process.env.MAGPIE_HOME = join(realpathSync(tmpdir()), "zcstore-none")
  try {
    const h = await hooks()
    const g = await h.tool.zcode_gifts.execute({})
    expect(g.claimable).toBe(0)
    expect(Array.isArray(g.accounts)).toBe(true)
    const c = await h.tool.zcode_claim_gifts.execute({})
    expect(c.claimed).toBe(0)
    expect(Array.isArray(c.accounts)).toBe(true)
  } finally {
    delete process.env.MAGPIE_HOME
  }
})

// an account with no plan at all is the one a gift is waiting for: the
// sign-in used to throw "no GLM Coding Plan", so it could not be added and
// its gift could never be claimed. A claimable banner keeps it as a
// gift-pending sign-in instead.
test("an account with no plan and a gift to claim can still be added", async () => {
  const token = jwt(now + 86400)
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    calls.push({ path: url.pathname, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers ?? {})), body: init.body })
    if (url.pathname === "/api/auth/z/login") return ok({ access_token: "biz-token" })
    if (url.pathname === "/api/biz/customer/getCustomerInfo")
      return ok({ organizations: [{ organizationId: "org1", organizationName: "默认机构", projects: [{ projectId: "p1", projectName: "默认项目", projectType: "1" }] }] })
    if (url.pathname === "/api/biz/subscription/list") return ok([]) // no GLM Coding Plan
    if (url.pathname.endsWith("/marketing/touch")) return ok(banner("zcode-v3-start-plan-1024", "ZCode 1024 Dev Day"))
    if (url.pathname.endsWith("/billing/balance")) return ok({ server_time: now, plans: [], balances: [] })
    return new Response("", { status: 404 })
  }
  try {
    const s = await _internal.signedIn("zai", token, token, DEVICE)
    expect(s).toBeTruthy()
    expect(s.jwt).toBe(token)
    expect(s.plan).toBe("ZCode 1024 Dev Day")
    expect(s.giftPending).toBe(1)
  } finally {
    globalThis.fetch = realFetch
  }
})
