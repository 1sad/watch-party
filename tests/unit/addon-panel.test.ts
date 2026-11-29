/**
 * Ticket 207: where the panel sits.
 *
 * `extension/src/panel.ts` is the half of the panel that is arithmetic - a
 * remembered place per origin, kept on the screen - so it is the half a test
 * can cover without a browser (D2: tests import `extension/src/*.ts` directly
 * through `node --test`). The panel's own appearance and its keyboard are the
 * live check's, in real Chrome, on `tests/fixtures/probe-keys.html`.
 *
 * The three cases the ticket names are the first three below; the rest are the
 * edges the clamp has to survive - a window smaller than the panel, a record
 * from another origin, and a record that is not a position at all.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  clampPosition,
  DEFAULT_MARGIN,
  defaultPosition,
  drawsPanel,
  ensureHostHome,
  FALLBACK_SIZE,
  hostHomeOf,
  JOIN_FROM_ICON,
  newMessagesSince,
  panelHomeOf,
  parseStoredPosition,
  resolvePosition,
  storageKey,
  storedPosition,
  type HostHome,
} from '../../extension/src/panel.ts'
import { isPanelHomeMessage, panelHomeMessage } from '../../extension/src/bridge.ts'
import { leaveDocument, paintJoined, PANEL_MARKS, Panel } from '../../extension/src/content.ts'

const SIZE = { width: 300, height: 380 }
const VIEWPORT = { width: 1280, height: 800 }

test('a stored position is returned for the same origin', () => {
  const origin = 'https://watch.example'
  const stored = storedPosition(origin, { x: 120, y: 90 })

  assert.deepEqual(resolvePosition(stored, origin, VIEWPORT, SIZE), { x: 120, y: 90 })
})

test('a position off screen is clamped inside the viewport', () => {
  const origin = 'https://watch.example'

  // Right and below the window, as a record from a larger screen would be.
  const far = resolvePosition(storedPosition(origin, { x: 5000, y: 5000 }), origin, VIEWPORT, SIZE)
  assert.deepEqual(far, { x: VIEWPORT.width - SIZE.width, y: VIEWPORT.height - SIZE.height })

  // Above and left of it: a dragged header can go negative for a moment.
  const above = resolvePosition(storedPosition(origin, { x: -400, y: -300 }), origin, VIEWPORT, SIZE)
  assert.deepEqual(above, { x: 0, y: 0 })

  // And the clamp on its own, which is what a drag calls on every move.
  assert.deepEqual(clampPosition({ x: 2000, y: 40 }, VIEWPORT, SIZE), { x: VIEWPORT.width - SIZE.width, y: 40 })
})

test('no stored position gives the default', () => {
  const origin = 'https://watch.example'

  assert.deepEqual(resolvePosition(undefined, origin, VIEWPORT, SIZE), defaultPosition(VIEWPORT, SIZE))
  assert.deepEqual(defaultPosition(VIEWPORT, SIZE), {
    x: VIEWPORT.width - SIZE.width - DEFAULT_MARGIN,
    y: VIEWPORT.height - SIZE.height - DEFAULT_MARGIN,
  })
})

test('the default is bottom-right with a margin, and never negative', () => {
  assert.deepEqual(defaultPosition({ width: 200, height: 150 }, SIZE), { x: 0, y: 0 })
  assert.deepEqual(defaultPosition(VIEWPORT, FALLBACK_SIZE), {
    x: VIEWPORT.width - FALLBACK_SIZE.width - DEFAULT_MARGIN,
    y: VIEWPORT.height - FALLBACK_SIZE.height - DEFAULT_MARGIN,
  })
})

test('a record for another origin is not this origin\'s position', () => {
  const stored = storedPosition('https://other.example', { x: 10, y: 10 })

  assert.equal(parseStoredPosition(stored, 'https://watch.example'), null)
  assert.deepEqual(
    resolvePosition(stored, 'https://watch.example', VIEWPORT, SIZE),
    defaultPosition(VIEWPORT, SIZE),
  )
})

test('a record that is not a position reads as nothing stored', () => {
  const origin = 'https://watch.example'

  for (const stored of [null, 'bottom right', 42, [], { origin, x: 'left', y: 3 }, { origin, x: Number.NaN, y: 0 }]) {
    assert.equal(parseStoredPosition(stored, origin), null, `${JSON.stringify(stored)} must not parse`)
  }
})

test('the stored key is per origin', () => {
  assert.equal(storageKey('https://watch.example'), 'wpPanelPosition:https://watch.example')
  assert.notEqual(storageKey('https://watch.example'), storageKey('https://other.example'))
})

test('the record keeps the origin and rounds the coordinates', () => {
  assert.deepEqual(storedPosition('https://watch.example', { x: 12.4, y: 88.6 }), {
    origin: 'https://watch.example',
    x: 12,
    y: 89,
  })
})

/**
 * T219: `§10.6`'s self-healing item. `ensureHostHome` is the decision **and** the
 * move in one function, so a document element of two calls is enough to show
 * what the interval does: nothing while the host is there, one move when it is
 * not, and one host however many times a page swaps its document element.
 *
 * There is no DOM under `node --test` (D2), so the host is a plain object with
 * the type only - `contains`/`append` here are the same two calls `Element`
 * answers, and `append` moves rather than copies, as the real one does.
 */
