// A Start Plan request goes as the plugin zcode.z.ai serves the plan to
// (ARNO's "Freeflow", provider zcode-start) sends it: ZCode's headers, its
// three cached system blocks with the agent's own at the end of the third
// (#343), the day in a
// <system-reminder> turn of its own, one cache mark in the turns, none on
// the tools and the sign-in's device id in metadata.user_id. A GLM Coding
// Plan or team request goes as the agent sent it, but for that device id,
// which ZCode puts on every request (#387). The requests go to a
// local Bun.serve that records them; nothing reaches z.ai or bigmodel.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { arch, homedir, release, tmpdir } from "node:os"
import { basename } from "node:path"
import { realpathSync } from "node:fs"

let ZCodeAuthPlugin, PROMPT, _internal
let server
const got = []
let answer = null // what the fake answers instead, when set
beforeAll(async () => {
  if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run with HOME=$(mktemp -d) bun test")
  ;({ ZCodeAuthPlugin, _internal } = await import("./index.mjs"))
  PROMPT = (await import("./prompt.mjs")).default
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      got.push({ method: req.method, path: new URL(req.url).pathname, query: new URL(req.url).search, headers: Object.fromEntries(req.headers), body: await req.text() })
      if (answer) return answer(req)
      return Response.json({ type: "message", content: [] })
    },
  })
})
afterAll(() => server?.stop(true))

// the plugin's requests to the plans go to the fake; anything else fails
const real = globalThis.fetch
const HOSTS = ["https://zcode.z.ai", "https://api.z.ai", "https://open.bigmodel.cn"]
function routeToFake() {
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const host = HOSTS.find((h) => url.startsWith(h + "/"))
    if (!host) throw new Error("no network in tests: " + url)
    return real(`http://127.0.0.1:${server.port}/${new URL(host).host}${url.slice(host.length)}`, init)
  }
}
const ADDRESS_SLOTS = 6 // startGate.address
afterEach(() => {
  globalThis.fetch = real
  got.length = 0
  answer = null
  // a team seat's route, read once, would answer the next run's request
  // without its balance read (plugins#1593)
  _internal.routes.clear()
  _internal.noPlan.clear()
  _internal.edge.until = 0
  _internal.busyHold.until = 0
  _internal.busyHold.hits.length = 0
  _internal.busyHold.now = () => Date.now()
  // a reply a test leaves unread keeps its Start Plan slot (startGate)
  _internal.startGate.lanes.clear()
  _internal.startGate.narrow.clear()
  _internal.startGate.now = () => Date.now()
  _internal.startGate.address = ADDRESS_SLOTS
})

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16)
const jwt = ["{}", JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
const DEVICE = "11111111-2222-4333-8444-555555555555"
const start = (site, computer) => {
  const s = { site, device: DEVICE, jwt, plan: "Start Plan", ...(computer === undefined ? {} : { computer }) }
  return { type: "oauth", access: jwt, refresh: JSON.stringify(s), expires: 0 }
}

// send makes a request as @ai-sdk/anthropic does, to the URL it was made for
// place is what magpie tells the fetch of where the agent works, as its
// headers: {dir, git}
async function send(auth, body, { url = "https://api.z.ai/api/anthropic/v1/messages", asRequest = false, place = {}, extra = {}, requests = 1 } = {}) {
  routeToFake()
  const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
  const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
  const headers = { "content-type": "application/json", "x-api-key": "zcode", "anthropic-version": "2023-06-01", "user-agent": "ai-sdk/anthropic/3.0.81", ...extra }
  if (place.dir !== undefined) headers["x-magpie-work-dir"] = place.dir
  if (place.git !== undefined) headers["x-magpie-work-git"] = place.git
  const res = asRequest
    ? await opts.fetch(new Request(url, { method: "POST", headers, body }))
    : await opts.fetch(url, { method: "POST", headers, body })
  expect(res.status).toBe(200)
  expect(got.length).toBe(requests)
  const messages = got.filter((r) => r.path.endsWith("/messages"))
  expect(messages.length).toBe(1)
  return messages[0]
}

// what the HTTP client adds on its own, whatever the plugin sets
const TRANSPORT = new Set(["host", "connection", "accept", "accept-encoding", "content-length"])
const own = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !TRANSPORT.has(k)))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const osVersion = `${process.platform} ${release()} ${arch()}`
const day = (() => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
})()
// the untrusted-downloads note, ZCode 3.17.2's env-info.ts bullet
const UNTRUSTED =
  "Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted `json.py` runs on `import json`. Run any Python that reads them with `-I`. This does not apply to code the user asked you to build or run."
// the environment section: the agent's folder and git repository only as
// magpie told them (where), never the plugin's own process.cwd() (#86);
// bullets one space in, as 3.17.2 renders them
const environment = (where = []) =>
  [
    "# Environment",
    "You have been invoked in the following environment: ",
    ...where,
    " - Platform: " + process.platform,
    " - OS Version: " + osVersion,
    " - " + UNTRUSTED,
  ].join("\n")
