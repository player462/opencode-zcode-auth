// ZCode 3.18 signs China in on Z.ai's China site, zchat.z.ai (cli/init's
// provider zai_cn), a sign-in apart from Z.ai's chat.z.ai (55ow on
// Discord). Its plans are those of the BigModel account ZCode links to it
// by phone number: the poll's bigmodel.access_token reaches bigmodel.cn,
// and its own zai.access_token is for no plan. The init answer and the
// poll's ready are shaped as zcode.z.ai's (zai-org/ZCode
// docs/plans/2026-10-28-zai-cn-login-integration-plan.md, 15.2); fetch is
// a fake, nothing leaves the machine.
import { afterEach, beforeAll, expect, test } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { createCipheriv, createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

let ZCodeAuthPlugin, _internal
beforeAll(async () => {
  if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run with HOME=$(mktemp -d) bun test")
  process.env.ZCODE_CREDENTIAL_SECRET = "test-seed"
  ;({ ZCodeAuthPlugin, _internal } = await import("./index.mjs"))
})
const real = globalThis.fetch
afterEach(() => {
  globalThis.fetch = real
  _internal.routes.clear()
})

const LABEL = "ZCode: Z.ai China (国内) GLM Coding Plan"
const zcode = (data) => Response.json({ code: 0, msg: "", data })
const biz = (data) => Response.json({ code: 200, success: true, data })
const jwt = (body) => ["{}", JSON.stringify(body)].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
const ZJWT = jwt({ user_id: "zc-1", sub: "zc-1", token_version: 1 }) // ZCode's session JWT, with no exp
// the authorize URL zcode.z.ai's init answers for zai_cn
const AUTHORIZE =
  "https://zchat.z.ai/api/oauth/authorize?client_id=client_cn&redirect_uri=" +
  encodeURIComponent("https://zcode.z.ai/api/v1/oauth/cli/callback/zai_cn") +
  "&state=st-1&response_type=code"
const ready = ({ linked = true } = {}) => ({
  status: "ready",
  token: ZJWT,
  user: { user_id: "zc-1", name: "Ada", email: "ada@example.cn", avatar: "" },
  zai: { user_id: "cn-zai-1", access_token: "cn-oauth-token" },
  ...(linked ? { bigmodel: { customer_id: "bm-cust-1", access_token: "bm-linked-jwt" } } : {}),
})

// zcode.z.ai and bigmodel.cn, recording every call
function vendor({ linked = true, startPlan = false, team = false } = {}) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const h = new Headers(init.headers)
    calls.push({ host: u.host, path: u.pathname, method: init.method ?? "GET", auth: h.get("authorization"), body: init.body ? JSON.parse(init.body) : undefined, org: h.get("Bigmodel-Organization") })
    const p = u.pathname
    if (u.host === "zcode.z.ai" && p === "/api/v1/oauth/cli/init") return zcode({ flow_id: "f-cn", authorize_url: AUTHORIZE, poll_interval_sec: 0, expires_at: 0, poll_token: "pt" })
    if (u.host === "zcode.z.ai" && p === "/api/v1/oauth/cli/poll/f-cn") return zcode(ready({ linked }))
    if (u.host === "zcode.z.ai" && p === "/api/v1/zcode-plan/billing/balance")
      return zcode({ plans: startPlan ? [{ status: "active", name: "Start Plan", plan_id: "sp" }] : [], balances: [] })
    if (u.host === "bigmodel.cn" && p === "/api/biz/customer/getCustomerInfo")
      return biz({
        organizations: [
          { organizationId: "own-org", organizationName: "默认机构", projects: [{ projectId: "own-p", projectName: "默认项目", projectType: 1 }] },
          ...(team ? [{ organizationId: "t1", organizationName: "Team", projects: [{ projectId: "tp1", projectName: "Team", projectType: 2 }] }] : []),
        ],
      })
    if (u.host === "bigmodel.cn" && p === "/api/biz/v1/organization/own-org/projects/own-p/api_keys") return biz([{ name: "zcode-api-key", apiKey: "own" }])
    if (u.host === "bigmodel.cn" && p === "/api/biz/v1/organization/own-org/projects/own-p/api_keys/copy/own") return biz({ secretKey: "own-secret" })
    if (u.host === "bigmodel.cn" && p === "/api/biz/team/subscribe/product/querySubscribeDetail" && h.get("Bigmodel-Organization") === "t1")
      return biz({ hasSubscription: true, status: "EFFECTIVE", memberGrantStatus: "VALID", productName: "GLM Coding Team Max" })
    if (u.host === "bigmodel.cn" && p === "/api/biz/v1/organization/t1/projects/tp1/api_keys") return biz([{ name: "zcode-team-api-key", apiKey: "tk", keyType: 2 }])
    if (u.host === "bigmodel.cn" && p === "/api/biz/v1/organization/t1/projects/tp1/api_keys/copy/tk") return biz({ secretKey: "team-secret" })
    if (p === "/api/biz/subscription/list") return biz([{ status: "VALID", productName: "GLM Coding Pro" }])
    return new Response("unexpected " + u.host + p, { status: 404 })
  }
  return calls
}

