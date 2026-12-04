// The browser half, driven by a fake DOM and a fake harness with counted layout reads, style reads and style writes.
//
// The behaviour tests pin what the bar must keep doing: line up with the composer, follow its height, appear when the
// pairing or the overlay host lands late, and go away with the dock. The cost tests pin what it must stop doing: reading
// layout and the body's computed colour on every animation frame while nothing on the page moves.
import assert from 'node:assert/strict'
import { test } from 'node:test'

const PAIRING = { gateway: 'https://api.freepi.ai', install_id: `fpi_${'a'.repeat(40)}`, version: '0.1.0-beta.3' }

function countingStyle(counts, log) {
  return new Proxy({}, {
    get: (target, key) => target[key],
    set: (target, key, value) => {
      counts.writes++
      log.push(`${String(key)}=${value}`)
      target[key] = value
      return true
    },
  })
}

function element(tag, rect, counts, log) {
  return {
    tagName: tag.toUpperCase(),
    style: countingStyle(counts, log),
    children: [],
    attributes: {},
    isConnected: true,
    parentElement: null,
    rect,
    querySelector: () => null,
    getBoundingClientRect() {
      counts.rect++
      return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }
    },
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = this
        this.children.push(node)
      }
    },
    remove() {
      this.isConnected = false
      const at = this.parentElement?.children.indexOf(this) ?? -1
      if (at >= 0) this.parentElement.children.splice(at, 1)
    },
    setAttribute(name, value) {
      this.attributes[name] = value
    },
  }
}

/** A harness page: body > strip > (dock, composer > text box), the shape the bar measures itself against. */
async function harness({ pairingResolves = true } = {}) {
  const counts = { rect: 0, style: 0, writes: 0 }
  const log = []
  const colors = { body: 'rgb(255, 255, 255)' }
  const body = element('body', { left: 0, top: 0, width: 1280, height: 800 }, counts, log)
  const strip = element('div', { left: 0, top: 400, width: 1280, height: 110 }, counts, log)
  const dock = element('div', { left: 0, top: 400, width: 1280, height: 96 }, counts, log)
  const composer = element('div', { left: 40, top: 400, width: 800, height: 96 }, counts, log)
  strip.parentElement = body
  dock.parentElement = strip
  composer.parentElement = strip
  strip.querySelector = (selector) => (String(selector).includes('textarea') ? composer : null)

  const frames = []
  const intervals = new Map()
  const observers = new Set()
  const effects = []
  const listeners = new Map()
  const sent = []
  const registrations = []
  let observerCallback = null
  let releasePairing = () => undefined
  let exportsOfModule

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useRef: () => ({ current: null }),
    useEffect: (effect) => effects.push(effect),
  }
  globalThis.window = globalThis
  globalThis.__ModuleLoader__ = { load: ({ factory }) => (exportsOfModule = factory(() => React)) }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:9/',
    body,
    visibilityState: 'visible',
    createElement: (tag) => element(tag, { left: 0, top: 0, width: 0, height: 0 }, counts, log),
    addEventListener: (type, handler) => listeners.set(`document:${type}`, handler),
    removeEventListener: (type) => listeners.delete(`document:${type}`),
  }
  globalThis.getComputedStyle = (node) => {
    counts.style++
    return { backgroundColor: node === body ? colors.body : 'rgba(0, 0, 0, 0)', borderTopLeftRadius: node === composer ? '12px' : '0px' }
  }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.addEventListener = (type, handler) => listeners.set(`window:${type}`, handler)
  globalThis.removeEventListener = (type) => listeners.delete(`window:${type}`)
  globalThis.requestAnimationFrame = (callback) => frames.push(callback)
  globalThis.cancelAnimationFrame = (callback) => {
    const at = frames.indexOf(callback)
    if (at >= 0) frames.splice(at, 1)
  }
  globalThis.setInterval = (callback) => {
    intervals.set(callback, callback)
    return callback
  }
  globalThis.clearInterval = (callback) => intervals.delete(callback)
  globalThis.ResizeObserver = class {
    constructor(callback) {
      observerCallback = callback
    }
    observe(node) {
      observers.add(node)
    }
    unobserve(node) {
      observers.delete(node)
    }
  }
  globalThis.fetch = () =>
    new Promise((resolve) => {
      releasePairing = () => resolve({ ok: true, status: 200, json: async () => PAIRING })
      if (pairingResolves) releasePairing()
    })

  await import(`../client.js?case=${Math.random()}`)
  exportsOfModule.apply({ slots: { inject: (_name, factory) => factory(), register: (meta, component) => registrations.push({ meta, component }) } })

  /** One animation frame, then the microtasks the bar's promises created. */
  const frame = async () => {
    const due = frames.splice(0)
    for (const callback of due) callback(0)
    await new Promise((done) => setImmediate(done))
  }
  const runFrames = async (count = 30) => {
    await new Promise((done) => setImmediate(done)) // a promise chain may still have a frame to schedule
    for (let i = 0; i < count && frames.length > 0; i++) await frame()
    await new Promise((done) => setImmediate(done))
  }
  /** What the page does when it cannot tell us anything: nothing. Then the heartbeat, which is the safety net. */
  const wake = async () => {
    for (const callback of intervals.values()) callback()
    await runFrames()
  }
  const resizeNode = async (node) => {
    if (observerCallback === null) return
    observerCallback([{ target: node }], null)
    await runFrames()
  }
  const mountDock = () => {
    const tree = registrations.find((r) => r.meta.id === 'freepi-bar').component()
    tree.props.ref.current = dock
    return effects.shift()()
  }
  const mountOverlay = () => {
    const overlay = element('div', { left: 0, top: 0, width: 0, height: 0 }, counts, log)
    const tree = registrations.find((r) => r.meta.id === 'freepi-bar-frame').component()
    tree.props.ref.current = overlay
    const stop = effects.shift()()
    const frame = overlay.children.find((child) => child.tagName === 'IFRAME')
    if (frame) frame.contentWindow = { postMessage: (message) => sent.push(message) }
    return { overlay, stop }
  }
  const frameOf = (overlay) => {
    const found = overlay.children.find((child) => child.tagName === 'IFRAME')
    if (found === undefined) return undefined
    found.contentWindow ??= { postMessage: (message) => sent.push(message) }
    return found
  }
  const fire = (key, event = {}) => listeners.get(key)?.(event)

  return {
    counts, log, colors, body, strip, dock, composer, registrations,
    frames, intervals, observers, sent, releasePairing: () => releasePairing(),
    runFrames, wake, resizeNode, mountDock, mountOverlay, fire, frameOf,
  }
}