// COMPUTER is the sign-in's computer, as its state may carry it: the
// values a request then names instead of this computer's
const COMPUTER = { platform: "darwin", arch: "arm64", osVersion: "24.6.0", language: "zh-CN", timezone: "Asia/Shanghai" }
const computerRequest = (r, computer) => {
  const h = own(r.headers)
  expect(h["x-platform"]).toBe(`${computer.platform}-${computer.arch}`)
  expect(h["x-os-category"]).toBe({ darwin: "macos", win32: "windows" }[computer.platform] ?? "linux")
  expect(h["x-os-version"]).toBe(computer.osVersion)
  expect(h["x-client-timezone"]).toBe(computer.timezone)
  const text = JSON.parse(r.body).messages[0].content[0].text
  expect(text).toContain(` - Platform: ${computer.platform}\n`)
  expect(text).toContain(` - OS Version: ${computer.platform} ${computer.osVersion} ${computer.arch}\n`)
  expect(JSON.parse(JSON.parse(r.body).metadata.user_id).device_id).toBe(DEVICE)
}
const poweredBy = (powered) => PROMPT.poweredBy.replace("{provider}", powered.split("/")[0]).replace("{model}", powered.split("/").slice(1).join("/"))
const eph = { type: "ephemeral" }
// zcodeSystem is ZCode's three blocks, the agent's own system texts (own)
// joined to the end of the third; with a Skill tool, the slash-skill
// guidance follows the behavior paragraphs (skill)
const zcodeSystem = (own = [], skill = false) => [
  { type: "text", text: PROMPT.cliPrefix, cache_control: eph },
  { type: "text", text: PROMPT.stableSections.join("\n\n"), cache_control: eph },
  {
    type: "text",
    text:
      "\n\n" +
      [PROMPT.dynamicBehavior, ...(skill ? [PROMPT.sessionGuidance] : []), PROMPT.contextManagement, PROMPT.finishingWork, PROMPT.memoryNotes, ...own].join("\n\n"),
    cache_control: eph,
  },
]
// metaTurn is the meta user turn ZCode 4.x puts first: the environment, the
// desktop text and the powered-by line, then the day, one <system-reminder>
const metaTurn = (powered, where = []) => ({
  role: "user",
  content: [{
    type: "text",
    text:
      "<system-reminder>\n" +
      [environment(where), PROMPT.desktopContext, ...(powered ? [poweredBy(powered)] : []), "Today's date is " + day + "."].join("\n\n") +
      "\n</system-reminder>",
  }],
})
// the device, and the conversation as x-session-id names it; the agent named none
const userID = () => JSON.stringify({ device_id: DEVICE, account_uuid: "", session_id: _internal.sessionOf("", DEVICE) })

// a request as OpenCode's @ai-sdk/anthropic makes one, cache marks and all
const agentBody = {
  model: "GLM-5.3-Flash",
  max_tokens: 32000,
  thinking: { type: "enabled", budget_tokens: 16000 },
  system: [
    { type: "text", text: "You are opencode, an agent.", cache_control: eph },
    { type: "text", text: "" },
    { type: "text", text: "Project instructions.", cache_control: eph },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "hi", cache_control: eph }] },
    { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a" }, cache_control: eph }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }, { type: "text", text: "and now?" }] },
  ],
  tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" }, cache_control: eph }],
  metadata: { other: "kept" },
  stream: true,
}

const AGENT_OWN = ["You are opencode, an agent.", "Project instructions."]

// #343 (fordlyn): zcode.z.ai answers a Start Plan request whose system has
// a fourth block with 405 {"code":3012,"msg":"request has been blocked due
// to unusual activity."}, and every agent sends a system prompt. ZCode's
// ContextBuilder joins every dynamic system section into its third block
// and never sends more than three, so the agent's text goes there too.
test("a Start Plan request's system is ZCode's three blocks, the agent's text at the end of the third (#343)", async () => {
  const cases = [
    ["x", ["x"]],
    [[{ type: "text", text: "x", cache_control: eph }], ["x"]],
    [[{ type: "text", text: "a" }, { type: "text", text: "" }, { type: "text", text: "  " }, { type: "text", text: "b", cache_control: eph }], ["a", "b"]],
    ["s".repeat(32 * 1024), ["s".repeat(32 * 1024)]],
  ]
  for (const [system, own] of cases) {
    got.length = 0
    const r = await send(start("zai"), JSON.stringify({ model: "GLM-5.3", max_tokens: 8, system, messages: [{ role: "user", content: "hi" }] }))
    const b = JSON.parse(r.body)
    expect(b.system.length).toBe(3)
    expect(b.system).toEqual(zcodeSystem(own))
    // the first two are ZCode's byte for byte; the third ends with the agent's
    expect(sha(b.system[0].text)).toBe("7779642ea44a4696")
    expect(sha(b.system[1].text)).toBe("aac4ba4cc7b555b3")
    expect(b.system[2].text.endsWith(PROMPT.memoryNotes + "\n\n" + own.join("\n\n"))).toBe(true)
  }
  // with no system of the agent's, the third block ends where ZCode's does
  got.length = 0
  const r = await send(start("zai"), JSON.stringify({ model: "GLM-5.3", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }))
  expect(JSON.parse(r.body).system).toEqual(zcodeSystem())
})

// plugins#348 (XinOrigin, 11-04): zcode.z.ai lets a Start Plan request
// through only when its system is an array of two or three text blocks,
// ZCode's first byte for byte and its second as ZCode's begins; a string,
// no system, the first alone, the first with a block of the caller's, or a
// fourth block answers 405/3012. Claude Code's billing-header block and
// Codex's string instructions, the two shapes a magpie agent sends, each
// go out as the passing row: ZCode's three, the agent's text after
// ZCode's own sections in the third. On 11-06 both, and Claude Code's
// thinking, context_management and output_config, got past the check
// live (1005 for an account with no gift) where ZCode's first block alone
// got 3012.
test("an agent's system goes out as the shape zcode.z.ai lets through (plugins#348)", async () => {
  const claude = [
    { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.310; cc_entrypoint=cli;" },
    { type: "text", text: "You are an interactive agent that helps users with software engineering tasks.", cache_control: eph },
    { type: "text", text: "# CLAUDE.md\nproject rules", cache_control: eph },
  ]
  const codex = "You are Codex, a coding agent. You and the user share the same workspace."
  const extra = { thinking: { type: "adaptive" }, context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] }, output_config: { effort: "high" } }
  for (const system of [claude, codex, undefined, [{ type: "text", text: PROMPT.cliPrefix }]]) {
    got.length = 0
    const r = await send(start("zai"), JSON.stringify({ model: "GLM-5.3-Flash", max_tokens: 8, system, ...extra, messages: [{ role: "user", content: "hi" }] }))
    const b = JSON.parse(r.body)
    expect(Array.isArray(b.system)).toBe(true)
    expect(b.system.length).toBe(3)
    expect(b.system.every((x) => x.type === "text")).toBe(true)
    expect(b.system[0].text).toBe(PROMPT.cliPrefix)
    expect(b.system[1].text).toBe(PROMPT.stableSections.join("\n\n"))
    expect(b.system[2].text.startsWith("\n\n" + PROMPT.dynamicBehavior)).toBe(true)
    const own = system === undefined ? [] : typeof system === "string" ? [system] : system.map((x) => x.text)
    expect(b.system[2].text.endsWith(PROMPT.memoryNotes + (own.length ? "\n\n" + own.join("\n\n") : ""))).toBe(true)
    for (const k of Object.keys(extra)) expect(b[k]).toEqual(extra[k])
  }
})

