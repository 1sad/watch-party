import test from 'node:test'
import assert from 'node:assert/strict'

import { ERROR_SENTENCES } from '../../src/shared/protocol.ts'
import {
  REFUSAL_NOTICE_MS,
  REFUSAL_REPEAT_MS,
  raiseNotice,
  refusalNotice,
  refusalSentence,
} from '../../src/ui/notices.ts'
import {
  ADDRESS_BLOCK_MS,
  ADDRESS_REFUSAL_LIMIT,
  ADDRESS_REFUSAL_WINDOW_MS,
  SOCKET_REFUSAL_LIMIT,
  createRefusalBook,
} from '../../src/server/socket.ts'

/** A clock the test moves by hand, so "a minute" is instant. */
function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let at = start
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms
    },
  }
}

test('the limits are T68 item 2: five on a socket, twenty a minute for an address', () => {
  assert.equal(SOCKET_REFUSAL_LIMIT, 5)
  assert.equal(ADDRESS_REFUSAL_LIMIT, 20)
  assert.equal(ADDRESS_REFUSAL_WINDOW_MS, 60_000)
  assert.equal(ADDRESS_BLOCK_MS, 60_000)
})

test('one socket is closed on its fifth refused join, and not before', () => {
  const book = createRefusalBook()
  const socket = {}

  for (let attempt = 1; attempt < SOCKET_REFUSAL_LIMIT; attempt += 1) {
    const verdict = book.refuse(socket, '10.0.0.2')
    assert.equal(verdict.socketRefusals, attempt)
    assert.equal(verdict.closeSocket, false, `attempt ${attempt} must not close the socket`)
  }

  const fifth = book.refuse(socket, '10.0.0.2')
  assert.equal(fifth.socketRefusals, SOCKET_REFUSAL_LIMIT)
  assert.equal(fifth.closeSocket, true)
})

test('twenty refused joins from one address bar it until the block runs out', () => {
  const clock = fakeClock()
  const book = createRefusalBook(clock.now)

  // One socket each, so the per-socket limit cannot be what bars the address.
  for (let attempt = 1; attempt < ADDRESS_REFUSAL_LIMIT; attempt += 1) {
    const verdict = book.refuse({}, '10.0.0.3')
    assert.equal(verdict.addressRefusals, attempt)
    assert.equal(verdict.blockAddress, false)
  }

  const twentieth = book.refuse({}, '10.0.0.3')
  assert.equal(twentieth.addressRefusals, ADDRESS_REFUSAL_LIMIT)
  assert.equal(twentieth.blockAddress, true)
  assert.equal(book.blocked('10.0.0.3'), true)
  // Another address is untouched by this one's bill.
  assert.equal(book.blocked('10.0.0.4'), false)

  clock.advance(ADDRESS_BLOCK_MS - 1)
  assert.equal(book.blocked('10.0.0.3'), true, 'still barred one millisecond before the minute is up')

  clock.advance(1)
  assert.equal(book.blocked('10.0.0.3'), false, 'the bar is exactly ADDRESS_BLOCK_MS long')
})

test('refusals older than the window do not count towards the address limit', () => {
  const clock = fakeClock()
  const book = createRefusalBook(clock.now)

  for (let attempt = 1; attempt < ADDRESS_REFUSAL_LIMIT; attempt += 1) book.refuse({}, '10.0.0.5')

  clock.advance(ADDRESS_REFUSAL_WINDOW_MS)
  const later = book.refuse({}, '10.0.0.5')
  assert.equal(later.addressRefusals, 1, 'the previous minute has fallen out of the window')
  assert.equal(later.blockAddress, false)
})

test('the socket count is forgotten on close while the address keeps its own', () => {
  const book = createRefusalBook()
  const socket = {}

  book.refuse(socket, '10.0.0.6')
  book.refuse(socket, '10.0.0.6')
  book.forget(socket)

  const afterReconnect = book.refuse(socket, '10.0.0.6')
  assert.equal(afterReconnect.socketRefusals, 1, 'a new socket starts its own count')
  assert.equal(afterReconnect.addressRefusals, 3, 'the address still remembers all three')
})

// ---- T240 / R33 as the §14 row states it: "refused with 'only Sam can change
// this' (not_controller)". The room's side of that refusal is `room.ts`; these
// hold the page's side - the words, whose name, and one press being one line.

test('a refused press names the controller in §14\'s words', () => {
  assert.equal(refusalSentence('Sam'), 'Only Sam can change this.')
  assert.equal(refusalSentence('Ana Bel'), 'Only Ana Bel can change this.')
})

test('a page that cannot name a controller says it can change nothing, not a made-up name', () => {
  assert.equal(refusalSentence(null), ERROR_SENTENCES.not_controller)
  assert.equal(refusalSentence('   '), ERROR_SENTENCES.not_controller)
})

test('one press refused twice raises one line, and the next press raises it again', () => {
  const now = 10_000
  const first = refusalNotice(null, 'Sam', now)
  if (first === null) assert.fail('the first refusal must raise the line')

  assert.equal(first.id, 'refusal')
  assert.equal(first.text, 'Only Sam can change this.')
  assert.equal(first.until, now + REFUSAL_NOTICE_MS, 'the line is long enough to read')

  // The command and the report it travelled with are one gesture: the second
  // refusal inside the window is the same news, already on screen.
  assert.equal(
    refusalNotice(now, 'Sam', now + REFUSAL_REPEAT_MS - 1),
    null,
    'the same press does not raise a second line',
  )

  const next = refusalNotice(now, 'Sam', now + REFUSAL_REPEAT_MS)
  if (next === null) assert.fail('a press after the window is a new line')
  assert.equal(next.text, 'Only Sam can change this.')
  assert.equal(next.until, now + REFUSAL_REPEAT_MS + REFUSAL_NOTICE_MS)
})

test('two refusals leave one notice on screen, not two copies of the sentence', () => {
  const first = refusalNotice(null, 'Sam', 5_000)
  const second = refusalNotice(5_000, 'Sam', 5_000 + REFUSAL_REPEAT_MS)
  if (first === null || second === null) assert.fail('both presses raise a line')

  const list = raiseNotice(raiseNotice([], first), second)
  assert.equal(list.length, 1, 'the same id replaces the line in place')
  assert.equal(list[0].id, 'refusal')
  assert.equal(list[0].until, second.until, 'the newer line carries the newer end')
})