const HOST = {} as Node

function stubHome(children: object[] = []): HostHome & { children: Set<object>; appends: number } {
  const home = {
    children: new Set<object>(children),
    appends: 0,
    contains(node: unknown): boolean {
      return home.children.has(node as object)
    },
    append(node: unknown): void {
      home.appends += 1
      home.children.add(node as object)
    },
  }
  return home
}

test('a host the page took away is re-attached: one move, one host', () => {
  const home = stubHome()

  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.appends, 1)
  assert.equal(home.children.size, 1)
  assert.ok(home.children.has(HOST))
})

test('a host that is already attached is left exactly where it is', () => {
  const home = stubHome([HOST])

  assert.equal(ensureHostHome(HOST, home), 'attached')
  assert.equal(home.appends, 0)
  assert.equal(home.children.size, 1)
})

test('a second swap in the same page still leaves exactly one host', () => {
  const home = stubHome([HOST])

  // The first swap: the page empties the document element, host and all.
  home.children.clear()
  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.children.size, 1)

  // The next episode: the same again, and still one panel - `append` moves.
  home.children.clear()
  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.appends, 2)
  assert.equal(home.children.size, 1)
  assert.ok(home.children.has(HOST))
})

/**
 * T224b: the host put inside the fullscreen element stays there.
 *
 * On the owner's site the owning document's fullscreen element is the player's
 * own `MEDIA-CONTAINER`, not `<html>`. `hostHomeOf` is which element the host
 * belongs in, and the 219 repair asks it on every tick - so a document element
 * that was the home a moment ago must not take the host back out of the picture.
 * `overlayParent` has already refused a replaced element before this question is
 * asked, which is the one case the two states below do not cover.
 */
test('the fullscreen element is the home while there is one, documentElement otherwise', () => {
  const documentElement = stubHome()
  const fullscreen = stubHome()

  assert.equal(hostHomeOf(null, documentElement), documentElement)
  assert.equal(hostHomeOf(fullscreen, documentElement), fullscreen)

  // Inside the fullscreen container: the repair finds it attached and moves nothing.
  fullscreen.append(HOST)
  assert.equal(ensureHostHome(HOST, hostHomeOf(fullscreen, documentElement)), 'attached')
  assert.equal(documentElement.appends, 0)

  // The fullscreen element goes: the next tick takes the panel back to the
  // document element, one move, still one host.
  assert.equal(ensureHostHome(HOST, hostHomeOf(null, documentElement)), 'reattached')
  assert.equal(documentElement.appends, 1)
  assert.ok(documentElement.children.has(HOST))
})

/**
 * T223 / ADR-059: one panel, two possible homes.
 *
 * `panelHomeOf` is the background's whole decision - which document draws the
 * panel - and `drawsPanel` is each document's half of it. Together they have to
 * name **exactly one** document at any moment, which is what the last case below
 * checks by asking both documents the same question.
 */
