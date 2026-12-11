// A key whose account the coding plan refuses 1113 — "Insufficient balance
// or no resource package", no GLM Coding Plan behind it (NO_PLAN_KEY): the
// refusal is the account's, not one request's, so the account is not asked
// again for a while (noPlan), and its card, when the vendor says the same of
// the usage read, says what to do about it. One machine, ten minutes: five
// models asked of one such account, 1113 each, twice over. Nothing leaves
// the machine: fetch is a fake.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

let ZCodeAuthPlugin, _internal
beforeAll(async () => {
  if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run with HOME=$(mktemp -d) bun test")
  ;({ ZCodeAuthPlugin, _internal } = await import("./index.mjs"))
})

const real = globalThis.fetch
const home = () => join(homedir(), ".zcode", "v2") // where ZCode keeps credentials.json
beforeEach(() => {
  _internal.routes.clear()
  _internal.noPlan.clear()
  _internal.aloneSeen.clear()
})
afterEach(() => {
  globalThis.fetch = real
  _internal.noPlan.clear()
  _internal.startGate.lanes.clear()
  // ZCode's config as another test left it, and the store this one wrote
  _internal.config(undefined)
  rmSync(home(), { recursive: true, force: true })
})

const MSG = "https://api.z.ai/api/anthropic/v1/messages"
const GIFT = "https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages"
const DEVICE = "11111111-2222-4333-8444-555555555555"
const SAID = "Insufficient balance or no resource package. Please recharge."
const NO_PLAN = /no GLM Coding Plan; ZCode's gift plans .* are spent only with ZCode's sign-in, never with a key/
const key = { type: "api", key: "one.secret", metadata: { site: "zai" } }
const refused = () => Response.json({ error: { code: "1113", message: SAID } }, { status: 429 })
const answered = () => Response.json({ type: "message", content: [{ type: "text", text: "hi" }] })
const ok = (data) => new Response(JSON.stringify({ code: 0, data }))
const nothing = () => new Response("", { status: 404 })
const jwt = (exp) => ["{}", JSON.stringify({ exp })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
const hooks = async () => ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
const body = (model) => JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] })

// ask sends one Messages request as @ai-sdk/anthropic does, and says how
// many requests reached the vendor
async function ask(auth, reply) {
  const tries = { n: 0 }
  globalThis.fetch = async () => (tries.n++, reply())
  const opts = await (await hooks()).auth.loader(async () => auth, { id: "zcode" })
  const res = await opts.fetch(MSG, { method: "POST", headers: { "content-type": "application/json" }, body: body("GLM-5.3-Flash") })
  return { res, tries }
}

// card reads the account's card, with route answering the vendor by path
async function card(auth, route) {
  globalThis.fetch = async (url) => route(new URL(String(url)).pathname)
  return (await hooks()).auth.usage(async () => auth, { id: "zcode" })
}
const VALID = [{ productName: "GLM Coding Pro", status: "VALID" }]
const planCard = (p) => (p === "/api/biz/subscription/list" ? ok(VALID) : p === "/api/monitor/usage/quota/limit" ? ok({ level: "pro", limits: [] }) : nothing())
const noPlanCard = (p) => (p === "/api/biz/subscription/list" ? ok([]) : p === "/api/monitor/usage/quota/limit" ? ok({ limits: [] }) : nothing())
// the vendor's answer to the usage read of a key whose account has no
// coding plan: a 200 that carries a code of its own, or HTTP's refusal
const said = "当前用户不存在coding plan"
const noPlanRead = (p) => (p === "/api/monitor/usage/quota/limit" ? new Response(JSON.stringify({ code: 1005, msg: said })) : nothing())
const noPlanRefused = (p) => (p === "/api/monitor/usage/quota/limit" ? Response.json({ code: 1113, msg: said }, { status: 400 }) : nothing())

// ---- the hold ---------------------------------------------------------------------

test("a key the coding plan refused 1113 is not asked again for ten minutes", async () => {
  const first = await ask(key, refused)
  expect(first.tries.n).toBe(1)
  expect(first.res.status).toBe(429)
  expect((await first.res.json()).error.message).toMatch(NO_PLAN)
  // the requests behind it are answered with that refusal, and none is sent
  for (let i = 0; i < 3; i++) {
    const { res, tries } = await ask(key, answered)
    expect(tries.n).toBe(0)
    expect(res.status).toBe(429)
    expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(590)
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(600)
    const got = await res.json()
    expect(got.error.code).toBe("1113")
    expect(got.error.message).toMatch(/^not sent: ZCode refused this account's last request the same way, and is asked again in (10m|9m 59s) — Insufficient balance or no resource package\. Please recharge\. — this key's account has no GLM Coding Plan;/)
  }
})