test("the prompt texts are the plugin's, byte for byte", () => {
  expect(sha(PROMPT.cliPrefix)).toBe("7779642ea44a4696")
  expect(PROMPT.cliPrefix).toBe("You are ZCode, an interactive agent")
  expect(PROMPT.stableSections.length).toBe(1)
  expect(sha(PROMPT.stableSections[0])).toBe("aac4ba4cc7b555b3")
  expect(PROMPT.stableSections[0].length).toBe(1229)
  expect(sha(PROMPT.dynamicBehavior)).toBe("7d843753f3adae93")
  expect(PROMPT.dynamicBehavior.length).toBe(975)
  expect(sha(PROMPT.sessionGuidance)).toBe("6596a0131800c779")
  expect(PROMPT.sessionGuidance.length).toBe(163)
  expect(sha(PROMPT.contextManagement)).toBe("406a0480d88086cd")
  expect(PROMPT.contextManagement.length).toBe(559)
  expect(sha(PROMPT.finishingWork)).toBe("1e5fddd219170280")
  expect(PROMPT.finishingWork.length).toBe(1304)
  expect(sha(PROMPT.memoryNotes)).toBe("6725e50b481e213a")
  expect(PROMPT.memoryNotes.length).toBe(1710)
  expect(sha(PROMPT.desktopContext)).toBe("39a1e86c93452c01")
  expect(PROMPT.desktopContext.length).toBe(1100)
})

test("a Start Plan request carries ZCode's headers, and only those", async () => {
  const r = await send(start("zai"), JSON.stringify(agentBody))
  expect(r.path).toBe("/zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages")
  const h = own(r.headers)
  expect(h["x-request-id"]).toMatch(UUID)
  expect(h["x-zcode-trace-id"]).toMatch(UUID)
  expect(h["x-request-id"]).not.toBe(h["x-zcode-trace-id"])
  const o = Intl.DateTimeFormat().resolvedOptions()
  expect(h).toEqual({
    authorization: "Bearer " + jwt,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    "http-referer": "https://zcode.z.ai",
    "user-agent": "ZCode/4.0.0 ai-sdk/anthropic/3.0.81",
    "x-zcode-app-version": "4.0.0",
    "x-title": "Z Code@electron",
    "x-release-channel": "production",
    "x-client-language": o.locale,
    "x-client-timezone": o.timeZone,
    "x-zcode-agent": "glm",
    "x-platform": `${process.platform}-${process.arch}`,
    "x-os-category": { darwin: "macos", win32: "windows" }[process.platform] ?? "linux",
    "x-os-version": release(),
    // the machine the sign-in stored, named on every request
    "x-device-mid": DEVICE,
    "x-request-id": h["x-request-id"],
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": h["x-zcode-trace-id"],
    "x-zcode-query-source": "main_turn",
    // the user's query this turn answers, as 3.17.2 names it
    "x-query-id": _internal.queryOf(JSON.stringify(agentBody), _internal.sessionOf("", DEVICE)),
    // the conversation, as ZCode names it; the agent told none (#387)
    "x-session-id": _internal.sessionOf("", DEVICE),
  })
  expect(h["x-query-id"]).toMatch(UUID)
  expect(h["x-api-key"]).toBeUndefined()
  expect(h["x-device-mid"]).toBe(DEVICE)
})

// What Claude Code sends magpie, which magpie's gateway passes on to a
// provider without an account of its own, as a plugin's is: its betas,
// x-app, its SDK's x-stainless-* and ?beta=true. ZCode sends none of it.
const CLAUDE_CODE = {
  "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27",
  "anthropic-dangerous-direct-browser-access": "true",
  "x-app": "cli",
  "x-claude-code-session-id": "0b6f0c55-5e3a-4c55-9d0e-6c7c1f3a2b11",
  "x-stainless-lang": "js",
  "x-stainless-package-version": "0.60.0",
  "x-stainless-os": "MacOS",
  "x-stainless-arch": "arm64",
  "x-stainless-runtime": "node",
  "x-stainless-runtime-version": "v24.3.0",
  "x-stainless-retry-count": "0",
  "x-stainless-timeout": "600",
  accept: "application/json, text/event-stream",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
}

test("a Start Plan request from Claude Code goes with ZCode's headers alone, without ?beta=true", async () => {
  for (const asRequest of [false, true]) {
    got.length = 0
    const r = await send(start("zai"), JSON.stringify(agentBody), { url: "https://api.z.ai/api/anthropic/v1/messages?beta=true", asRequest, extra: CLAUDE_CODE })
    expect(r.path).toBe("/zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages")
    expect(r.query).toBe("")
    const h = own(r.headers)
    for (const k of Object.keys(CLAUDE_CODE)) if (!TRANSPORT.has(k)) expect(h[k]).toBeUndefined()
    expect(Object.keys(h).sort()).toEqual(
      ["authorization", "anthropic-version", "content-type", "http-referer", "user-agent", "x-zcode-app-version", "x-title", "x-release-channel", "x-client-language", "x-client-timezone", "x-zcode-agent", "x-platform", "x-os-category", "x-os-version", "x-device-mid", "x-request-id", "x-zcode-session-type", "x-zcode-trace-id", "x-zcode-query-source", "x-query-id", "x-session-id"].sort(),
    )
    expect(r.headers.accept).not.toBe(CLAUDE_CODE.accept)
  }
})

test("a GLM Coding Plan request keeps the agent's query and headers", async () => {
  const r = await send({ type: "api", key: "one.secret", metadata: { site: "zai" } }, JSON.stringify(agentBody), { url: "https://api.z.ai/api/anthropic/v1/messages?beta=true", extra: { "anthropic-beta": "x-1" } })
  expect(r.query).toBe("?beta=true")
  expect(r.headers["anthropic-beta"]).toBe("x-1")
})