const TOP = 'doc-top'
const FRAME = 'doc-frame'
const FRAME_URL = 'http://localhost:8123/probe.html?player=1'

test('with nothing fullscreen the top document is the home', () => {
  assert.equal(panelHomeOf({ owner: null, frame: null, frameToken: null }), null)
})

test('a document that owns the fullscreen element is the home', () => {
  // The fixture's own case, and a player frame that fullscreens its own document.
  assert.equal(panelHomeOf({ owner: TOP, frame: null, frameToken: null }), TOP)
})

test('the top document naming a frame hands the panel to that frame', () => {
  // Measured 2026-11-28: the frame sees no fullscreen element of its own, so the
  // top document names it by address and the frame's own claim supplies the token.
  const facts = { owner: null, frame: FRAME_URL, frameToken: FRAME }
  assert.equal(panelHomeOf(facts), FRAME)
  // Until that frame has reported, the panel stays where it is (the top document).
  assert.equal(panelHomeOf({ ...facts, frameToken: null }), null)
})

test('exactly one document draws the panel, whatever the home is', () => {
  for (const home of [null, TOP, FRAME]) {
    const byTop = drawsPanel(home, TOP, true)
    const byFrame = drawsPanel(home, FRAME, false)
    assert.equal(byTop !== byFrame, true, `home ${String(home)}: one of the two, not both`)
    assert.equal(byTop, home === null || home === TOP)
  }
  // A different frame than the one named draws nothing.
  assert.equal(drawsPanel(FRAME, 'doc-other', false), false)
})

test('the panel-home message is one shape and a stranger is not it', () => {
  assert.deepEqual(panelHomeMessage(FRAME), { kind: 'wpAddonRoom:panelHome', home: FRAME })
  assert.equal(isPanelHomeMessage(panelHomeMessage(null)), true)
  for (const junk of [null, 'home', 42, {}, { kind: 'wpAddonRoom:panelHome' }, { kind: 'other', home: null }]) {
    assert.equal(isPanelHomeMessage(junk), false, `${JSON.stringify(junk)} must not parse`)
  }
})

/**
 * T223: a message that arrives while another document holds the panel is
 * counted, not lost. The background sends the whole view every time, so the
 * count is the tail after the last message the panel already painted.
 */
const ONE = { who: 'Ada', text: 'one' }
const TWO = { who: 'Bo', text: 'two' }
const THREE = { who: 'Ada', text: 'three' }

test('the first paint is the baseline: a room with a history counts none of it', () => {
  assert.equal(newMessagesSince([], [ONE, TWO]), 0)
})

test('messages after the last one painted are counted, and nothing else is', () => {
  assert.equal(newMessagesSince([ONE], [ONE, TWO]), 1)
  assert.equal(newMessagesSince([ONE], [ONE, TWO, THREE]), 2)
  assert.equal(newMessagesSince([ONE, TWO], [ONE, TWO]), 0)
  // A repaint of the same list is not new news, however often it arrives.
  assert.equal(newMessagesSince([ONE, TWO], [ONE, TWO, TWO]), 1)
})

test('a list that was replaced wholesale counts by how much it grew', () => {
  // The tail is gone (a rollover, or another document's history): growth is the
  // only reading left, and a shorter list is nothing new.
  assert.equal(newMessagesSince([THREE], [ONE, TWO]), 1)
  assert.equal(newMessagesSince([ONE, TWO, THREE], [ONE]), 0)
})

/**
 * T258 / D4: the join box goes, and one short line says where joining is.
 *
 * A content script cannot ask the browser for a site (`chrome.permissions.request`
 * is an extension page's alone), so the panel keeps chat, film and the roster and
 * says in one line that the toolbar card is the door. The words are a value here
 * so the read needs no browser; the box is gone from the class itself - with it
 * went `join()` and `setJoinAddress()`, which existed only for that box.
 */