test("the hold is the account's own, and ten minutes long", async () => {
  await ask(key, refused)
  expect(_internal.noPlanHeld("one.secret")).toBeGreaterThan(0)
  // another account's key is not held
  const other = await ask({ type: "api", key: "two.secret", metadata: { site: "zai" } }, answered)
  expect(other.tries.n).toBe(1)
  expect(other.res.status).toBe(200)
  // ten minutes past the refusal the vendor is asked again, and a key that
  // answers is let go
  for (const n of _internal.noPlan.values()) n.at -= _internal.NO_PLAN_TRUST + 1
  expect(_internal.noPlanHeld("one.secret")).toBe(0)
  const again = await ask(key, answered)
  expect(again.tries.n).toBe(1)
  expect(again.res.status).toBe(200)
})

test("a card that reads a plan lets the hold go; one that reads none keeps it", async () => {
  await ask(key, refused)
  expect((await card(key, noPlanCard)).error).toMatch(NO_PLAN)
  expect(_internal.noPlanHeld("one.secret")).toBeGreaterThan(0)
  expect(await card(key, planCard)).toMatchObject({ plan: "GLM Coding Pro" })
  expect(_internal.noPlanHeld("one.secret")).toBe(0)
  const { res, tries } = await ask(key, answered)
  expect(tries.n).toBe(1)
  expect(res.status).toBe(200)
})

test("a sign-in with a ZCode session is not held: its 1113 goes as it came, and it is asked again", async () => {
  const s = { site: "zai", base: "https://api.z.ai/api/anthropic", key: "one.secret", jwt: jwt(Math.floor(Date.now() / 1000) + 3600), device: DEVICE }
  const auth = { type: "oauth", access: s.key, refresh: JSON.stringify(s), expires: 0 }
  for (let i = 0; i < 2; i++) {
    const tries = { n: 0 }
    globalThis.fetch = async (url) => {
      const p = new URL(String(url)).pathname
      if (p === "/api/biz/subscription/list") return ok(VALID)
      if (!p.endsWith("/v1/messages")) return nothing()
      tries.n++
      return refused()
    }
    const opts = await (await hooks()).auth.loader(async () => auth, { id: "zcode" })
    const res = await opts.fetch(MSG, { method: "POST", headers: { "content-type": "application/json" }, body: body("GLM-5.3-Flash") })
    expect(tries.n).toBe(1)
    expect(await res.json()).toEqual({ error: { code: "1113", message: SAID } })
  }
  expect(_internal.noPlanHeld("one.secret")).toBe(0)
})

// ---- the card ---------------------------------------------------------------------

