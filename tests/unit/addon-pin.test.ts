/**
 * Ticket 224c: one pin value crosses into whichever document draws the panel.
 *
 * Fault (the phase review, 2026-11-28): `showFramePanel` built a fresh
 * `Panel({ store: null })` whose `pinned` was `false`, so a pin pressed in the
 * top document never reached the fullscreen frame - the frame's panel stepped
 * back over the film while the top document said "Pinned". ADR-059 says the
 * toggle chooses for **the session**, not for one document.
 *
 * The value lives where the panel's home already lives - the background worker
 * (D3: the top document and a cross-origin frame cannot talk to each other) -
 * and every document obeys it. This file covers the two halves that can be
 * asked without a browser: the worker holds one value (not one per document),
 * and the message that carries it is checked like the panel-home message.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { handleRequest, panelPin } from '../../extension/src/background.ts'
import { isPinMessage, PIN_KIND, pinMessage } from '../../extension/src/bridge.ts'

test('the background holds one pin, whichever document pressed it (T224c)', () => {
  assert.equal(panelPin(), false)
  // The top document pins: every document from here on obeys it.
  handleRequest({ type: 'pin', pinned: true })
  assert.equal(panelPin(), true)
  // A press in the frame unpins for the top document too - one value, not one each.
  handleRequest({ type: 'pin', pinned: false })
  assert.equal(panelPin(), false)
})

test('a pin request without a boolean changes nothing (T224c)', () => {
  handleRequest({ type: 'pin', pinned: true })
  for (const wrong of [{ type: 'pin', pinned: 'yes' }, { type: 'pin' }, { type: 'pin', pinned: 1 }, null, 'pin', {}]) {
    handleRequest(wrong)
    assert.equal(panelPin(), true)
  }
})

test('the pin travels in its own checked message, like the panel home (T224c)', () => {
  const message = pinMessage(true)
  assert.equal(message.kind, PIN_KIND)
  assert.equal(isPinMessage(message), true)
  assert.equal(isPinMessage(pinMessage(false)), true)
  // A stranger's message is not a pin, and neither is a pin-shaped one with the
  // wrong answer: the frame applies what it is told, so it checks what it hears.
  assert.equal(isPinMessage({ kind: PIN_KIND, pinned: 'yes' }), false)
  assert.equal(isPinMessage({ kind: PIN_KIND }), false)
  assert.equal(isPinMessage({ kind: 'wpAddonRoom:other', pinned: true }), false)
  assert.equal(isPinMessage(null), false)
  assert.equal(isPinMessage(undefined), false)
})
