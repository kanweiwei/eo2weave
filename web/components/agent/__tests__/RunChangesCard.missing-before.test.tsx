// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { RunChangesCard } from '../RunChangesCard'

/**
 * Regression: a modify whose before side is `none` used to be rendered as
 * `original: ''`, which Myers diff reports as the WHOLE file being added
 * (`@@ -1,0 +1,N @@`, every line green). That is the "3-line change shown as
 * 430 added lines" bug.
 *
 * `beforeContentKind === 'none'` on a modify/delete means the snapshot could
 * not read the pre-change content — it must surface as a visible notice, never
 * as an empty original. A `create` legitimately has no before side and must
 * keep rendering a normal all-additions diff.
 */

type MetaRecord = {
  path: string
  opType: 'create' | 'modify' | 'delete'
  createdAt: number
  beforeContentKind: 'text' | 'binary' | 'none'
  beforeContentSize: number
  afterContentKind: 'text' | 'binary' | 'none'
  afterContentSize: number
}

type ContentRecord = {
  path: string
  opType: 'create' | 'modify' | 'delete'
  beforeContentKind: 'text' | 'binary' | 'none'
  beforeContentText: string | null
  beforeContentBlob: null
  afterContentKind: 'text' | 'binary' | 'none'
  afterContentText: string | null
  afterContentBlob: null
}

const { listSnapshotFilesMock, getSnapshotFileContentMock } = vi.hoisted(() => ({
  listSnapshotFilesMock: vi.fn<(snapshotId: string) => Promise<unknown[]>>(),
  getSnapshotFileContentMock: vi.fn<(snapshotId: string, path: string) => Promise<unknown>>(),
}))

vi.mock('@/sqlite/repositories/fs-overlay.repository', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    getFSOverlayRepository: () => ({
      listSnapshotFiles: listSnapshotFilesMock,
      getSnapshotFileContent: getSnapshotFileContentMock,
    }),
  }
})

vi.mock('@/i18n', () => ({
  useT: () => (key: string) => key,
  useI18nStore: { getState: () => ({ locale: 'en-US' }) },
}))

/** Records what the card hands to the diff viewer, so we can assert on it. */
const diffViewerProps: Array<{ original: string; modified: string; path: string }> = []
vi.mock('@/components/sync/LazyDiffViewer', () => ({
  default: (props: { original: string; modified: string; path: string }) => {
    diffViewerProps.push(props)
    return <div data-testid="lazy-diff" />
  },
}))

let mockFiles: MetaRecord[] = []
let mockContents: Record<string, ContentRecord> = {}

const meta = (over: Partial<MetaRecord> & { path: string }): MetaRecord => ({
  opType: 'modify',
  createdAt: 1,
  beforeContentKind: 'text',
  beforeContentSize: 100,
  afterContentKind: 'text',
  afterContentSize: 200,
  ...over,
})

const content = (over: Partial<ContentRecord> & { path: string }): ContentRecord => ({
  opType: 'modify',
  beforeContentKind: 'text',
  beforeContentText: 'before\n',
  beforeContentBlob: null,
  afterContentKind: 'text',
  afterContentText: 'after\n',
  afterContentBlob: null,
  ...over,
})

describe('RunChangesCard: missing before content must not render as an empty original', () => {
  beforeEach(() => {
    mockFiles = []
    mockContents = {}
    diffViewerProps.length = 0
    listSnapshotFilesMock.mockImplementation(async () => mockFiles)
    getSnapshotFileContentMock.mockImplementation(async (_snapshotId, path) => mockContents[path] ?? null)
  })
  afterEach(() => cleanup())

  it('modify with beforeContentKind none: shows the notice and renders NO diff', async () => {
    mockFiles = [meta({ path: 'zh-CN/conversation.ts', beforeContentKind: 'none', beforeContentSize: 0 })]
    mockContents = {
      'zh-CN/conversation.ts': content({
        path: 'zh-CN/conversation.ts',
        beforeContentKind: 'none',
        beforeContentText: null,
        afterContentText: 'line1\nline2\nline3\n',
      }),
    }

    render(<RunChangesCard snapshotId="snap-1" defaultExpanded />)
    await vi.waitFor(() => expect(screen.getByTitle('zh-CN/conversation.ts')).toBeTruthy())
    fireEvent.click(screen.getByTitle('zh-CN/conversation.ts'))

    await vi.waitFor(() =>
      expect(screen.getByText('runChanges.beforeContentUnavailable')).toBeTruthy()
    )
    // The critical assertion: no diff viewer, so no `+1,N` all-green panel.
    expect(screen.queryByTestId('lazy-diff')).toBeNull()
    expect(diffViewerProps).toHaveLength(0)
  })

  it('create with beforeContentKind none: still renders a normal all-additions diff', async () => {
    mockFiles = [meta({ path: 'new.ts', opType: 'create', beforeContentKind: 'none', beforeContentSize: 0 })]
    mockContents = {
      'new.ts': content({
        path: 'new.ts',
        opType: 'create',
        beforeContentKind: 'none',
        beforeContentText: null,
        afterContentText: 'export const x = 1\n',
      }),
    }

    render(<RunChangesCard snapshotId="snap-1" defaultExpanded />)
    await vi.waitFor(() => expect(screen.getByTitle('new.ts')).toBeTruthy())
    fireEvent.click(screen.getByTitle('new.ts'))

    await vi.waitFor(() => expect(screen.getByTestId('lazy-diff')).toBeTruthy())
    expect(screen.queryByText('runChanges.beforeContentUnavailable')).toBeNull()
    expect(diffViewerProps[0]).toMatchObject({
      original: '',
      modified: 'export const x = 1\n',
    })
  })

  it('modify with a real before side: renders the diff with the true original', async () => {
    mockFiles = [meta({ path: 'ok.ts' })]
    mockContents = {
      'ok.ts': content({ path: 'ok.ts', beforeContentText: 'a\nb\n', afterContentText: 'a\nB\n' }),
    }

    render(<RunChangesCard snapshotId="snap-1" defaultExpanded />)
    await vi.waitFor(() => expect(screen.getByTitle('ok.ts')).toBeTruthy())
    fireEvent.click(screen.getByTitle('ok.ts'))

    await vi.waitFor(() => expect(screen.getByTestId('lazy-diff')).toBeTruthy())
    expect(screen.queryByText('runChanges.beforeContentUnavailable')).toBeNull()
    expect(diffViewerProps[0]).toMatchObject({ original: 'a\nb\n', modified: 'a\nB\n' })
  })
})
