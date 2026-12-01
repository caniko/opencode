import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { shellEnvironment } from "../../src/plugin/shell-environment"
import { resolveProjectPortalTmpdir } from "../../src/plugin/project-portal-tmpdir"
import type { Hooks } from "@opencode-ai/plugin"

test("keeps the legacy overlay separate and applies explicit removals before later overrides", async () => {
  const base = { PATH: "/backend", REMOVE: "inherited", KEEP: "base" }
  const result = await Effect.runPromise(
    shellEnvironment(
      {
        trigger: (_name, input, output) =>
          Effect.sync(() => {
            const args = input as Parameters<NonNullable<Hooks["shell.env"]>>[0]
            const extra = output as Parameters<NonNullable<Hooks["shell.env"]>>[1]
            expect(args.env).toEqual(base)
            expect(extra.env).toEqual({})
            extra.unset = ["REMOVE", "KEEP"]
            extra.env.KEEP = "later-plugin"
            return output
          }),
      },
      { cwd: "/project" },
      base,
    ),
  )
  expect(result.env).toEqual({ PATH: "/backend", KEEP: "later-plugin" })
  expect(result.resolved).toBe(true)
  expect(base.REMOVE).toBe("inherited")
})

test("does not opt legacy plugins into new executable selection", async () => {
  const result = await Effect.runPromise(
    shellEnvironment(
      {
        trigger: (_name, _input, output) => Effect.succeed({ ...output, env: { PATH: "/legacy" } }),
      },
      { cwd: "/project" },
      { PATH: "/base" },
    ),
  )
  expect(result).toEqual({ env: { PATH: "/legacy" }, resolved: false })
})

test("scopes TMPDIR to the checkout portal scratch directory while preserving explicit and plugin overrides", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencode-portal-tmpdir-")))
  try {
    const hostTmp = path.join(root, "scratch-tmp")
    const projectsScratch = path.join(hostTmp, "projects")
    const targetScratch = path.join(projectsScratch, "owned", "demo")
    const portal = path.join(root, "ProjectState", "by-project", "owned", "demo")
    const checkout = path.join(root, "projects", "owned", "demo")
    const nested = path.join(checkout, "src", "sub")
    const plainDir = path.join(root, "plain-no-portal")

    fs.mkdirSync(targetScratch, { recursive: true })
    fs.mkdirSync(portal, { recursive: true })
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true })
    fs.mkdirSync(nested, { recursive: true })
    fs.mkdirSync(plainDir, { recursive: true })
    fs.symlinkSync(targetScratch, path.join(portal, "scratch"))
    fs.symlinkSync(portal, path.join(checkout, ".work"))

    const base = { PATH: "/base", TMPDIR: hostTmp, CANIX_PORTAL_SCRATCH_ROOT: projectsScratch }
    const result = await Effect.runPromise(
      shellEnvironment(
        {
          trigger: (_name, input, output) =>
            Effect.sync(() => {
              const args = input as Parameters<NonNullable<Hooks["shell.env"]>>[0]
              expect(args.env.TMPDIR).toBe(targetScratch)
              return output
            }),
        },
        { cwd: nested },
        base,
        { hostTmpdir: hostTmp },
      ),
    )
    expect(result.env.TMPDIR).toBe(targetScratch)

    // Caller PTY explicit TMPDIR override must be preserved.
    const explicit = await Effect.runPromise(
      shellEnvironment(
        { trigger: (_name, _input, output) => Effect.succeed(output) },
        { cwd: nested },
        { ...base, TMPDIR: "/caller-pty-tmp" },
        { hostTmpdir: hostTmp, explicitEnv: { TMPDIR: "/caller-pty-tmp" } },
      ),
    )
    expect(explicit.env.TMPDIR).toBe("/caller-pty-tmp")

    // Leaving a portal checkout resets an inherited portal TMPDIR back to base host TMPDIR.
    const exited = await Effect.runPromise(
      shellEnvironment(
        { trigger: (_name, _input, output) => Effect.succeed(output) },
        { cwd: plainDir },
        { PATH: "/base", TMPDIR: targetScratch, CANIX_PORTAL_SCRATCH_ROOT: projectsScratch },
        { hostTmpdir: hostTmp },
      ),
    )
    expect(exited.env.TMPDIR).toBe(hostTmp)

    const overridden = await Effect.runPromise(
      shellEnvironment(
        {
          trigger: (_name, _input, output) => Effect.succeed({ ...output, env: { TMPDIR: "/plugin-override" } }),
        },
        { cwd: nested },
        base,
        { hostTmpdir: hostTmp },
      ),
    )
    expect(overridden.env.TMPDIR).toBe("/plugin-override")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("rejects portal scratch symlinks that escape the scratch root or mismatch checkout key", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencode-portal-escape-")))
  try {
    const hostTmp = path.join(root, "scratch-tmp")
    const projectsScratch = path.join(hostTmp, "projects")
    const outside = path.join(root, "outside")
    const otherScratch = path.join(projectsScratch, "owned", "other")
    const portal = path.join(root, "ProjectState", "by-project", "owned", "escape")
    const checkout = path.join(root, "projects", "owned", "escape")

    fs.mkdirSync(otherScratch, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.mkdirSync(portal, { recursive: true })
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true })
    fs.symlinkSync(outside, path.join(portal, "scratch"))
    fs.symlinkSync(portal, path.join(checkout, ".work"))

    expect(resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp })).toBeUndefined()

    // Mismatched scratch key under the same root must also be rejected.
    fs.unlinkSync(path.join(portal, "scratch"))
    fs.symlinkSync(otherScratch, path.join(portal, "scratch"))
    expect(resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp })).toBeUndefined()

    // Broken or symlink-divergent `..` targets that lexical normalization would collapse must be rejected under Bun.
    const ownScratch = path.join(projectsScratch, "owned", "escape")
    fs.mkdirSync(ownScratch, { recursive: true })
    fs.unlinkSync(path.join(portal, "scratch"))
    fs.symlinkSync(`${projectsScratch}/nonexistent/../owned/escape`, path.join(portal, "scratch"))
    expect(resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp })).toBeUndefined()

    const decoyRoot = path.join(root, "decoy-root")
    const decoySub = path.join(decoyRoot, "sub")
    const decoyTarget = path.join(decoyRoot, "owned", "escape")
    fs.mkdirSync(decoySub, { recursive: true })
    fs.mkdirSync(decoyTarget, { recursive: true })
    fs.symlinkSync(decoySub, path.join(projectsScratch, "sym-to-decoy"))
    fs.unlinkSync(path.join(portal, "scratch"))
    fs.symlinkSync(`${projectsScratch}/sym-to-decoy/../owned/escape`, path.join(portal, "scratch"))
    expect(resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp })).toBeUndefined()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
