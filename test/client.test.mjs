// The browser half, driven by a fake DOM and a fake harness. What it checks is the one thing that matters to the ad:
// whether the bar stays on screen while the harness rebuilds the composer, and whether it comes back as a fresh frame
// after a real absence. A frame that is blinked out tells the server it is hidden, and a hidden bar is what starts the
// refusal this plugin cannot talk its way out of.
import assert from 'node:assert/strict'
import { test } from 'node:test'

const PAIRING = { gateway: 'https://api.freepi.ai', install_id: `fpi_${'a'.repeat(40)}`, version: '0.1.0-beta.3' }

function element(tag, rect = { left: 0, top: 0, width: 0, height: 0 }) {
  return {
    tagName: tag.toUpperCase(),
    style: {},
    children: [],
    attributes: {},
    isConnected: true,
    parentElement: null,
    rect,
    querySelector: () => null,
    getBoundingClientRect() {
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

/** A harness page with a composer strip, a dock inside it, and a text box to line the bar up with. */
function page() {
  const body = element('body', { left: 0, top: 0, width: 1280, height: 800 })
  const strip = element('div', { left: 0, top: 400, width: 1280, height: 110 })
  const dock = element('div', { left: 0, top: 400, width: 1280, height: 96 })
  const composer = element('div', { left: 40, top: 400, width: 800, height: 96 })
  strip.parentElement = body
  dock.parentElement = strip
  composer.parentElement = strip
  strip.querySelector = (selector) => (String(selector).includes('textarea') ? composer : null)
  return { body, strip, dock, composer }
}

/**
 * Loads client.js as the harness would: globals first, then the module, then its factory, then its slots. Every call is a
 * fresh module instance, since the bar keeps its state in module scope.
 */
async function load(dom) {
  const frames = []
  const effects = []
  const listeners = new Map()
  const registrations = []
  let exportsOfModule
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useRef: () => ({ current: null }),
    useEffect: (effect) => effects.push(effect),
  }
  const style = (node) => ({
    backgroundColor: node === dom.body ? 'rgb(255, 255, 255)' : 'rgba(0, 0, 0, 0)',
    borderTopLeftRadius: node === dom.composer ? '12px' : '0px',
  })
  globalThis.window = globalThis
  globalThis.__ModuleLoader__ = { load: ({ factory }) => (exportsOfModule = factory(() => React)) }
  globalThis.document = { baseURI: 'http://127.0.0.1:9/', body: dom.body, visibilityState: 'visible', createElement: (tag) => element(tag) }
  globalThis.getComputedStyle = style
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.addEventListener = (type, handler) => listeners.set(type, handler)
  globalThis.removeEventListener = (type) => listeners.delete(type)
  globalThis.requestAnimationFrame = (callback) => frames.push(callback)
  globalThis.cancelAnimationFrame = () => undefined
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => PAIRING })

  await import(`../client.js?case=${Math.random()}`)
  exportsOfModule.apply({ slots: { inject: (_name, factory) => factory(), register: (meta, component) => registrations.push({ meta, component }) } })

  const about = (id) => registrations.find((r) => r.meta.id === id).component

  /** One animation frame, with the microtasks the bar's fetch promises need. */
  const frame = async () => {
    const due = frames.splice(0)
    for (const callback of due) callback(0)
    await new Promise((done) => setImmediate(done))
  }
  const drawFrames = async (count = 1) => {
    for (let i = 0; i < count; i++) await frame()
  }
  /** Mounts the overlay (the iframe's home) and the dock (the reserved strip), as two slot renders would. */
  const mount = () => {
    const overlay = element('div')
    const tree = about('freepi-bar-frame')()
    tree.props.ref.current = overlay
    const stopOverlay = effects.shift()()
    const dockTree = about('freepi-bar')()
    dockTree.props.ref.current = dom.dock
    const stopDock = effects.shift()()
    return { overlay, stopOverlay, stopDock }
  }

  return { registrations, mount, drawFrames, overlay: () => dom.body, listeners }
}

test('the bar stays put while the composer rebuilds, and only a real absence hides it', async () => {
  const dom = page()
  const bar = await load(dom)
  const mounted = bar.mount()
  await bar.drawFrames(3)

  const frame = mounted.overlay.children[0]
  assert.ok(frame, 'the frame is created inside the overlay host')
  assert.equal(frame.style.display, 'block')
  assert.equal(frame.style.left, '40px', 'lined up with the composer, not the whole strip')
  assert.equal(frame.style.width, '800px')
  assert.match(frame.src, /^https:\/\/api\.freepi\.ai\/dsh\/frame\?install_id=fpi_a+/)

  // The harness rebuilds the composer on send; for a frame or two the dock measures nothing. Blinking the bar out here
  // is what tells the server the bar was hidden.
  const was = { ...dom.dock.rect }
  dom.dock.rect = { left: 0, top: 0, width: 0, height: 0 }
  await bar.drawFrames(2)
  assert.equal(frame.style.display, 'block', 'a transient geometry gap does not hide the bar')
  assert.equal(frame.style.left, '40px', 'it holds the place it had')

  dom.dock.rect = was
  await bar.drawFrames(2)
  assert.equal(mounted.overlay.children[0], frame, 'a gap does not reload the frame either')
  assert.equal(frame.style.display, 'block')

  // A real absence: the dock is gone for longer than the gap. Now the bar goes away.
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    dom.dock.rect = { left: 0, top: 0, width: 0, height: 0 }
    await bar.drawFrames(2)
    assert.equal(frame.style.display, 'block', 'the gap itself is still held')
    now += 1300
    await bar.drawFrames(2)
    assert.equal(frame.style.display, 'none', 'after the gap the bar is hidden')

    // Back again: a bar that saw itself hidden can be stuck in the ad loop, so it comes back as a fresh frame.
    dom.dock.rect = was
    await bar.drawFrames(3)
    const reloaded = mounted.overlay.children[0]
    assert.ok(reloaded, 'a frame is there again')
    assert.notEqual(reloaded, frame, 'the returning bar is a new frame, not the stuck one')
    assert.equal(reloaded.style.display, 'block')
    assert.match(reloaded.src, /^https:\/\/api\.freepi\.ai\/dsh\/frame\?install_id=fpi_a+/)
    assert.equal(mounted.overlay.children.length, 1, 'the old frame is gone, not stacked under the new one')
  } finally {
    Date.now = realNow
  }
})

test('the overlay slot is ordered under the harness own overlays', async () => {
  const dom = page()
  const bar = await load(dom)
  const overlay = bar.registrations.find((r) => r.meta.id === 'freepi-bar-frame')
  assert.equal(typeof overlay.meta.order, 'number', 'an explicit order, not the default tie with every harness overlay')
  assert.ok(overlay.meta.order < 0, 'below the default 0 rows: menus and dialogs must stay on top of the bar')
  const dock = bar.registrations.find((r) => r.meta.id === 'freepi-bar')
  assert.equal(dock.meta.order, 100)
})
