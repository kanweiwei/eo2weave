import { describe, expect, it, vi } from 'vitest'
import { WorkspaceRuntime } from '../workspace-runtime'

/**
 * Regression for the "3-line change rendered as the whole file added" bug.
 *
 * Root cause: `createApprovedSnapshotForPaths` / `createDraftSnapshot` read the
 * before side with `readNativeFileContentForPath`, which only understands
 * FS Access roots — it resolves through the in-memory FileSystemDirectoryHandle
 * map, which native-host roots never populate, and returns `null` instead of
 * throwing. On a native-host root every modify/delete therefore persisted
 * `before_content_kind = 'none'`, which:
 *   - made the diff panel render `original: ''` → `@@ -1,0 +1,N @@` all green;
 *   - left delete snapshots unrollbackable (restoreFromSnapshotContent returns
 *     false for 'none').
 *
 * These tests pin the resolution chain of `readBeforeContentForSnapshot`:
 * .baseline/ → caller handle → disk (both backends) → snapshot history.
 */

type OpType = 'create' | 'modify' | 'delete'

interface RuntimeStubs {
  baseline?: string | ArrayBuffer | Blob | null
  baselineThrows?: Error
  disk?: string | ArrayBuffer | Blob | null
  diskThrows?: Error
  handle?: string | ArrayBuffer | Blob | null
  handleThrows?: Error
  history?: string | ArrayBuffer | Blob | null
  historyThrows?: Error
}

/**
 * Build a runtime whose only real behaviour is the before-content chain.
 * `readNativeFileContentForPath` (the old code path) is stubbed to return null
 * so a regression back to it fails loudly instead of silently passing.
 */
function makeRuntime(stubs: RuntimeStubs) {
  const runtime = new WorkspaceRuntime('w1', {} as FileSystemDirectoryHandle, '/tmp') as any
  runtime.initialized = true

  runtime.readBaselineFile = vi.fn(async () => {
    if (stubs.baselineThrows) throw stubs.baselineThrows
    return stubs.baseline ?? null
  })
  runtime.readDiskFile = vi.fn(async () => {
    if (stubs.diskThrows) throw stubs.diskThrows
    return stubs.disk ?? null
  })
  runtime.tryLoadFromSnapshotHistory = vi.fn(async () => {
    if (stubs.historyThrows) throw stubs.historyThrows
    return stubs.history ?? null
  })
  // The legacy single-backend helper: must never be the source of truth.
  runtime.readNativeFileContentForPath = vi.fn(async () => {
    if (stubs.handleThrows) throw stubs.handleThrows
    return stubs.handle ?? null
  })

  return runtime
}

const call = (runtime: any, path: string, opType: OpType, handle?: unknown) =>
  runtime.readBeforeContentForSnapshot(path, opType, handle ?? null) as Promise<
    string | ArrayBuffer | null
  >

describe('WorkspaceRuntime.readBeforeContentForSnapshot', () => {
  it('create has no before side and reads nothing', async () => {
    const runtime = makeRuntime({ baseline: 'should-not-be-used' })
    expect(await call(runtime, 'new.ts', 'create')).toBeNull()
    expect(runtime.readBaselineFile).not.toHaveBeenCalled()
    expect(runtime.readDiskFile).not.toHaveBeenCalled()
  })

  it('prefers .baseline/ (the true pre-change content)', async () => {
    const runtime = makeRuntime({ baseline: 'original\n', disk: 'disk-version\n', history: 'hist\n' })
    expect(await call(runtime, 'src/a.ts', 'modify')).toBe('original\n')
    expect(runtime.readBaselineFile).toHaveBeenCalledWith('src/a.ts')
    expect(runtime.readDiskFile).not.toHaveBeenCalled()
  })

  it('falls back to disk when .baseline/ is missing — this is the native-host path', async () => {
    // No baseline, no caller handle (sync-to-disk passes null): only the
    // backend-agnostic disk read can save us. readDiskFile routes through
    // resolvePath().rootId -> diskExec -> NativeHostExecutor for scope_ roots.
    const runtime = makeRuntime({ baseline: null, disk: 'disk-content\n' })
    expect(await call(runtime, 'zh-CN/conversation.ts', 'modify')).toBe('disk-content\n')
    expect(runtime.readDiskFile).toHaveBeenCalledWith('zh-CN/conversation.ts')
    // The legacy helper would have returned null here — it must not be used
    // as the source of truth when no explicit handle was passed.
    expect(runtime.readNativeFileContentForPath).not.toHaveBeenCalled()
  })

  it('resolves delete before-content from disk (keeps the snapshot rollbackable)', async () => {
    const runtime = makeRuntime({ baseline: null, disk: 'doomed-content\n' })
    expect(await call(runtime, 'gone.ts', 'delete')).toBe('doomed-content\n')
  })

  it('uses an explicitly passed caller handle before the generic disk read', async () => {
    const runtime = makeRuntime({ baseline: null, handle: 'handle-content\n', disk: 'disk\n' })
    const handle = {} as FileSystemDirectoryHandle
    expect(await call(runtime, 'src/a.ts', 'modify', handle)).toBe('handle-content\n')
    expect(runtime.readNativeFileContentForPath).toHaveBeenCalledWith('src/a.ts', handle)
    expect(runtime.readDiskFile).not.toHaveBeenCalled()
  })

  it('falls back to snapshot history when baseline, handle and disk are all empty', async () => {
    const runtime = makeRuntime({ baseline: null, disk: null, history: 'last-committed\n' })
    expect(await call(runtime, 'src/a.ts', 'modify')).toBe('last-committed\n')
  })

  it('keeps trying after a source throws instead of giving up', async () => {
    const runtime = makeRuntime({
      baselineThrows: new Error('baseline dir unreadable'),
      disk: 'disk-content\n',
    })
    expect(await call(runtime, 'src/a.ts', 'modify')).toBe('disk-content\n')
  })

  it('returns null (and warns) only when every source is empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const runtime = makeRuntime({ baseline: null, disk: null, history: null })
    expect(await call(runtime, 'src/a.ts', 'modify')).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    // The warning must name the path and every attempted source, so the next
    // occurrence is diagnosable without re-deriving the code path.
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('src/a.ts')
    expect(message).toContain('.baseline')
    expect(message).toContain('disk')
    expect(message).toContain('history')
    warn.mockRestore()
  })

  it('normalizes a Blob before side to an ArrayBuffer', async () => {
    const runtime = makeRuntime({ baseline: new Blob(['blob-content']) })
    const result = await call(runtime, 'src/a.ts', 'modify')
    expect(result).toBeInstanceOf(ArrayBuffer)
    expect(new TextDecoder().decode(result as ArrayBuffer)).toBe('blob-content')
  })
})
