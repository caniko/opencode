import * as fs from "node:fs"
import * as path from "node:path"

const MAX_ANCESTOR_DEPTH = 64
const MAX_GIT_META_BYTES = 4096
const PORTAL_LINK_NAME = ".work"
const SCRATCH_LINK_NAME = "scratch"
const PROJECTS_SEGMENT = "projects"
const BY_PROJECT_SEGMENT = "by-project"
const WORKTREES_SEGMENT = "worktrees"
const BASE_CHECKOUT_CLASSES = ["owned", "forks", "upstream", "personal", "local", "incubator"] as const

export interface ResolveProjectPortalTmpdirOptions {
  readonly platform?: NodeJS.Platform
  readonly hostTmpdir?: string | undefined
}

export interface ApplyProjectPortalTmpdirOptions extends ResolveProjectPortalTmpdirOptions {
  /**
   * Optional explicit environment map (e.g. caller-supplied PTY overrides).
   * When it sets `TMPDIR`, the explicit override wins over portal resolution.
   * Do not pass a pre-merged `{ ...process.env, ... }` map here.
   */
  readonly explicitEnv?: Readonly<Record<string, string | undefined>> | undefined
}

function isParentTraversal(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`)
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== "" && relative !== "." && !isParentTraversal(relative) && !path.isAbsolute(relative)
}

function isSameOrInside(root: string, candidate: string): boolean {
  return candidate === root || isStrictlyInside(root, candidate)
}

function normalizePosixKey(relativePath: string): string {
  return relativePath.split(path.sep).join("/")
}

function stripPortalSuffix(resolvedTmp: string): string {
  const marker = `${path.sep}${PROJECTS_SEGMENT}${path.sep}`
  const markerIndex = resolvedTmp.indexOf(marker)
  if (markerIndex !== -1) {
    return resolvedTmp.slice(0, markerIndex) || path.sep
  }
  if (path.basename(resolvedTmp) === PROJECTS_SEGMENT) {
    return path.dirname(resolvedTmp)
  }
  return resolvedTmp
}

function resolveBaseHostTmpdir(
  baseEnv: Readonly<Record<string, string | undefined>>,
  hostTmpdir: string | undefined,
  allowedRoot?: string,
): string | undefined {
  const explicitBase = baseEnv.CANIX_BASE_TMPDIR?.trim()
  if (explicitBase && path.isAbsolute(explicitBase)) {
    const resolvedExplicit = path.resolve(explicitBase)
    if (allowedRoot === undefined || !isInsideScratchRoot(allowedRoot, resolvedExplicit)) {
      return resolvedExplicit
    }
  }
  const rawTmp = hostTmpdir?.trim() || baseEnv.TMPDIR?.trim() || "/tmp"
  if (!path.isAbsolute(rawTmp)) {
    return undefined
  }
  const stripped = stripPortalSuffix(path.resolve(rawTmp))
  let fallback: string
  if (allowedRoot !== undefined && isInsideScratchRoot(allowedRoot, stripped)) {
    if (path.basename(allowedRoot) === PROJECTS_SEGMENT) {
      fallback = path.dirname(allowedRoot)
    } else {
      fallback = "/tmp"
    }
  } else {
    fallback = stripped
  }
  if (allowedRoot !== undefined && isInsideScratchRoot(allowedRoot, fallback)) {
    return undefined
  }
  return fallback
}

function resolveAllowedScratchRoot(
  baseEnv: Readonly<Record<string, string | undefined>>,
  hostTmpdir: string | undefined,
): string | undefined {
  const override = baseEnv.CANIX_PORTAL_SCRATCH_ROOT?.trim()
  if (override && path.isAbsolute(override)) {
    return path.resolve(override)
  }
  const baseHostTmp = resolveBaseHostTmpdir(baseEnv, hostTmpdir)
  if (baseHostTmp === undefined) {
    return undefined
  }
  return path.join(baseHostTmp, PROJECTS_SEGMENT)
}

function readSmallRegularFile(filePath: string): string | undefined {
  let fd: number | undefined
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    fd = fs.openSync(filePath, flags)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_GIT_META_BYTES) {
      return undefined
    }
    const buf = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, null)
      if (n <= 0) break
      offset += n
    }
    return buf.subarray(0, offset).toString("utf8")
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function findCheckoutWorkLink(startDir: string): {
  readonly checkoutRoot: string
  readonly workLink: string
} | undefined {
  let current: string
  try {
    current = fs.realpathSync(path.resolve(startDir))
  } catch {
    return undefined
  }
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const candidate = path.join(current, PORTAL_LINK_NAME)
    try {
      if (fs.lstatSync(candidate).isSymbolicLink()) {
        return { checkoutRoot: current, workLink: candidate }
      }
    } catch {
      // Missing or inaccessible `.work` at this level.
    }
    // Never walk past a Git checkout root into an enclosing repository.
    try {
      fs.lstatSync(path.join(current, ".git"))
      return undefined
    } catch {
      // Not a Git checkout root yet; continue upward.
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
  return undefined
}

function resolveGitPrimaryCheckout(checkoutRoot: string): string | undefined {
  const gitEntry = path.join(checkoutRoot, ".git")
  try {
    const canonicalCheckout = fs.realpathSync(checkoutRoot)
    const stat = fs.lstatSync(gitEntry)
    if (stat.isDirectory()) {
      return canonicalCheckout
    }
    if (!stat.isFile()) {
      return undefined
    }
    const content = readSmallRegularFile(gitEntry)
    if (content === undefined) {
      return undefined
    }
    const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? ""
    if (!firstLine.startsWith("gitdir:")) {
      return undefined
    }
    const rawGitDir = firstLine.slice("gitdir:".length).trim()
    if (!rawGitDir) {
      return undefined
    }
    const gitDir = fs.realpathSync(path.resolve(canonicalCheckout, rawGitDir))
    if (!fs.statSync(gitDir).isDirectory()) {
      return undefined
    }
    const backPointer = readSmallRegularFile(path.join(gitDir, "gitdir"))?.trim()
    if (!backPointer) {
      return undefined
    }
    const resolvedBackPointer = path.resolve(gitDir, backPointer)
    if (
      path.basename(resolvedBackPointer) !== ".git" ||
      fs.realpathSync(path.dirname(resolvedBackPointer)) !== canonicalCheckout
    ) {
      return undefined
    }
    const commondirFile = path.join(gitDir, "commondir")
    const commonRel = readSmallRegularFile(commondirFile)?.trim()
    if (!commonRel) {
      return undefined
    }
    const commonGitDir = fs.realpathSync(path.resolve(gitDir, commonRel))
    if (
      !fs.statSync(commonGitDir).isDirectory() ||
      path.basename(commonGitDir) !== ".git" ||
      path.dirname(gitDir) !== path.join(commonGitDir, WORKTREES_SEGMENT)
    ) {
      return undefined
    }
    return fs.realpathSync(path.dirname(commonGitDir))
  } catch {
    return undefined
  }
}

function resolveDisposableCloneBaseKey(projectsRoot: string, baseName: string): string | undefined {
  for (const cls of BASE_CHECKOUT_CLASSES) {
    const candidate = path.join(projectsRoot, cls, baseName)
    try {
      if (!fs.lstatSync(candidate).isDirectory()) {
        continue
      }
      if (fs.lstatSync(path.join(candidate, ".git")).isDirectory()) {
        return `${cls}/${baseName}`
      }
    } catch {
      // Missing or inaccessible candidate class; keep probing in priority order.
    }
  }
  return undefined
}

function matchesCheckoutPortalKey(
  primaryDir: string,
  portalKey: string,
  workspaceRootEnv: string | undefined,
): boolean {
  const segments = portalKey.split("/").filter(Boolean)
  if (segments.length < 2) {
    return false
  }

  let projectsRoot: string | undefined
  if (workspaceRootEnv?.trim() && path.isAbsolute(workspaceRootEnv.trim())) {
    try {
      projectsRoot = fs.realpathSync(workspaceRootEnv.trim())
    } catch {
      projectsRoot = path.resolve(workspaceRootEnv.trim())
    }
  } else {
    const marker = `${path.sep}${PROJECTS_SEGMENT}${path.sep}`
    const idx = primaryDir.lastIndexOf(marker)
    if (idx !== -1) {
      projectsRoot = path.join(primaryDir.slice(0, idx) || path.sep, PROJECTS_SEGMENT)
    } else {
      const childProjects = path.join(primaryDir, PROJECTS_SEGMENT)
      try {
        if (fs.statSync(childProjects).isDirectory()) {
          projectsRoot = fs.realpathSync(childProjects)
        }
      } catch {
        // Not a ProjectTree checkout root.
      }
    }
  }

  if (projectsRoot === undefined) {
    return false
  }

  if (path.dirname(projectsRoot) === primaryDir) {
    return portalKey === `owned/${path.basename(primaryDir)}`
  }

  if (!isStrictlyInside(projectsRoot, primaryDir)) {
    return false
  }
  const relKey = normalizePosixKey(path.relative(projectsRoot, primaryDir))

  if (relKey.startsWith(`${WORKTREES_SEGMENT}/`)) {
    const parts = relKey.split("/")
    const baseName = parts[1]
    if (parts.length < 3 || !baseName) {
      return false
    }
    const baseKey = resolveDisposableCloneBaseKey(projectsRoot, baseName)
    return baseKey !== undefined && portalKey === baseKey
  }

  return relKey === portalKey
}

function extractPortalKey(portalDir: string, workspaceStateEnv: string | undefined): string | undefined {
  if (workspaceStateEnv?.trim() && path.isAbsolute(workspaceStateEnv.trim())) {
    let byProjectRoot: string
    try {
      byProjectRoot = fs.realpathSync(path.join(workspaceStateEnv.trim(), BY_PROJECT_SEGMENT))
    } catch {
      return undefined
    }
    if (!isStrictlyInside(byProjectRoot, portalDir)) {
      return undefined
    }
    return normalizePosixKey(path.relative(byProjectRoot, portalDir))
  }

  const marker = `${path.sep}${BY_PROJECT_SEGMENT}${path.sep}`
  const idx = portalDir.lastIndexOf(marker)
  if (idx === -1) {
    return undefined
  }
  const key = normalizePosixKey(portalDir.slice(idx + marker.length))
  return key.split("/").filter(Boolean).length >= 2 ? key : undefined
}

function verifyExistingProvisionedDir(canonicalRoot: string, target: string): boolean {
  const relative = path.relative(canonicalRoot, target)
  if (!relative || isParentTraversal(relative) || path.isAbsolute(relative)) {
    return false
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined
  try {
    const rootStat = fs.lstatSync(canonicalRoot)
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      (currentUid !== undefined && rootStat.uid !== currentUid)
    ) {
      return false
    }
  } catch {
    return false
  }
  let current = canonicalRoot
  let sawSegment = false
  for (const segment of relative.split(path.sep)) {
    if (!segment || segment === ".") continue
    sawSegment = true
    current = path.join(current, segment)
    try {
      const stat = fs.lstatSync(current)
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        (currentUid !== undefined && stat.uid !== currentUid)
      ) {
        return false
      }
    } catch {
      return false
    }
  }
  return sawSegment
}

/**
 * Resolve the already-provisioned per-project portal scratch directory for `cwd`
 * (`<checkout>/.work -> <ProjectState>/by-project/<key>`,
 * `<portal>/scratch -> <scratchRoot>/<key>`).
 *
 * Performs read-only validation without creating directories at spawn time:
 * verifies `.git` checkout identity matches the portal key, verifies the
 * scratch key matches the portal key, and verifies every path component under
 * the canonical scratch root is an existing real directory owned by the current
 * user. Returns `undefined` on any mismatch or opt-out; never throws.
 */
export function resolveProjectPortalTmpdir(
  cwd: string | null | undefined,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options?: ResolveProjectPortalTmpdirOptions,
): string | undefined {
  const platform = options?.platform ?? process.platform
  if (platform === "win32") {
    return undefined
  }
  if (baseEnv.OPENCODE_DISABLE_PORTAL_TMPDIR === "1" || baseEnv.T3_DISABLE_PORTAL_TMPDIR === "1") {
    return undefined
  }
  const trimmedCwd = cwd?.trim()
  if (!trimmedCwd || !path.isAbsolute(trimmedCwd)) {
    return undefined
  }

  const allowedRoot = resolveAllowedScratchRoot(baseEnv, options?.hostTmpdir)
  if (allowedRoot === undefined) {
    return undefined
  }
  if (resolveBaseHostTmpdir(baseEnv, options?.hostTmpdir, allowedRoot) === undefined) {
    return undefined
  }

  try {
    if (!fs.statSync(trimmedCwd).isDirectory()) {
      return undefined
    }

    const rootStat = fs.lstatSync(allowedRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return undefined
    }
    const canonicalRoot = fs.realpathSync(allowedRoot)

    const found = findCheckoutWorkLink(trimmedCwd)
    if (found === undefined) {
      return undefined
    }

    const primaryCheckout = resolveGitPrimaryCheckout(found.checkoutRoot)
    if (primaryCheckout === undefined) {
      return undefined
    }

    const portalDir = fs.realpathSync(found.workLink)
    if (!fs.statSync(portalDir).isDirectory()) {
      return undefined
    }

    const portalKey = extractPortalKey(portalDir, baseEnv.WORKSPACE_STATE)
    if (portalKey === undefined) {
      return undefined
    }

    if (!matchesCheckoutPortalKey(primaryCheckout, portalKey, baseEnv.WORKSPACE_ROOT)) {
      return undefined
    }

    const scratchLink = path.join(portalDir, SCRATCH_LINK_NAME)
    if (!fs.lstatSync(scratchLink).isSymbolicLink()) {
      return undefined
    }

    const rawScratchTarget = fs.readlinkSync(scratchLink)
    const candidateTarget = path.resolve(portalDir, rawScratchTarget)

    let expectedTarget: string
    if (isStrictlyInside(canonicalRoot, candidateTarget)) {
      expectedTarget = candidateTarget
    } else if (isStrictlyInside(allowedRoot, candidateTarget)) {
      expectedTarget = path.join(canonicalRoot, path.relative(allowedRoot, candidateTarget))
    } else {
      return undefined
    }

    const scratchKey = normalizePosixKey(path.relative(canonicalRoot, expectedTarget))
    if (scratchKey !== portalKey) {
      return undefined
    }

    if (!verifyExistingProvisionedDir(canonicalRoot, expectedTarget)) {
      return undefined
    }

    // Verify via kernel `stat(2)` identity rather than relying on Bun's
    // `realpathSync.native` (which still lexically collapses `..` on Bun 1.3.x).
    const linkStat = fs.statSync(scratchLink)
    const targetStat = fs.statSync(expectedTarget)
    if (!linkStat.isDirectory() || linkStat.dev !== targetStat.dev || linkStat.ino !== targetStat.ino) {
      return undefined
    }

    return expectedTarget
  } catch {
    return undefined
  }
}

function canonicalizePathBestEffort(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  const missingSegments: Array<string> = []
  let current = resolved
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    try {
      const real = fs.realpathSync(current)
      return missingSegments.length === 0 ? real : path.join(real, ...missingSegments.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return resolved
      }
      missingSegments.push(path.basename(current))
      current = parent
    }
  }
  return resolved
}

function isInsideScratchRoot(allowedRoot: string, candidatePath: string): boolean {
  if (isSameOrInside(allowedRoot, candidatePath)) {
    return true
  }
  return isSameOrInside(canonicalizePathBestEffort(allowedRoot), canonicalizePathBestEffort(candidatePath))
}

export function applyProjectPortalTmpdir(
  env: Record<string, string>,
  cwd: string | null | undefined,
  options?: ApplyProjectPortalTmpdirOptions,
): Record<string, string> {
  const platform = options?.platform ?? process.platform
  if (
    platform === "win32" ||
    env.OPENCODE_DISABLE_PORTAL_TMPDIR === "1" ||
    env.T3_DISABLE_PORTAL_TMPDIR === "1"
  ) {
    return env
  }
  if (options?.explicitEnv?.TMPDIR?.trim()) {
    return env
  }

  const hostTmpdir = options?.hostTmpdir ?? process.env.TMPDIR
  const currentTmpdir = env.TMPDIR?.trim()
  const allowedRoot = resolveAllowedScratchRoot(env, hostTmpdir)
  const baseHostTmpdir = resolveBaseHostTmpdir(env, hostTmpdir, allowedRoot)
  if (allowedRoot === undefined || baseHostTmpdir === undefined) {
    return env
  }

  let currentIsPortal = false
  if (currentTmpdir && allowedRoot !== undefined) {
    const resolvedCurrent = path.resolve(currentTmpdir)
    const resolvedHost = hostTmpdir?.trim() ? path.resolve(hostTmpdir.trim()) : undefined
    const isInheritedHostTmpdir =
      resolvedHost !== undefined &&
      (resolvedCurrent === resolvedHost ||
        (baseHostTmpdir !== undefined && resolvedCurrent === baseHostTmpdir))
    const isPortalParentTmpdir =
      path.basename(allowedRoot) === PROJECTS_SEGMENT && resolvedCurrent === path.dirname(allowedRoot)
    currentIsPortal = isInsideScratchRoot(allowedRoot, resolvedCurrent)
    if (!isInheritedHostTmpdir && !isPortalParentTmpdir && !currentIsPortal) {
      return env
    }
  }

  const portalTmpdir = resolveProjectPortalTmpdir(cwd, env, {
    platform,
    hostTmpdir,
  })

  let nextTmpdir: string | undefined = portalTmpdir
  if (nextTmpdir === undefined && currentIsPortal && baseHostTmpdir !== undefined) {
    nextTmpdir = baseHostTmpdir
  }

  if (nextTmpdir === undefined || env.TMPDIR === nextTmpdir) {
    return env
  }

  const previousTmpdir = env.TMPDIR
  return {
    ...env,
    TMPDIR: nextTmpdir,
    ...(previousTmpdir !== undefined && env.TMP === previousTmpdir ? { TMP: nextTmpdir } : {}),
    ...(previousTmpdir !== undefined && env.TEMP === previousTmpdir ? { TEMP: nextTmpdir } : {}),
  }
}