test("a Start Plan request's body is dressed as ZCode's", async () => {
  const r = await send(start("zai"), JSON.stringify(agentBody))
  const b = JSON.parse(r.body)
  expect(b).toEqual({
    model: "GLM-5.3-Flash",
    max_tokens: 32000,
    thinking: { type: "enabled", budget_tokens: 16000 },
    system: zcodeSystem(AGENT_OWN),
    messages: [
      metaTurn("account:zai-start-plan/GLM-5.3-Flash"),
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }, { type: "text", text: "and now?", cache_control: eph }] },
    ],
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
    metadata: { other: "kept", user_id: userID() },
    stream: true,
  })
  // the blocks' texts, by the plugin's hashes
  expect(sha(b.system[0].text)).toBe("7779642ea44a4696")
  expect(sha(b.system[1].text)).toBe("aac4ba4cc7b555b3")
  const dyn = b.system[2].text
  expect(dyn.startsWith("\n\n" + PROMPT.dynamicBehavior + "\n\n" + PROMPT.contextManagement)).toBe(true)
  expect(dyn.endsWith(PROMPT.memoryNotes + "\n\nYou are opencode, an agent.\n\nProject instructions.")).toBe(true)
  expect(sha(dyn.slice(2, 2 + PROMPT.dynamicBehavior.length))).toBe("7d843753f3adae93")
  // no slash-skill guidance without a Skill tool in the request
  expect(dyn.includes(PROMPT.sessionGuidance)).toBe(false)
  // the environment and the powered-by line ride in the meta turn instead
  expect(dyn.includes("# Environment")).toBe(false)
  expect(sha(b.system[2].text)).toBe(sha("\n\n" + [PROMPT.dynamicBehavior, PROMPT.contextManagement, PROMPT.finishingWork, PROMPT.memoryNotes, ...AGENT_OWN].join("\n\n")))
  expect(b.metadata.user_id).toBe(userID())
  // exactly one cache mark in the turns, and none on the tools
  expect((r.body.match(/cache_control/g) ?? []).length).toBe(4)
})

test("a Skill tool brings the slash-skill guidance into the third block", async () => {
  const body = { ...agentBody, tools: [{ name: "Skill", description: "Invoke a skill", input_schema: { type: "object" } }] }
  const r = await send(start("zai"), JSON.stringify(body))
  const b = JSON.parse(r.body)
  const dyn = b.system[2].text
  expect(dyn.startsWith("\n\n" + PROMPT.dynamicBehavior + "\n\n" + PROMPT.sessionGuidance + "\n\n" + PROMPT.contextManagement)).toBe(true)
  expect(b.system).toEqual(zcodeSystem(AGENT_OWN, true))
})

test("a BigModel sign-in's Start Plan goes as ZCode 4.x sends it; a string turn takes the cache mark", async () => {
  const body = { model: "GLM-5.2", max_tokens: 100, system: "  Be brief.  ", messages: [{ role: "user", content: "hello" }] }
  const r = await send(start("bigmodel"), JSON.stringify(body), { url: "https://open.bigmodel.cn/api/anthropic/v1/messages" })
  expect(r.path).toBe("/zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages")
  expect(JSON.parse(r.body)).toEqual({
    model: "GLM-5.2",
    max_tokens: 100,
    system: zcodeSystem(["  Be brief.  "]),
    messages: [metaTurn("account:bigmodel-start-plan/GLM-5.2"), { role: "user", content: [{ type: "text", text: "hello", cache_control: eph }] }],
    metadata: { user_id: userID() },
  })
})

test("a Start Plan body with no model has no powered-by line; a blank system adds nothing", async () => {
  const r = await send(start("zai"), JSON.stringify({ system: "   ", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }))
  expect(JSON.parse(r.body)).toEqual({
    system: zcodeSystem(),
    messages: [metaTurn(""), { role: "user", content: [{ type: "text", text: "x", cache_control: eph }] }],
    metadata: { user_id: userID() },
  })
})

test("a Start Plan request made as a Request, its body a stream, is dressed too", async () => {
  const r = await send(start("zai"), JSON.stringify(agentBody), { asRequest: true })
  expect(r.headers["x-title"]).toBe("Z Code@electron")
  expect(JSON.parse(r.body).system).toEqual(zcodeSystem(AGENT_OWN))
  expect(Number(r.headers["content-length"])).toBe(Buffer.byteLength(r.body))
})

// #86 (Hipple): the plugin runs in magpie, so its process.cwd() is
// magpie's folder (C:\\Users\\<user>\\.config\\magpie), which the section
// said as the working directory, with "Is a git repository: no" whatever
// the folder, and magpie's shell. The folder and the repository are the
// agent's as magpie tells them, percent-encoded, and go to no vendor;
// what isn't told isn't said.
test("a Start Plan request says the agent's folder as magpie tells it, and no folder when not told (#86)", async () => {
  const dir = "C:\\Users\\me\\My Proj 中文 & <x>"
  let r = await send(start("zai"), JSON.stringify(agentBody), { place: { dir: encodeURIComponent(dir), git: "yes" } })
  expect(JSON.parse(r.body).system).toEqual(zcodeSystem(AGENT_OWN))
  expect(JSON.parse(r.body).messages[0]).toEqual(
    metaTurn("account:zai-start-plan/GLM-5.3-Flash", [" - Primary working directory: " + dir, " - Is a git repository: true"]),
  )
  expect(r.headers["x-magpie-work-dir"]).toBeUndefined()
  expect(r.headers["x-magpie-work-git"]).toBeUndefined()
  got.length = 0
  r = await send(start("zai"), JSON.stringify(agentBody), { place: { dir: encodeURIComponent("/Users/me/notes"), git: "no" } })
  expect(JSON.parse(r.body).messages[0].content[0].text).toContain(" - Primary working directory: /Users/me/notes\n - Is a git repository: false\n - Platform: ")
  got.length = 0
  // a folder whose repository magpie doesn't know: no git line
  r = await send(start("zai"), JSON.stringify(agentBody), { place: { dir: encodeURIComponent("/srv/x") } })
  expect(JSON.parse(r.body).messages[0].content[0].text).toContain(" - Primary working directory: /srv/x\n - Platform: ")
  got.length = 0
  // nothing told (an older magpie, an agent that says no folder): neither
  // line, and never the plugin's own folder or shell
  r = await send(start("zai"), JSON.stringify(agentBody), { place: { git: "yes" } })
  const text = JSON.parse(r.body).messages[0].content[0].text
  expect(JSON.parse(r.body).system).toEqual(zcodeSystem(AGENT_OWN))
  expect(text).not.toContain("Primary working directory")
  expect(text).not.toContain("Is a git repository")
  expect(text).not.toContain(" - Shell:")
  expect(r.body).not.toContain(JSON.stringify(process.cwd()).slice(1, -1))
  expect(r.headers["x-magpie-work-git"]).toBeUndefined()
})