test('the panel says joining is the toolbar icon, and has no join box left (T258)', () => {
  assert.match(JOIN_FROM_ICON, /toolbar/, 'the line names where joining is')
  assert.match(JOIN_FROM_ICON, /icon/, 'and which thing in the toolbar it is')

  assert.equal('join' in Panel.prototype, false, 'no press in a page can join any more')
  assert.equal('setJoinAddress' in Panel.prototype, false, 'and nothing fills a box that is gone')
})

/**
 * T268: the line is shown in the one state the panel exists in.
 *
 * The case above reads the words; this one reads the paint. T258's `setJoined`
 * hid the hint exactly when the panel was joined, so the only place a person
 * ever saw the panel never told them where Leave lives. `paintJoined` is what
 * `Panel.setJoined` paints its hint and field through, and the two stand-ins
 * carry the one property the real elements answer with - so a unit case can read
 * which of them is on screen without a DOM (D2).
 */
test('a joined panel shows the line naming the toolbar icon (T268)', () => {
  const face = { hint: { hidden: true }, form: { hidden: true } }

  paintJoined(face, true)
  assert.equal(face.hint.hidden, false, 'joined, the panel still says where the toolbar icon is - and Leave with it')
  assert.equal(face.form.hidden, false, 'and the entry field is the room\'s')

  paintJoined(face, false)
  assert.equal(face.hint.hidden, false, 'a panel with no room still says where joining is')
  assert.equal(face.form.hidden, true, 'and the field waits for a room')
})

/**
 * T273: the one line is advice a joined person can follow.
 *
 * T268 put the line on screen in both states, but it said only "Joining is the
 * watch-party icon ..." - advice to join, read in the one state the panel exists
 * in, where the room is already joined and the icon holds **Leave**. T273 makes
 * the sentence true of the icon in both states, still one string rendered once
 * (`content.ts` builds the hint from this value): the joined state, and the
 * reconnect state whose face is `paintJoined(..., false)` (`Panel.setReconnect`
 * sets the same two flags). The words are a value here so the read needs no
 * browser (D2).
 */
test('the panel\'s one line names Leave, in the joined state and in the reconnect state (T273)', () => {
  assert.match(JOIN_FROM_ICON, /leave/i, 'the line names leaving the room, not only joining it')
  assert.match(JOIN_FROM_ICON, /toolbar/, 'and still names where the icon is')
  assert.match(JOIN_FROM_ICON, /icon/, 'and which thing in the toolbar it is')
  assert.doesNotMatch(JOIN_FROM_ICON, /\n/, 'one line, as the panel has room for')

  const face = { hint: { hidden: true }, form: { hidden: true } }
  for (const joined of [true, false]) {
    paintJoined(face, joined)
    assert.equal(face.hint.hidden, false, `${joined ? 'joined' : 'reconnecting'}: the line is on screen`)
  }
})

/**
 * T258 / R62: Leave leaves the tab a plain page.
 *
 * The panel goes, and every attribute the page half wrote with it - the version
 * marker a check reads included - while an attribute that is not the add-on's is
 * left where it is. A one-method stand-in for the panel is enough (D2): the real
 * one is `Panel.destroy`.
 */
test('Leave takes the panel and the add-on\'s attributes away, and nothing else (T258)', () => {
  const dataset: Record<string, string> = {
    wpAddon: '0.8.0',
    wpAddonFilm: 'null',
    wpAddonSent: '0',
    wpAddonRoom: 'ABC234',
    wpAddonPanel: 'top',
    wpAddonFramePanel: '',
    wpAddonFullscreen: 'off',
    someOtherSite: 'kept',
  }
  const root = { documentElement: { dataset } } as unknown as Document
  let destroyed = 0

  leaveDocument({ destroy: (): void => { destroyed += 1 } }, root)

  assert.equal(destroyed, 1, 'the panel removes itself')
  assert.deepEqual(dataset, { someOtherSite: 'kept' }, 'every mark the page half wrote is gone')
  for (const mark of PANEL_MARKS) assert.equal(mark in dataset, false, `${mark} must go too`)
})