test("the card says what to do when the vendor refuses its read for want of a coding plan", async () => {
  // a pasted key: NO_PLAN_KEY, as a card that reads no plan says it
  const pasted = `${said} — this key's account has no GLM Coding Plan; ZCode's gift plans (the Start Plan, ZCode 1024 Dev Day) are spent only with ZCode's sign-in, never with a key — add the account with "ZCode app's sign-in" or a ZCode sign-in in the browser`
  expect(await card(key, noPlanRead)).toEqual({ signIn: "kept", error: pasted })
  // the same by HTTP's own refusal: the vendor's words as call says them
  expect((await card(key, noPlanRefused)).error).toMatch(/^当前用户不存在coding plan \(400, code 1113\) — this key's account has no GLM Coding Plan;/)
  // a sign-in with no ZCode session: the way to the gift plans is said too
  const noSession = { type: "oauth", access: "one.secret", refresh: JSON.stringify({ site: "zai", base: "https://api.z.ai/api/anthropic", key: "one.secret", device: DEVICE }), expires: 0 }
  expect((await card(noSession, noPlanRead)).error).toBe(`${pasted} — this sign-in has no ZCode session: sign in again`)
  // any other refusal, and a network failure, keep their own words
  expect(await card(key, () => new Response("", { status: 401 }))).toEqual({ signIn: "kept", error: "Unauthorized" })
  globalThis.fetch = async () => {
    throw new Error("fetch failed")
  }
  expect(await (await hooks()).auth.usage(async () => key, { id: "zcode" })).toEqual({ signIn: "kept", error: "fetch failed" })
})

// the app's own sign-in, added before ZCode 3.18 locked its credentials:
// it keeps the key it saved, and ZCode's session is not to be had (the
// keychain is read only when the sign-in is added), so with no plan behind
// that key its card was the vendor's words alone
test("the app's own sign-in, locked out of ZCode's credentials and left with a key whose account has no plan, says to add the sign-in again", async () => {
  mkdirSync(home(), { recursive: true })
  // the shape of ZCode 3.18's values: the keychain key's hash, then the
  // sealed payload (the values are made up, as own.test.mjs's are)
  const v2 = "enc:v2:os:" + "a".repeat(24) + ":" + "B".repeat(312)
  writeFileSync(join(home(), "credentials.json"), JSON.stringify({ zcodejwttoken: v2 }))
  const app = { type: "oauth", accountId: "ZCode", access: "one.secret", expires: 0, refresh: JSON.stringify({ source: "zcode", site: "zai", base: "https://api.z.ai/api/anthropic", key: "one.secret", device: DEVICE, plan: "ZCODE WEEKEND BUILD" }) }
  const got = await card(app, noPlanRead)
  expect(got).toMatchObject({ signIn: "kept", plan: "ZCODE WEEKEND BUILD" })
  expect(got.error).toMatch(/^当前用户不存在coding plan — this key's account has no GLM Coding Plan; .* — ZCode 3\.18 locks its sign-in with a key in the system's keychain, read only when you add this sign-in: add ZCode app's sign-in again to follow ZCode$/)
})

// ---- a trial entry's spelling -----------------------------------------------------

test("a trial entry is spelled as the catalog spells its model, a model ZCode added since MODELS too", async () => {
  const now = Math.trunc(Date.now() / 1000)
  const s = { site: "zai", jwt: jwt(now + 3600), device: DEVICE }
  const only = { type: "oauth", access: s.jwt, refresh: JSON.stringify(s), expires: 0 }
  // a balance naming its bucket's model lowercased, as ZCode's does
  const balance = {
    server_time: now,
    plans: [{ plan_id: "weekend", user_plan_id: "w1", name: "ZCODE WEEKEND BUILD", status: "active", ends_at: now + 86400 }],
    balances: [{ plan_id: "weekend", user_plan_id: "w1", show_name: "GLM-5.4", capabilities: ["model:glm-5.4"], total_units: 100, used_units: 1, remaining_units: 99 }],
  }
  const sent = []
  const read = async () => {
    sent.length = 0
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url))
      if (u.pathname === "/api/v1/zcode-plan/billing/balance") return ok(balance)
      if (u.pathname !== "/api/v1/zcode-plan/anthropic/v1/messages") return nothing()
      sent.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ type: "message", model: "glm-5.4", content: [{ type: "text", text: "hi" }] }), { headers: { "content-type": "application/json" } })
    }
    return (await hooks()).provider.models({ models: {} }, { auth: only })
  }
  // ZCode's config out of reach: the bucket's spelling is all there is
  _internal.config(null)
  expect(Object.keys(await read())).toEqual(["glm-5.4", "glm-5.4-Trial"])
  // ZCode's config lists the model: both go by its spelling
  _internal.config({ config: { providerConfigRules: { providerRules: [{ providerId: "account:zai-start-plan", builtinModelIds: ["GLM-5.4"] }] } } })
  const models = await read()
  expect(Object.keys(models)).toEqual(["GLM-5.4", "GLM-5.4-Trial"])
  expect(models["GLM-5.4-Trial"]).toMatchObject({ id: "GLM-5.4-Trial", name: "GLM-5.4-Trial", free: true })
  // and a request for the entry asks the gift under that spelling, and is
  // answered under the entry's
  const opts = await (await hooks()).auth.loader(async () => only, { id: "zcode" })
  const res = await opts.fetch(GIFT, { method: "POST", headers: { "content-type": "application/json" }, body: body("GLM-5.4-Trial") })
  expect(res.status).toBe(200)
  expect(sent.at(-1).model).toBe("GLM-5.4")
  expect((await res.json()).model).toBe("GLM-5.4-Trial")
})
