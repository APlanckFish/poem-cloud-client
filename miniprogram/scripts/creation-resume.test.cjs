const assert = require('node:assert/strict')
const { test } = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { STORAGE_KEYS } = require('../miniprogram/config/api')
let definition
global.Page = (page) => {
  definition = page
}
require('../miniprogram/pages/creating/index')

function setup(t) {
  const active = {
    runId: 'run',
    eventsUrl: '/creation-runs/run/events',
    snapshotUrl: '/creation-runs/run',
    prompt: '春雨',
    assetIds: [],
    preferences: { category: 'CLASSICAL' },
    lastEventId: '1-0',
  }
  const storage = new Map([[STORAGE_KEYS.activeCreationRun, active]])
  const streams = []
  const fixture = {
    snapshot: {
      ...active,
      generationId: 'run',
      coreStatus: 'GENERATING',
      result: null,
      input: { instruction: '' },
      queue: null,
    },
    events: [],
    timelines: [],
  }
  global.wx = {
    hideShareMenu() {},
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    request(options) {
      assert.equal(options.method, 'GET', 'reconnecting must never submit a new generation')
      const url = new URL(options.url)
      if (options.enableChunked) {
        const stream = {
          onHeadersReceived() {},
          onChunkReceived(fn) {
            this.deliver = fn
          },
          abort() {},
          send(event, seq, data, id = seq + '-0') {
            const frame = new TextEncoder().encode(
              'id: ' +
                id +
                '\r\nevent: ' +
                event +
                '\r\ndata: ' +
                JSON.stringify({ ...data, seq }) +
                '\r\n\r\n',
            )
            // Split both CRLF and a multi-byte content character across transport chunks.
            for (const byte of frame) this.deliver({ data: Uint8Array.of(byte).buffer })
          },
        }
        streams.push(stream)
        return stream
      }
      const after = Number(url.searchParams.get('afterSeq'))
      const timeline = url.pathname.endsWith('/timeline')
      if (timeline) fixture.timelines.push(after)
      if (timeline && fixture.timelineFailed) {
        queueMicrotask(() => options.fail({ errMsg: 'simulated timeline outage' }))
        return
      }
      const data = timeline
        ? {
            items: fixture.events.filter((event) => event.seq > after),
            lastSeq: fixture.events.at(-1)?.seq ?? after,
            hasMore: false,
          }
        : (fixture.nextSnapshots?.shift() ?? fixture.snapshot)
      queueMicrotask(() => options.success({ statusCode: 200, data: { data } }))
    },
  }
  const page = Object.fromEntries(
    Object.entries(definition).map(([key, value]) => [
      key,
      typeof value === 'function' ? value : structuredClone(value),
    ]),
  )
  page.setData = function (patch, done) {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.')
      let target = this.data
      for (const part of parts.slice(0, -1)) target = target[part]
      target[parts.at(-1)] = value
    }
    done?.()
  }
  t.after(() => page.onUnload())
  return { page, storage, streams, fixture }
}

const preview = { title: '春', content: '小桥春水。', attempt: 1 }
const poem = { title: '晚晴', content: '桥外雨初晴。', category: 'CLASSICAL' }

test('re-entry restores preview once and catches a Redis gap from the durable timeline', async (t) => {
  const { page, streams, fixture } = setup(t)
  fixture.events = [{ seq: 1, event: 'poem.preview', data: preview }]
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  assert.equal(page.data.poemContent, preview.content)
  streams[0].send('poem.preview', 1, preview)
  assert.equal(page.isPresentingPoemEvent, false)
  fixture.events.push(
    { seq: 2, event: 'poem.reset', data: { attempt: 2, reason: 'UPSTREAM_TIMEOUT' } },
    { seq: 3, event: 'poem.progress', data: { text: '继续审校' } },
  )
  fixture.snapshot.lastEventId = '3-0'
  streams[0].send('poem.progress', 3, fixture.events[2].data)
  await tick()
  assert.deepEqual(fixture.timelines, [0, 1])
  assert.equal(streams.length, 2)
  assert.equal(page.lastPublicSeq, 3)
  assert.equal(page.data.poemContent, preview.content)
  assert.equal(page.data.activeRun.lastEventId, '3-0')
})

test('terminal snapshot replaces an in-flight rewrite and its pending animations', async (t) => {
  const { page, streams, fixture, storage } = setup(t)
  fixture.events = [{ seq: 1, event: 'poem.preview', data: preview }]
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  streams[0].send('poem.reset', 2, { attempt: 2, reason: 'VALIDATION_REWRITE' })
  streams[0].send('poem.preview', 3, { title: '旧', content: '过期预览', attempt: 2 })
  fixture.snapshot.coreStatus = 'SUCCEEDED'
  fixture.snapshot.result = poem
  await page.recoverFromSnapshot()
  assert.equal(page.data.poemContent, poem.content)
  assert.equal(page.poemEraseTimer, null)
  assert.equal(page.poemPresentationQueue.length, 0)
  assert.equal(page.data.coreReady, true)
  assert.equal(storage.get(STORAGE_KEYS.pendingCreation).result.title, poem.title)
  assert.equal(storage.has(STORAGE_KEYS.activeCreationRun), false)
})

