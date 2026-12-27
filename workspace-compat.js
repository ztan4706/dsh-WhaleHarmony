// Workspace compatibility for DSH rc.4 (v2 workspace records) and 0.4-alpha.1 (v3).
import fs from 'node:fs'
import path from 'node:path'

export function isWorkspaceV3Registry(registry) {
  return Boolean(registry && typeof registry.environments?.mainDirectory === 'function')
}

function dirKey(value) {
  let s = String(value || '')
  if (process.platform === 'win32') return s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return s.replace(/\/+$/, '') || '/'
}

export function canonicalDirectory(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw || !path.isAbsolute(raw)) return null
  try {
    if (!fs.statSync(raw).isDirectory()) return null
    const canonical = fs.realpathSync(raw)
    return { path: canonical, key: dirKey(canonical) }
  } catch {
    return null
  }
}

function keyInside(rootKey, targetKey) {
  if (!rootKey || !targetKey) return false
  if (rootKey === targetKey) return true
  return rootKey === '/' ? targetKey.startsWith('/') : targetKey.startsWith(rootKey + path.sep)
}

/** Main directory of a Workspace record: rc.4 `path`, or v3 default environment. */
export function workspaceDirectory(registry, workspace) {
  if (!workspace) return ''
  if (typeof workspace.path === 'string' && workspace.path.trim()) return workspace.path.trim()
  if (!isWorkspaceV3Registry(registry) || workspace.defaultEnvironmentId === undefined) return ''
  try {
    const dir = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof dir === 'string' ? dir.trim() : ''
  } catch {
    return ''
  }
}

function listedWorkspaces(registry) {
  try {
    const rows = registry?.list?.()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

/** Every workspace whose default environment main directory canonicalizes to rawDir. */
export function workspacesMatchingDirectory(registry, rawDir) {
  if (!registry) return []
  const target = canonicalDirectory(rawDir)
  if (!target) return []
  return listedWorkspaces(registry).filter((workspace) => {
    const dir = canonicalDirectory(workspaceDirectory(registry, workspace))
    return Boolean(dir && dir.key === target.key)
  })
}

function ambiguousError(rawDir, matches) {
  const ids = matches.map((workspace) => String(workspace.id || '')).filter(Boolean).join(', ')
  const err = new Error(`Ambiguous workspace for directory ${rawDir}; candidates: ${ids || '(unknown ids)'}`)
  err.code = 'E_WORKSPACE_AMBIGUOUS'
  return err
}

/**
 * Build the schedule.create `new_once.create` location fields.
 * Legacy rc.4 always gets cwd. v3 gets workspaceId when a registered workspace is identified.
 * With allowAncestor, a configured subdirectory maps to the deepest containing workspace main dir.
 */
export function createSpecForDirectory(registry, rawDir, {
  allowAncestor = false,
  fallbackFirst = false,
  requireRegistered = false,
} = {}) {
  const raw = typeof rawDir === 'string' ? rawDir.trim() : ''
  if (!isWorkspaceV3Registry(registry)) return raw ? { cwd: raw } : {}

  const matches = workspacesMatchingDirectory(registry, raw)
  if (matches.length > 1) throw ambiguousError(raw, matches)
  if (matches.length === 1 && matches[0].id !== undefined && matches[0].id !== null) {
    return { workspaceId: String(matches[0].id) }
  }

  if (allowAncestor && raw) {
    const target = canonicalDirectory(raw)
    if (target) {
      const ancestors = listedWorkspaces(registry).map((workspace) => {
        const dir = canonicalDirectory(workspaceDirectory(registry, workspace))
        return dir && keyInside(dir.key, target.key) ? { workspace, key: dir.key } : null
      }).filter(Boolean)
      if (ancestors.length) {
        const maxLen = Math.max(...ancestors.map((entry) => entry.key.length))
        const deepest = ancestors.filter((entry) => entry.key.length === maxLen).map((entry) => entry.workspace)
        if (deepest.length > 1) throw ambiguousError(raw, deepest)
        if (deepest[0].id !== undefined && deepest[0].id !== null) {
          return { workspaceId: String(deepest[0].id) }
        }
      }
    }
  }

  if (requireRegistered) {
    const err = new Error(`No registered workspace owns directory ${raw || '(empty)'}`)
    err.code = 'E_WORKSPACE_NOT_REGISTERED'
    throw err
  }
  if (!raw && fallbackFirst) {
    for (const workspace of listedWorkspaces(registry)) {
      if (workspace?.id !== undefined && workspace?.id !== null && workspaceDirectory(registry, workspace)) {
        return { workspaceId: String(workspace.id) }
      }
    }
  }
  return raw ? { cwd: raw } : {}
}

/** Prefer session membership on v3; fall back to directory matching when membership is unavailable. */
export function createSpecForSession(registry, sessionId, rawDir, options = {}) {
  if (!isWorkspaceV3Registry(registry)) return rawDir ? { cwd: rawDir } : {}
  if (typeof registry.resolveBySession === 'function' && sessionId) {
    try {
      const workspace = registry.resolveBySession(sessionId)
      if (workspace?.id !== undefined && workspace?.id !== null) return { workspaceId: String(workspace.id) }
    } catch {
      // Fall through to the directory lookup.
    }
  }
  return createSpecForDirectory(registry, rawDir, options)
}

/** Convert a persisted legacy target ({create:{cwd}}) to the v3 workspaceId form when unambiguous. */
export function normalizeTargetForV3(registry, target) {
  if (!target || typeof target !== 'object' || !isWorkspaceV3Registry(registry)) return target
  if (target.kind !== 'new_once' && target.kind !== 'new') return target
  const create = target.create && typeof target.create === 'object' ? { ...target.create } : {}
  if (create.workspaceId !== undefined && create.workspaceId !== null && String(create.workspaceId).trim()) {
    if (Object.hasOwn(create, 'cwd')) delete create.cwd
    return { ...target, create: { ...create, workspaceId: String(create.workspaceId) } }
  }
  if (typeof create.cwd !== 'string' || !create.cwd.trim()) return target
  const matches = workspacesMatchingDirectory(registry, create.cwd)
  if (matches.length > 1) throw ambiguousError(create.cwd, matches)
  if (matches.length !== 1 || matches[0].id === undefined || matches[0].id === null) return target
  delete create.cwd
  return { ...target, create: { workspaceId: String(matches[0].id), ...create } }
}

export function workspaceDirectoryById(registry, workspaceId) {
  if (!registry || workspaceId === undefined || workspaceId === null) return ''
  const id = String(workspaceId)
  let workspace
  try {
    workspace = typeof registry.get === 'function' ? registry.get(id) : undefined
  } catch {
    workspace = undefined
  }
  if (!workspace) workspace = listedWorkspaces(registry).find((row) => String(row?.id) === id)
  return workspaceDirectory(registry, workspace)
}