test("magpie's word on the folder goes to no vendor on a Coding Plan request either", async () => {
  sentAsIs(
    await send({ type: "api", key: "one.secret", metadata: { site: "zai" } }, agentText, { place: { dir: "%2Fx", git: "no" } }),
    "one.secret",
    "/api.z.ai/api/anthropic/v1/messages",
    _internal.keyDevice("one.secret"),
  )
})

// the GLM Coding Plan and team seats: as the agent sent it, as 0.1.6 sent
// it, but for metadata.user_id naming the account's device and x-session-id
// the conversation, one UUID in both, as ZCode's client does on every plan
// (#387); the agent named no session, so it is the device's
const agentText = JSON.stringify(agentBody)
const sentAsIs = (r, key, path, device) => {
  expect(r.path).toBe(path)
  const b = JSON.parse(r.body)
  const { "x-session-id": sid, ...h } = own(r.headers)
  expect(sid).toBe(_internal.sessionOf("", device))
  expect(JSON.parse(b.metadata.user_id)).toEqual({ device_id: device, account_uuid: "", session_id: sid })
  delete b.metadata.user_id
  expect(b).toEqual(agentBody)
  expect(h).toEqual({
    authorization: "Bearer " + key,
    "x-api-key": key,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    "user-agent": "ai-sdk/anthropic/3.0.81",
  })
}

test("a GLM Coding Plan key's request goes as the agent sent it", async () => {
  sentAsIs(await send({ type: "api", key: "one.secret", metadata: { site: "zai" } }, agentText), "one.secret", "/api.z.ai/api/anthropic/v1/messages", _internal.keyDevice("one.secret"))
  got.length = 0
  sentAsIs(await send({ type: "api", key: "two.secret", metadata: { site: "bigmodel" } }, agentText, { url: "https://open.bigmodel.cn/api/anthropic/v1/messages" }), "two.secret", "/open.bigmodel.cn/api/anthropic/v1/messages", _internal.keyDevice("two.secret"))
})

test("a team seat's request goes as the agent sent it, ZCode's token or not", async () => {
  const s = { site: "zai", base: "https://api.z.ai/api/anthropic", key: "seat.secret", token: "tok", org: "o1", project: "p1", jwt, device: DEVICE }
  const auth = { type: "oauth", access: s.key, refresh: JSON.stringify(s), expires: 0 }
  sentAsIs(await send(auth, agentText, { requests: 2 }), "seat.secret", "/api.z.ai/api/anthropic/v1/messages", DEVICE)
  expect(got.filter((r) => r.path.endsWith("/billing/balance"))).toHaveLength(1)
  expect(got.filter((r) => r.path.endsWith("/subscription/list"))).toHaveLength(0)
  got.length = 0
  sentAsIs(await send({ ...auth, refresh: JSON.stringify({ ...s, jwt: "" }) }, agentText), "seat.secret", "/api.z.ai/api/anthropic/v1/messages", DEVICE)
  expect(got).toHaveLength(1)
})

// magpie's provider.ZCodeRestrictedHint and provider.BlockedHint, word for word
const START_RESTRICTED = "ZCode's risk control blocked this account for unusual activity (code 3012); it rests, and the group's other providers are used. If the ZCode app fails on this account too, only ZCode support can lift the block"
const START_EDGE = "the provider's network firewall blocked requests from this IP; wait a while, or switch to another network or proxy"

// plugins#649: a block page is the address's, so the requests after it are
// held off zcode.z.ai a while, from every account of the process, and
// answered with the same 405 and hint; the coding plan, on another host,
// goes on. A 3012 is the account's and holds nothing.
test("a block page holds the Start Plan off zcode.z.ai for every account a while, and nothing else (plugins#649)", async () => {
  const ask = async (auth) => {
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
    const res = await opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
    return { status: res.status, text: await res.text(), signIn: res.headers.get("x-magpie-sign-in") }
  }
  const messages = () => got.filter((r) => r.path.endsWith("/messages")).length
  // a 3012 holds nothing: the next request is asked
  answer = () => Response.json({ code: 3012, msg: "request has been blocked due to unusual activity." }, { status: 405 })
  await ask(start("zai"))
  await ask(start("zai"))
  expect(messages()).toBe(2)
  got.length = 0
  answer = () => new Response("<html>Sorry, your request has been blocked due to unusual activity. errors.aliyun.com</html>", { status: 405, headers: { "content-type": "text/html" } })
  const before = Date.now()
  let r = await ask(start("zai"))
  expect(r.status).toBe(405)
  expect(messages()).toBe(1)
  expect(_internal.edge.until).toBeGreaterThanOrEqual(before + _internal.EDGE_HOLD)
  expect(_internal.edge.until).toBeLessThanOrEqual(Date.now() + _internal.EDGE_HOLD)
  // held: the same account and another one are answered here, with the
  // same status and magpie's BlockedHint, so the gateway still falls back
  answer = () => Response.json({ type: "message", content: [] })
  const other = { type: "oauth", access: jwt, refresh: JSON.stringify({ site: "zai", device: "99999999-2222-4333-8444-555555555555", jwt, plan: "Start Plan" }), expires: 0 }
  for (const auth of [start("zai"), other]) {
    r = await ask(auth)
    expect(r.status).toBe(405)
    expect(r.signIn).toBe("kept")
    const e = JSON.parse(r.text).error
    expect(e.type).toBe("permission_error")
    expect(e.message).toStartWith("405 Method Not Allowed — " + START_EDGE + " (")
    expect(e.message).toMatch(/until \d\d:\d\d:\d\d/)
  }
  expect(messages()).toBe(1)
  // a GLM Coding Plan key goes to api.z.ai, held or not
  r = await ask({ type: "api", key: "one.secret", metadata: { site: "zai" } })
  expect(r.status).toBe(200)
  expect(messages()).toBe(2)
  // once the hold is over, the Start Plan is asked again
  _internal.edge.until = Date.now() - 1
  r = await ask(start("zai"))
  expect(r.status).toBe(200)
  expect(messages()).toBe(3)
  // both holds on: the edge's 405 wins — an IP the firewall already refused
  // keeps that behavior, busy hold or not
  _internal.edge.until = Date.now() + _internal.EDGE_HOLD
  _internal.busyHold.until = Date.now() + _internal.BUSY_HOLD
  answer = () => Response.json({ type: "message", content: [] })
  r = await ask(start("zai"))
  expect(r.status).toBe(405)
  expect(JSON.parse(r.text).error.message).toStartWith("405 Method Not Allowed — " + START_EDGE)
  _internal.busyHold.until = 0
})