async function signIn(label, inputs) {
  const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
  const m = hooks.auth.methods.find((x) => x.label === label)
  expect(m).toBeDefined()
  const a = await m.authorize(inputs)
  return { a, r: await a.callback() }
}

test("the China sign-in opens zchat.z.ai, as ZCode does, and takes the linked BigModel account's plan", async () => {
  const calls = vendor()
  const { a, r } = await signIn(LABEL)
  // init names the China sign-in
  expect(calls[0]).toMatchObject({ host: "zcode.z.ai", path: "/api/v1/oauth/cli/init", method: "POST", body: { provider: "zai_cn" } })
  // the page is zcode.z.ai's own, its site, client and state kept; only
  // where it sends the browser back changes, to ZCode's page, naming zai_cn
  const u = new URL(a.url)
  expect(u.origin + u.pathname).toBe("https://zchat.z.ai/api/oauth/authorize")
  expect(u.searchParams.get("client_id")).toBe("client_cn")
  expect(u.searchParams.get("state")).toBe("st-1")
  const back = new URL(u.searchParams.get("redirect_uri"))
  expect(back.origin + back.pathname).toBe("https://zcode.z.ai/app/oauth/login")
  expect(back.searchParams.get("redirect")).toBe("zcode://oauth/callback")
  expect(back.searchParams.get("provider")).toBe("zai_cn")
  expect(back.searchParams.get("app_version")).toBe(_internal.APP_VERSION)
  expect(a.instructions).toContain("zchat.z.ai")

  expect(r.type).toBe("success")
  expect(r.accountId).toBe("ada@example.cn")
  expect(r.uid).toBe("zc-1")
  const s = JSON.parse(r.refresh)
  expect(s).toMatchObject({ site: "bigmodel", key: "own.own-secret", base: "https://open.bigmodel.cn/api/anthropic", jwt: ZJWT, plan: "GLM Coding Pro" })
  expect(r.access).toBe("own.own-secret")
  // BigModel's business API is asked with the linked token, bare
  const bm = calls.filter((c) => c.host === "bigmodel.cn")
  expect(bm.length).toBeGreaterThan(0)
  expect(bm.every((c) => c.auth === "bm-linked-jwt")).toBe(true)
  // the China sign-in's own token goes nowhere, and Z.ai's exchange is never asked
  expect(calls.some((c) => c.host === "api.z.ai")).toBe(false)
  expect(calls.some((c) => c.auth?.includes("cn-oauth-token"))).toBe(false)
  expect(_internal.stateOf({ ...r, type: "oauth" })).toMatchObject({ site: "bigmodel", base: "https://open.bigmodel.cn/api/anthropic", key: "own.own-secret" })
})

test("a China account with no BigModel account linked gets ZCode's Start Plan, and asks bigmodel.cn nothing", async () => {
  const calls = vendor({ linked: false, startPlan: true })
  const { r } = await signIn(LABEL)
  expect(r.type).toBe("success")
  const s = JSON.parse(r.refresh)
  expect(s).toMatchObject({ site: "bigmodel", jwt: ZJWT, plan: "Start Plan" })
  expect(s.key).toBeUndefined()
  expect(calls.some((c) => c.host !== "zcode.z.ai")).toBe(false)
})

test("a China account with no BigModel account and no Start Plan says why, and where to subscribe", async () => {
  vendor({ linked: false })
  const { r } = await signIn(LABEL)
  expect(r.type).toBe("failed")
  expect(r.error).toContain("no BigModel account linked")
  expect(r.error).toContain("bigmodel.cn/glm-coding")
})

test("a China ready poll with no session token fails plainly", async () => {
  const calls = vendor()
  const was = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/oauth/cli/poll/")) return zcode({ ...ready(), token: "" })
    return was(input, init)
  }
  const { r } = await signIn(LABEL)
  expect(r.type).toBe("failed")
  expect(r.error).toContain("without ZCode's session token")
  expect(calls.some((c) => c.host === "bigmodel.cn")).toBe(false)
})