test('late requests and reconnect timers cannot update another run after unload', async (t) => {
  const { page, fixture, storage, streams } = setup(t)
  fixture.snapshot.coreStatus = 'SUCCEEDED'
  fixture.snapshot.result = poem
  page.onLoad({ runId: 'run' })
  page.onUnload()
  storage.set(STORAGE_KEYS.activeCreationRun, { runId: 'another', lastEventId: '0-0' })
  await tick()
  assert.deepEqual(storage.get(STORAGE_KEYS.activeCreationRun), {
    runId: 'another',
    lastEventId: '0-0',
  })
  assert.equal(streams.length, 0)
  assert.equal(storage.has(STORAGE_KEYS.pendingCreation), false)
})

test('rejected creation is terminal on re-entry', async (t) => {
  const { page, streams, fixture } = setup(t)
  fixture.snapshot.coreStatus = 'REJECTED'
  fixture.snapshot.error = { message: '审核未通过' }
  page.onLoad({ runId: 'run' })
  await tick()
  assert.equal(page.data.failureAction, 'RECREATE')
  assert.equal(page.data.streamMessage, '审核未通过')
  assert.equal(streams.length, 0)
})

test('background and foreground resume the same run through its terminal snapshot', async (t) => {
  const { page, streams, fixture } = setup(t)
  page.onLoad({ runId: 'run' })
  await tick()
  page.onHide()
  fixture.snapshot = { ...fixture.snapshot, coreStatus: 'SUCCEEDED', result: poem }
  streams[0].send('poem.preview', 1, preview)
  assert.equal(page.data.poemContent, '')
  page.onShow()
  await tick()
  assert.equal(page.data.coreReady, true)
  assert.equal(page.data.poemContent, poem.content)
  assert.equal(streams.length, 1)
})

test('run.done cannot discard the resume pointer before the completed poem is saved', async (t) => {
  const { page, streams, storage } = setup(t)
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  const stream = streams[0]
  stream.send('poem.preview', 1, preview)
  stream.send('poem.completed', 2, poem)
  stream.send('core.done', 3, { status: 'SUCCEEDED' })
  stream.send('run.done', 4, { coreStatus: 'SUCCEEDED' })
  assert.equal(storage.get(STORAGE_KEYS.activeCreationRun).runId, 'run')
  assert.equal(storage.has(STORAGE_KEYS.pendingCreation), false)
  // Finish the already queued presentation, just as its typing timers would.
  for (let i = 0; i < 4 && !page.data.finished; i++) {
    page.clearTypingTimer()
    page.finishTyping()
  }
  assert.equal(storage.get(STORAGE_KEYS.pendingCreation).result.content, poem.content)
  assert.equal(storage.has(STORAGE_KEYS.activeCreationRun), false)
})

test('a successful run.done without a poem.completed event recovers the committed result', async (t) => {
  const { page, streams, fixture, storage } = setup(t)
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  fixture.snapshot.coreStatus = 'SUCCEEDED'
  fixture.snapshot.result = poem
  streams[0].send('run.done', 1, {
    coreStatus: 'SUCCEEDED',
    recoveredAfterWorkerInterruption: true,
  })
  await tick()
  assert.equal(page.data.coreReady, true)
  assert.equal(storage.get(STORAGE_KEYS.pendingCreation).result.content, poem.content)
})

test('queue heartbeat keeps the position when no creation progress has arrived', async (t) => {
  const { page, streams, fixture } = setup(t)
  fixture.snapshot.queue = { state: 'QUEUED', ahead: 2, position: 3 }
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  streams[0].send('heartbeat', undefined, {})
  assert.equal(page.data.isQueued, true)
  assert.equal(page.data.queueAhead, 2)
})

test('foregrounding while the poster is pending preserves the edited title and receives run.done', async (t) => {
  const { page, streams, fixture, storage } = setup(t)
  fixture.snapshot = {
    ...fixture.snapshot,
    coreStatus: 'SUCCEEDED',
    result: poem,
    posterStatus: 'GENERATING',
  }
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  assert.equal(page.data.coreReady, true)
  assert.equal(page.data.finished, false)
  page.handleTitleInput({ detail: { value: '我改的题目' } })
  page.onHide()
  page.onShow()
  await tick()
  assert.equal(streams.length, 2)
  assert.equal(page.data.title, '我改的题目')
  streams[1].send('run.done', 1, { coreStatus: 'SUCCEEDED', posterStatus: 'READY' })
  assert.equal(page.data.finished, true)
  assert.equal(page.data.title, '我改的题目')
  assert.equal(storage.has(STORAGE_KEYS.activeCreationRun), false)
})

test('cold re-entry reads the committed result even when the timeline is unavailable', async (t) => {
  const { page, fixture, streams } = setup(t)
  fixture.snapshot = { ...fixture.snapshot, coreStatus: 'SUCCEEDED', result: poem }
  fixture.timelineFailed = true
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  assert.equal(page.data.poemContent, poem.content)
  assert.equal(page.data.finished, true)
  assert.equal(streams.length, 0)
})

test('completion between the snapshot and timeline reads triggers a fresh result read', async (t) => {
  const { page, fixture } = setup(t)
  fixture.nextSnapshots = [fixture.snapshot]
  fixture.snapshot = { ...fixture.snapshot, coreStatus: 'SUCCEEDED', result: poem }
  fixture.events = [{ seq: 1, event: 'run.done', data: { coreStatus: 'SUCCEEDED' } }]
  page.onLoad({ runId: 'run', fromDraft: '1' })
  await tick()
  assert.equal(page.data.coreReady, true)
  assert.equal(page.data.poemContent, poem.content)
})