test("the Start Plan's 3012 says ZCode blocked the account, and a block page the network (plugins#348, #425)", async () => {
  const ask = async (auth, url = "https://api.z.ai/api/anthropic/v1/messages") => {
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
    const res = await opts.fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
    return { status: res.status, text: await res.text(), signIn: res.headers.get("x-magpie-sign-in") }
  }
  // zcode.z.ai's answer as plugins#348 has it, byte for byte: ZCode's
  // words with the code, then what they mean, never a network block
  answer = () => new Response('{ "code": 3012, "msg": "request has been blocked due to unusual activity.", "logid": "202610241036161d8571a39683011267ff" }', { status: 405, headers: { "content-type": "application/json" } })
  let r = await ask(start("zai"))
  expect(r.status).toBe(405)
  expect(JSON.parse(r.text)).toEqual({ type: "error", error: { type: "permission_error", message: "request has been blocked due to unusual activity. (405, code 3012) — " + START_RESTRICTED } })
  expect(r.text).not.toMatch(/network|IP\b|sends it as/)
  expect(r.signIn).toBe("kept")
  // a bare 405 is the same block
  answer = () => new Response("", { status: 405 })
  r = await ask(start("zai"))
  expect(JSON.parse(r.text).error.message).toBe("405 Method Not Allowed — " + START_RESTRICTED)
  // code 3012 under another status: the vendor's own words, then the hint
  answer = () => Response.json({ code: 3012, msg: "method not allowed" }, { status: 403 })
  r = await ask(start("zai"))
  expect(r.status).toBe(403)
  expect(JSON.parse(r.text).error.message).toBe("method not allowed (403, code 3012) — " + START_RESTRICTED)
  // the edge firewall's block page: its status, then the network's hint,
  // and none of the page's words
  answer = () => new Response("<html>Sorry, your request has been blocked due to unusual activity. errors.aliyun.com</html>", { status: 405, headers: { "content-type": "text/html" } })
  r = await ask(start("zai"))
  expect(r.status).toBe(405)
  expect(JSON.parse(r.text)).toEqual({ type: "error", error: { type: "permission_error", message: "405 Method Not Allowed — " + START_EDGE } })
  expect(r.text).not.toMatch(/request has been blocked/)
  _internal.edge.until = 0
  // any other refusal of the Start Plan goes on as it came
  answer = () => Response.json({ type: "error", error: { type: "overloaded_error", message: "busy" } }, { status: 529 })
  r = await ask(start("zai"))
  expect(r.status).toBe(529)
  expect(JSON.parse(r.text).error.message).toBe("busy")
  // a GLM Coding Plan's 405 is not the Start Plan's, and says nothing of it
  answer = () => new Response("request has been blocked", { status: 405 })
  r = await ask({ type: "api", key: "one.secret", metadata: { site: "zai" } })
  expect(r.status).toBe(405)
  expect(r.text).toBe("request has been blocked")
})

// 11-06: two days' logs show a burst of 3008 concurrency caps is the edge
// firewall's countdown — 3–7 minutes of ~18 requests/min later the whole IP
// is refused 405 for 1–2 hours. askBusy's per-request waits absorb ~90% of
// the caps, so neither magpie nor the agent ever sees that the address is
// saturated. A run of caps in one minute now holds the Start Plan off for
// three minutes, process-wide, and answers with a 429 + Retry-After so
// magpie still rests the account and asks the group's next provider. The
// coding plan, on another host, is never held.
// plugins#1635, #1639: zcode.z.ai answers a client version it no longer
// serves with this 200, byte for byte as #1639 has it, on a stream too. The
// request goes as 4.0.0, and the empty answer reaches magpie as a 400 that
// says why, never a 200 that did not stream (magpie's 502, asked again).
test("a Start Plan request asks as ZCode 4.0.0, and the empty envelope is a 400 that names the version (plugins#1639)", async () => {
  const EMPTY = '{"code":0,"msg":"","logid":"20261127172322c360cb19f4fd74daf8fd"}'
  for (const stream of [true, false]) {
    answer = () => new Response(EMPTY, { status: 200, headers: { "content-type": "application/json" } })
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => start("zai"), { id: "zcode" })
    const res = await opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: JSON.stringify({ ...agentBody, stream }) })
    const m = got.filter((r) => r.path.endsWith("/messages"))
    expect(m.length).toBe(1)
    expect(m[0].path).toBe("/zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages")
    expect(m[0].headers["x-zcode-app-version"]).toBe("4.0.0")
    expect(m[0].headers["user-agent"]).toBe("ZCode/4.0.0 ai-sdk/anthropic/3.0.81")
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain("(4.0.0)")
    got.length = 0
    _internal.startGate.lanes.clear()
  }
})

