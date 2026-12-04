# opencode-zcode-auth

An OpenCode / [magpie](https://usemagpie.ai) provider plugin for **ZCode**
(Z.ai and BigModel / 智谱 GLM Coding Plan).

This is **upstream `@magpie-community/opencode-zcode-auth` 0.1.77 verbatim,
plus four things it leaves out**. Everything upstream — 0.1.72's enc:v2
credential store, 0.1.74's ask-as-installed-ZCode versioning, 0.1.77's
Z.ai China (国内) sign-in and project access tokens for a key whose secret
the site won't copy, the rate-limit holds, the concurrency work, all of it —
is upstream's own code, unchanged.

1. **A guarded claim is solved hands-free.** ZCode guards claims with its
   Aliyun security check (`3007`); upstream deliberately leaves those to
   the app ("which only the app passes, so the daily check-in leaves it to
   the app"). This fork makes the proof the way the app's renderer does:
   the scene from client/configs runs its **traceless check** in a real
   browser (`attest.mjs` via `ego-browser`, anonymous, scene-bound, no
   account data in it), and the claim retries with
   `X-Aliyun-Captcha-Verify-Param` / `-Region`. Measured passing on 11-07
   and 11-14, ~1.6–3.4 s a check. The param is single-use — every claim
   makes a fresh one. Each solve is logged as it goes, named by account and
   plan. `ZCODE_ATTEST=off` keeps upstream's leave-it-to-the-app behaviour.
2. **Tools for any agent.** `zcode_gifts` lists what ZCode holds for every
   signed-in account; `zcode_claim_gifts` claims it across every account
   (or one, by `account`), captcha solved the same way.
3. **An account with no plan can still be added.** Upstream throws "this
   account has no GLM Coding Plan …" for an account holding only an
   unclaimed gift — exactly the one that needs adding so the claim can run.
   The fork signs it in as *gift-pending*.
4. **A claim's why says what went wrong.** The app's own sentence rides
   beside the code ("The claim quota for this plan has run out." on a 1005,
   11-14); the check-in and the tools say that, not the bare vendor code.

## Install

The package name is `opencode-zcode-auth`, so it does not collide with the
upstream `@magpie-community/opencode-zcode-auth`. Both provide the `zcode`
provider, so **remove the upstream one first** or magpie has two plugins
for one provider id.

```sh
cd ~/.config/magpie/plugins
bun remove @magpie-community/opencode-zcode-auth
bun add opencode-zcode-auth@github:player462/opencode-zcode-auth
```

A `github:` spec carries no npm version, so upstream's auto-update never
overwrites it. `magpie plugin list --json` shows
`opencode-zcode-auth@latest` with `provides: ["zcode"]` and the two tools.

The claim also runs from magpie's daily check-in (**Settings → Usage →
Plugins**): turn the account's check-in on and a gift is claimed — captcha
solved — as soon as ZCode offers it.

## Tests

```sh
HOME=$(mktemp -d) bun test
```

**318 tests pass**: upstream 0.1.77's own 311, plus 7 in `fork.test.mjs`
for the solver, the off switch, the per-plan param, the tools and the
gift-pending sign-in.