test("the team sign-in takes a China account's seat through its linked BigModel account", async () => {
  const calls = vendor({ team: true })
  const { r } = await signIn("ZCode: a team's GLM Coding Plan", { site: "zai_cn" })
  expect(calls[0].body).toEqual({ provider: "zai_cn" })
  expect(r.type).toBe("success")
  expect(r.accountId).toBe("ada@example.cn (team)")
  expect(JSON.parse(r.refresh)).toMatchObject({ site: "bigmodel", key: "tk.team-secret", org: "t1", project: "tp1", plan: "GLM Coding Team Max" })
  expect(calls.filter((c) => c.host === "bigmodel.cn").every((c) => c.auth === "bm-linked-jwt")).toBe(true)
})

// ---- the ZCode app's own China sign-in -----------------------------------------------

const dir = () => join(homedir(), ".zcode", "v2")
function enc(text) {
  const key = createHash("sha256").update("test-seed").digest()
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", key, iv)
  const data = Buffer.concat([c.update(text, "utf8"), c.final()])
  return "enc:v1:" + [iv, c.getAuthTag(), data].map((b) => b.toString("base64url")).join(".")
}
function zcodeHas(store, setting = {}) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(join(dir(), "credentials.json"), JSON.stringify(Object.fromEntries(Object.entries(store).map(([k, v]) => [k, enc(v)]))))
  writeFileSync(join(dir(), "setting.json"), JSON.stringify(setting))
}
const loc = (account) =>
  "project-key-location:v1:" + encodeURIComponent(JSON.stringify(["https://bigmodel.cn", "bigmodel", account, null, 1, "non-team"]))

// What ZCode keeps for a zai_cn sign-in (oauthCredentialRepo): the China
// token under oauth:zai_cn, and the linked BigModel account under
// oauth:linked_bigmodel, bound to the signed-in user's id.
function chinaApp({ linkedUser = "zc-1" } = {}) {
  zcodeHas(
    {
      zcodejwttoken: "Bearer " + ZJWT,
      "oauth:active_provider": "zai_cn",
      "oauth:zai_cn:access_token": "cn-oauth-token",
      "oauth:zai_cn:user_info": JSON.stringify({ id: "zc-1", username: "Ada", displayName: "Ada" }),
      "oauth:linked_bigmodel": JSON.stringify({ userId: linkedUser, customerId: "bm-cust-1", accessToken: "bm-linked-jwt" }),
      [loc("bm-cust-1")]: JSON.stringify({ organizationId: "org7", projectId: "proj7", apiKeyId: "k7" }),
    },
    { providerFamilyDomain: "bigmodel" },
  )
  const sent = []
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    sent.push([init.method ?? "GET", url, new Headers(init.headers ?? {}).get("authorization")])
    if (url.includes("/api_keys/copy/k7")) return biz({ secretKey: "sec7" })
    if (url.includes("/api/biz/subscription/list")) return biz([{ productName: "GLM Coding Pro", status: "VALID" }])
    if (url.includes("/zcode-plan/billing/balance")) return zcode({ plans: [] })
    return new Response("{}", { status: 404 })
  }
  return sent
}

test("the ZCode app's China sign-in reads its plan's key with the linked BigModel account", async () => {
  const sent = chinaApp()
  const hooks = await ZCodeAuthPlugin({ client: {} })
  const m = hooks.auth.methods.find((x) => x.label === "ZCode app's sign-in")
  const got = await (await m.authorize()).callback()
  expect(got.type).toBe("success")
  expect(got.accountId).toBe("Ada")
  const s = await _internal.located(_internal.stateOf({ ...got, type: "oauth" }))
  expect(s).toMatchObject({ key: "k7.sec7", site: "bigmodel", base: "https://open.bigmodel.cn/api/anthropic" })
  expect(sent[0]).toEqual(["GET", "https://bigmodel.cn/api/biz/v1/organization/org7/projects/proj7/api_keys/copy/k7", "bm-linked-jwt"])
  expect(sent.some(([, , a]) => a?.includes("cn-oauth-token"))).toBe(false)
})

test("a linked BigModel account bound to another user is not this sign-in's", async () => {
  const sent = chinaApp({ linkedUser: "zc-2" })
  const hooks = await ZCodeAuthPlugin({ client: {} })
  const m = hooks.auth.methods.find((x) => x.label === "ZCode app's sign-in")
  const got = await (await m.authorize()).callback()
  expect(got.type).toBe("success")
  const s = await _internal.located(_internal.stateOf({ ...got, type: "oauth" }))
  expect(s.key).toBe("")
  expect(sent.some(([, u]) => u.includes("/api_keys/"))).toBe(false)
})