test("a run of busy caps holds the Start Plan off before the IP is blocked, and nothing else", async () => {
  const waits = _internal.BUSY_WAITS.splice(0)
  _internal.BUSY_WAITS.push(1)
  try {
  const ask = async (auth) => {
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
    const res = await opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
    return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after"), signIn: res.headers.get("x-magpie-sign-in") }
  }
  const messages = () => got.filter((r) => r.path.endsWith("/messages")).length
  const busy = () => Response.json({ code: "3008", msg: "user concurrency limit exceeded" }, { status: 429 })
  // one cap alone is a turn not come: no hold, and the request still went
  // upstream (it came back a 429 after the waits, not a local one)
  answer = busy
  expect((await ask(start("zai"))).status).toBe(429)
  expect(messages()).toBeGreaterThanOrEqual(1)
  expect(_internal.busyHold.until).toBe(0)
  // a run of them holds the gift, with a 429 magpie reads as a rate limit
  const before = Date.now()
  for (let i = 0; i < 4; i++) await ask(start("zai"))
  expect(_internal.busyHold.until).toBeGreaterThanOrEqual(before + _internal.BUSY_HOLD)
  expect(_internal.busyHold.until).toBeLessThanOrEqual(Date.now() + _internal.BUSY_HOLD)
  got.length = 0
  answer = () => Response.json({ type: "message", content: [] })
  const other = { type: "oauth", access: jwt, refresh: JSON.stringify({ site: "zai", device: "9999***4333-8444***5555", jwt, plan: "Start Plan" }), expires: 0 }
  for (const auth of [start("zai"), other]) {
    const r = await ask(auth)
    expect(r.status).toBe(429)
    expect(r.signIn).toBe("kept")
    expect(r.retryAfter).toMatch(/^\d+$/)
    expect(Number(r.retryAfter)).toBeGreaterThan(0)
    expect(Number(r.retryAfter)).toBeLessThanOrEqual(Math.ceil(_internal.BUSY_HOLD / 1000))
    const e = JSON.parse(r.text).error
    expect(e.type).toBe("rate_limit_error")
    expect(e.message).toContain("ZCode turned away 5 requests in the last minute")
  }
  expect(messages()).toBe(0)
  // the coding plan goes on, held or not
  const plan = await ask({ type: "api", key: "one.secret", metadata: { site: "zai" } })
  expect(plan.status).toBe(200)
  expect(messages()).toBe(1)
  // the hold is over: the Start Plan is asked again, one cap does not re-arm
  // it — with hits left as the arming left them (empty), not cleared by hand
  _internal.busyHold.until = Date.now() - 1
  answer = busy
  expect((await ask(start("zai"))).status).toBe(429)
  expect(_internal.busyHold.until).toBeLessThanOrEqual(Date.now())
  _internal.busyHold.until = 0
  } finally {
    _internal.BUSY_WAITS.length = 0
    _internal.BUSY_WAITS.push(...waits)
    _internal.busyHold.now = () => Date.now()
  }
})

// The clock is the hold's own, moved by the test: caps spread over more than
// a window never arm a hold, caps landing while the hold is on count toward
// nothing, and the hold ends by the clock without the hits being cleared by
// hand.
test("the busy hold reads its clock: a spread run holds nothing, caps during the hold count toward nothing", async () => {
  const waits = _internal.BUSY_WAITS.splice(0)
  _internal.BUSY_WAITS.push(1)
  const ask = async (auth) => {
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
    return opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
  }
  let clock = 1_000_000_000_000
  _internal.busyHold.now = () => clock
  try {
    answer = () => Response.json({ code: "3008", msg: "user concurrency limit exceeded" }, { status: 429 })
    // five caps, each a minute and a second apart: no window ever holds five
    for (let i = 0; i < 5; i++) {
      clock += 61_000
      await ask(start("zai"))
    }
    expect(_internal.busyHold.until).toBe(0)
    // a fast run arms it; caps landing while the hold is on are not counted
    clock += 1_000
    for (let i = 0; i < 5; i++) await ask(start("zai"))
    const armedAt = clock
    expect(_internal.busyHold.until).toBe(armedAt + _internal.BUSY_HOLD)
    for (let i = 0; i < 9; i++) {
      clock += 1_000
      await ask(start("zai"))
    }
    expect(_internal.busyHold.until).toBe(armedAt + _internal.BUSY_HOLD)
    // the hold expires by the clock with hits empty: one cap does not re-arm
    clock = armedAt + _internal.BUSY_HOLD + 1_000
    expect((await ask(start("zai"))).status).toBe(429)
    expect(_internal.busyHold.until).toBeLessThanOrEqual(clock)
    _internal.busyHold.until = 0
  } finally {
    _internal.BUSY_WAITS.length = 0
    _internal.BUSY_WAITS.push(...waits)
    _internal.busyHold.now = () => Date.now()
    _internal.busyHold.hits.length = 0
  }
})

// The hold's guard is the one the serial tests cannot see: requests already
// in flight when the hold arms get their counted cap after it. Hold the
// clock still, put 12 Start Plan requests in flight at once — twelve
// accounts, one each, so each cap is a lone request's, the kind that counts
// (two or more of one account's narrow its gate instead, plugins#438) — and
// answer them all 3008 after they
// have all reached the fake. No first cap counts; the re-asks are parked on
// a second gate until all twelve have reached the fake too, then refused
// again, and the fifth of those arms the hold. With the guard gone, the
// seven after it count toward a second hold. (plugins#1036: with the re-asks
// answered as they came, a request whose first answer came late found the
// hold already armed by the others' re-asks and never asked again, 20 asks
// and not 24.)
test("caps that land after the hold armed change neither hits nor until (requests in flight)", async () => {
  const waits = _internal.BUSY_WAITS.splice(0)
  _internal.BUSY_WAITS.push(1)
  try {
    routeToFake()
    // twelve in flight at once, more than the address's gate lets go
    // (startGate.address): what the hold does with such a run is under test
    _internal.startGate.address = 12
    let clock = 1_000_000_000_000
    _internal.busyHold.now = () => clock
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const accounts = Array.from({ length: 12 }, (_, i) => i + 1).map((n) => {
      const own = ["{}", JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, n })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".sig"
      const s = { site: "zai", device: DEVICE, jwt: own, plan: "Start Plan" }
      return { type: "oauth", access: own, refresh: JSON.stringify(s), expires: 0 }
    })
    const loaders = await Promise.all(accounts.map((a) => hooks.auth.loader(async () => a, { id: "zcode" })))
    // the fake parks the twelve first asks on one gate and the twelve
    // re-asks on another, each until the test opens it
    let open = () => {}
    let openAgain = () => {}
    const gate = new Promise((r) => (open = r))
    const again = new Promise((r) => (openAgain = r))
    let asked = 0
    answer = async () => {
      await (++asked <= 12 ? gate : again)
      return Response.json({ code: "3008", msg: "user concurrency limit exceeded" }, { status: 429 })
    }
    const all = loaders.flatMap((opts) =>
      Array.from({ length: 1 }, () =>
        opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })))
    // every request is in flight (reached the fake) before any answer comes
    while (got.filter((r) => r.path.endsWith("/messages")).length < 12) await Bun.sleep(5)
    expect(got.filter((r) => r.path.endsWith("/messages")).length).toBe(12)
    clock += 1_000
    open()
    // every re-ask is in flight before any is refused: none can find the
    // hold armed by the others and stay home
    while (got.filter((r) => r.path.endsWith("/messages")).length < 24) await Bun.sleep(5)
    expect(_internal.busyHold.until).toBe(0)
    openAgain()
    const rs = await Promise.all(all)
    // every request was refused twice; the fifth second refusal armed the
    // hold, and the ones after it changed neither hits nor until. Each
    // answer is the hold's own 429 with its Retry-After or, for the four
    // that armed it, busyAnswer's
    expect(rs.every((r) => r.status === 429)).toBe(true)
    expect(got.filter((r) => r.path.endsWith("/messages")).length).toBe(24)
    expect(rs.filter((r) => r.headers.get("retry-after") === String(_internal.BUSY_HOLD / 1000)).length).toBeGreaterThanOrEqual(8)
    expect(_internal.busyHold.hits.length).toBe(0)
    expect(_internal.busyHold.until).toBe(clock + _internal.BUSY_HOLD)
  } finally {
    _internal.BUSY_WAITS.length = 0
    _internal.BUSY_WAITS.push(...waits)
    _internal.busyHold.now = () => Date.now()
    _internal.busyHold.hits.length = 0
    _internal.busyHold.until = 0
  }
})