test('the bar lines up with the composer, not the whole strip', async () => {
  const bar = await harness()
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  const frame = bar.frameOf(overlay)
  assert.ok(frame, 'the bar is created')
  assert.equal(frame.style.left, '40px')
  assert.equal(frame.style.width, '800px')
  assert.equal(frame.style.top, '400px')
  assert.equal(frame.style.display, 'block')
})

test('a height message from the page inside the bar resizes the dock and the bar', async () => {
  const bar = await harness()
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  const frame = bar.frameOf(overlay)
  bar.fire('window:message', { source: frame.contentWindow, origin: 'https://api.freepi.ai', data: { type: 'freepi:height', height: 150 } })
  await bar.runFrames()
  assert.equal(bar.dock.style.height, '150px')
  assert.equal(frame.style.height, '150px')
})

test('a pairing that lands after the dock still creates the bar', async () => {
  const bar = await harness({ pairingResolves: false })
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  assert.equal(bar.frameOf(overlay), undefined, 'nothing to show a bar for yet')
  bar.releasePairing()
  await bar.runFrames()
  assert.ok(bar.frameOf(overlay), 'the bar appears once the pairing is known')
})

test('an overlay host that mounts after the dock still creates the bar', async () => {
  const bar = await harness()
  bar.mountDock()
  await bar.runFrames()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  assert.ok(bar.frameOf(overlay), 'the bar appears once its host exists')
})

test('a composer that grows without a page scroll still moves the bar', async () => {
  const bar = await harness()
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  const frame = bar.frameOf(overlay)
  bar.composer.rect = { ...bar.composer.rect, left: 64, width: 900 }
  await bar.resizeNode(bar.composer)
  assert.equal(frame.style.left, '64px', 'the composer resized, so the bar followed')
  assert.equal(frame.style.width, '900px')
})

test('the heartbeat still catches layout no event reports', async () => {
  const bar = await harness()
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  const frame = bar.frameOf(overlay)
  bar.dock.rect = { ...bar.dock.rect, top: 300 } // a harness reflow with no scroll and no resize of the watched nodes
  await bar.wake()
  assert.equal(frame.style.top, '300px')
})

test('unmounting the dock hides the bar and leaves no frame or timer running', async () => {
  const bar = await harness()
  const stopDock = bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  const frame = bar.frameOf(overlay)
  stopDock()
  assert.equal(frame.style.display, 'none', 'the bar goes with the dock')
  assert.equal(bar.frames.length, 0, 'no animation frame is left behind')
  assert.equal(bar.intervals.size, 0, 'no timer is left behind')
})

test('the theme goes to the bar when it changes, and not when it does not', async () => {
  const bar = await harness()
  bar.mountDock()
  const { overlay } = bar.mountOverlay()
  await bar.runFrames()
  bar.frameOf(overlay) // the iframe's window is what a theme is posted to
  assert.deepEqual(bar.sent, [], 'a light bar on a light page says nothing')
  bar.colors.body = 'rgb(0, 0, 0)'
  await bar.wake()
  assert.deepEqual(bar.sent, [{ type: 'freepi:theme', theme: 'dark' }], 'the dark page is told once')
  await bar.wake()
  assert.deepEqual(bar.sent, [{ type: 'freepi:theme', theme: 'dark' }], 'and not again while it stays dark')
})

test('cost: an idle bar with nothing moving does no layout or style reads', async () => {
  const bar = await harness()
  bar.mountDock()
  bar.mountOverlay()
  await bar.runFrames()
  bar.counts.rect = 0
  bar.counts.style = 0
  bar.counts.writes = 0
  bar.log.length = 0
  await bar.runFrames(120) // two seconds of animation frames, if the bar kept asking for them
  assert.equal(bar.counts.rect, 0, 'no layout read while nothing moves')
  assert.equal(bar.counts.style, 0, 'no computed style read while nothing moves')
  assert.deepEqual(bar.log, [], 'no style write while nothing moves')
})

test('cost: a burst of scroll events costs one measurement, and an unchanged bar writes nothing', async () => {
  const bar = await harness()
  bar.mountDock()
  bar.mountOverlay()
  await bar.runFrames()
  bar.counts.rect = 0
  bar.counts.writes = 0
  bar.log.length = 0
  for (let i = 0; i < 5; i++) bar.fire('window:scroll', {})
  assert.equal(bar.frames.length, 1, 'five scrolls in one frame are one measurement')
  await bar.runFrames()
  assert.ok(bar.counts.rect > 0, 'the bar measured once')
  assert.deepEqual(bar.log, [], 'and wrote nothing, since the geometry did not change')
})