// A slow handful of caps is a plan at its limit, not a firewall countdown:
// the old per-request waits keep serving it. (Only caps on the Start Plan
// count; a coding plan's caps must never hold the gift.)
test("a few caps do not hold the Start Plan, and coding plan caps hold nothing", async () => {
  const waits = _internal.BUSY_WAITS.splice(0)
  _internal.BUSY_WAITS.push(1)
  try {
  const ask = async (auth) => {
    routeToFake()
    const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async () => {} } } })
    const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
    return opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
  }
  answer = () => Response.json({ code: "3008", msg: "user concurrency limit exceeded" }, { status: 429 })
  for (let i = 0; i < 4; i++) expect((await ask(start("zai"))).status).toBe(429)
  expect(_internal.busyHold.until).toBe(0)
  // the same run on the coding plan leaves the gift alone
  for (let i = 0; i < 8; i++) await ask({ type: "api", key: "one.secret", metadata: { site: "zai" } })
  expect(_internal.busyHold.until).toBe(0)
  _internal.busyHold.hits.length = 0
  } finally {
    _internal.BUSY_WAITS.length = 0
    _internal.BUSY_WAITS.push(...waits)
    _internal.busyHold.now = () => Date.now()
  }
})

// 3.17.2's x-query-id (createModelRequestAttributionHeaders) names the
// user's query: every request of one turn, the tool calls on the way
// among them, carries the same, and what the user says next a new one.
test("x-query-id is the turn's: the same through tool results, new for the next user message", () => {
  const q = (messages, sid = "s1") => _internal.queryOf(JSON.stringify({ messages }), sid)
  const ask = { role: "user", content: [{ type: "text", text: "fix it" }] }
  const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.go" }] }
  const first = q([ask])
  expect(first).toMatch(UUID)
  expect(q([ask, call, result])).toBe(first)
  expect(q([ask, call, result, { role: "assistant", content: "done" }, { role: "user", content: "thanks" }])).not.toBe(first)
  expect(q([ask], "s2")).not.toBe(first)
  // nothing the user said, or a body that doesn't read: none
  expect(q([result])).toBe("")
  expect(_internal.queryOf("{", "s1")).toBe("")
})

// The sign-in's state may carry the computer its requests are sent as:
// then ZCode's platform, OS, language and timezone headers and the
// prompt's platform and OS lines name it, and the day is its timezone's.
test("a Start Plan request names the sign-in's computer", async () => {
  const r = await send(start("zai", COMPUTER), JSON.stringify(agentBody))
  computerRequest(r, COMPUTER)
  expect(r.headers["x-client-language"]).toBe("zh-CN")
})

test("a computer's language is named as it is", async () => {
  const c = { ...COMPUTER, language: "en-GB" }
  const r = await send(start("zai", c), JSON.stringify(agentBody))
  computerRequest(r, c)
  expect(r.headers["x-client-language"]).toBe("en-GB")
})

test("the day is the sign-in's computer's", async () => {
  const { setSystemTime } = await import("bun:test")
  setSystemTime(new Date("2026-12-04T10:30:00Z"))
  try {
    const r = await send(start("zai", { ...COMPUTER, timezone: "Pacific/Kiritimati" }), JSON.stringify(agentBody))
    expect(JSON.parse(r.body).messages[0].content[0].text).toContain("2026-12-05")
  } finally {
    setSystemTime()
  }
})

test("a computer that isn't whole or valid names this computer instead", async () => {
  for (const computer of ["mac", { platform: "darwin" }, { ...COMPUTER, platform: "haiku" }, { ...COMPUTER, timezone: "Mars/Olympus" }]) {
    got.length = 0
    const r = await send(start("zai", computer), JSON.stringify(agentBody))
    const h = own(r.headers)
    expect(h["x-platform"]).toBe(`${process.platform}-${process.arch}`)
    expect(h["x-os-version"]).toBe(release())
    expect(h["x-client-timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(JSON.parse(r.body).messages[0].content[0].text).toContain(` - Platform: ${process.platform}\n - OS Version: ${osVersion}\n`)
  }
})

// a team seat's key, read during a request and written back into the
// state, keeps the computer the state carried
test("a team seat's key written into the state keeps its computer", async () => {
  const computer = { ...COMPUTER }
  const s = { site: "zai", key: "", token: "tok", org: "c-org", project: "c-proj", computer }
  const auth = { type: "oauth", access: "", refresh: JSON.stringify(s), expires: 0 }
  const sets = []
  // the team's key list and its secret, as call unwraps them
  answer = (req) =>
    Response.json(
      new URL(req.url).pathname.endsWith("/api_keys")
        ? { code: 0, msg: "", data: [{ name: "zcode-team-api-key", keyType: 2, apiKey: "c-id" }] }
        : { code: 0, msg: "", data: { secretKey: "c-secret" } },
    )
  routeToFake()
  const hooks = await ZCodeAuthPlugin({ client: { auth: { set: async (a) => sets.push(a) } } })
  const opts = await hooks.auth.loader(async () => auth, { id: "zcode" })
  const res = await opts.fetch("https://api.z.ai/api/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "zcode" }, body: agentText })
  await res.text()
  expect(sets.length).toBe(1)
  expect(JSON.parse(sets[0].body.refresh).computer).toEqual(computer)
})
