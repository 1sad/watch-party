/**
 * T03 / `spec.md` §4.4, ADR-061: the room survives its host.
 *
 * Three pure decisions, held here because they are the ones a later ticket will
 * want to change and nothing else would notice: who takes the room when its host
 * dies (§4.4 rule 1, deterministic on every replica), what address a node puts
 * on the `hello` it relays (the one thing the successor needs to be reachable),
 * and what a `roomState` says about where the room's nodes answer.
 *
 * The waiting, the promotion and the wire are `socket.ts`'s; the integration
 * case reads them over real sockets.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { helloWithNodeAddress, helloWithSeat, parseDialAddress, successorOf } from '../../src/server/node.ts'
import type { NodeAddress, RoomSeat, RoomStateFrame } from '../../src/shared/protocol.ts'

function seat(id: string, joinedAt: number): RoomSeat {
  return { id, name: id, joinedAt, controllers: id === 'sam', timelineOffset: 0, proofHash: '' }
}

function state(seats: RoomSeat[], nodes: NodeAddress[], authority: string, epoch = 0): RoomStateFrame {
  return {
    type: 'roomState',
    room: {
      code: 'T03A01',
      createdAt: 0,
      owner: seats[0]?.id ?? null,
      authority: { memberId: authority, epoch },
      controllers: ['sam'],
      page: 'https://example.com/watch',
      media: null,
      playback: { playing: true, position: 42, updatedAt: 0, rate: 1 },
      revision: 1,
    },
    seats,
    chatTail: [],
    epoch,
    nodes,
  }
}

test('T03: the successor is the online member with the smallest joinedAt, tie by id (§4.4 rule 1)', () => {
  const seats = [seat('sam', 100), seat('alex', 200), seat('robin', 300)]
  const nodes = [
    { memberId: 'sam', address: '10.0.0.5:5001' },
    { memberId: 'alex', address: '10.0.0.6:5002' },
    { memberId: 'robin', address: '10.0.0.7:5003' },
  ]
  // The host's own seat is excluded: its link closed, so it cannot take the room
  // back (§4.4 rule 3, a returning host never reclaims).
  assert.deepEqual(successorOf(state(seats, nodes, 'sam'), 'sam'), {
    memberId: 'alex',
    address: '10.0.0.6:5002',
  })
  // The same answer from every replica, whatever order the seats arrived in.
  assert.deepEqual(successorOf(state([...seats].reverse(), nodes, 'sam'), 'sam'), {
    memberId: 'alex',
    address: '10.0.0.6:5002',
  })
})

test('T03: a tie on joinedAt goes by id, and a seat with no node has no vote', () => {
  const seats = [seat('robin', 100), seat('alex', 100), seat('kit', 50)]
  // `kit` joined first but never said where its node answers; `alex` beats
  // `robin` on the id tie-break, not on arrival.
  const nodes = [
    { memberId: 'robin', address: '10.0.0.7:5003' },
    { memberId: 'alex', address: '10.0.0.6:5002' },
  ]
  assert.deepEqual(successorOf(state(seats, nodes, 'kit'), 'kit'), {
    memberId: 'alex',
    address: '10.0.0.6:5002',
  })
  // Nobody left with a dialable node: no successor, and the page's own ladder
  // is the honest answer.
  assert.equal(successorOf(state(seats, [], 'kit'), 'kit'), null)
})

test('T08: a seat whose app has left has no node, so the successor is the live one', () => {
  // T08 / §4.4 rule 1: `bob` joined before `cat`, but his window closed first, so
  // the room dropped his address (a seat with no node has no vote). When the host
  // dies afterwards, the successor must be the live app and not bob's dead one.
  const seats = [seat('sam', 100), seat('bob', 150), seat('cat', 300)]
  const nodes = [
    { memberId: 'sam', address: '10.0.0.5:5001' },
    { memberId: 'cat', address: '10.0.0.7:5003' },
  ]
  assert.deepEqual(successorOf(state(seats, nodes, 'sam'), 'sam'), {
    memberId: 'cat',
    address: '10.0.0.7:5003',
  })
  // The same replica still lists bob's seat - a departure does not delete the
  // roster row - so it is the missing address, not the roster, that decides.
  assert.ok(seats.some((row) => row.id === 'bob'))
  // And a silence keeps a vote: bob's address still listed is bob's node still up.
  assert.deepEqual(
    successorOf(state(seats, [...nodes, { memberId: 'bob', address: '10.0.0.6:5002' }], 'sam'), 'sam'),
    { memberId: 'bob', address: '10.0.0.6:5002' },
  )
})

test('T03: a node puts its own address on the hello it relays, and nothing else', () => {
  const hello = JSON.stringify({ type: 'hello', code: 'T03A01', id: 'sam' })
  assert.deepEqual(JSON.parse(helloWithNodeAddress(hello, '10.0.0.5:5001')), {
    type: 'hello',
    code: 'T03A01',
    id: 'sam',
    address: '10.0.0.5:5001',
  })
  // A node that has not joined a room has no address, and an unreadable one is
  // not written onto the wire: the room's refusal is the page's, never a guess.
  assert.equal(helloWithNodeAddress(hello, null), hello)
  assert.equal(helloWithNodeAddress(hello, 'not-an-address'), hello)
  // A frame that is not a hello is relayed untouched, whatever it holds.
  const chat = JSON.stringify({ type: 'chat', text: 'address: 10.0.0.5:5001' })
  assert.equal(helloWithNodeAddress(chat, '10.0.0.5:5001'), chat)
})

test('T03: a node re-sends its page\'s hello with the seat and proof the room issued it', () => {
  // The page's first hello carries neither: they are the room's answer, and the
  // node keeps them because a transfer never closes the page's socket.
  const first = helloWithNodeAddress(JSON.stringify({ type: 'hello', code: 'T03A01' }), '10.0.0.5:5001')
  const reseat = helloWithSeat(first, { id: 'seat-1', proof: 'a1b2' })
  assert.deepEqual(JSON.parse(reseat), {
    type: 'hello',
    code: 'T03A01',
    address: '10.0.0.5:5001',
    id: 'seat-1',
    proof: 'a1b2',
  })
  // A seat with no proof keeps none: a `welcome` from a room started from a
  // replica echoes the proof it was given, and never invents one.
  assert.equal(JSON.parse(helloWithSeat(first, { id: 'seat-1', proof: null })).proof, undefined)
  // Any other frame is not rewritten.
  const chat = JSON.stringify({ type: 'chat', text: 'hello' })
  assert.equal(helloWithSeat(chat, { id: 'seat-1', proof: 'a1b2' }), chat)
})

test('T03: a dialable address is one colon, a host and a port - the invite query shape', () => {
  assert.deepEqual(parseDialAddress('10.0.0.5:5001'), { host: '10.0.0.5', port: 5001 })
  assert.deepEqual(parseDialAddress('watch-party.lan:80'), { host: 'watch-party.lan', port: 80 })
  for (const bad of ['', '10.0.0.5', '10.0.0.5:', '10.0.0.5:0', '10.0.0.5:70000', 'a:1:2', '10.0.0.5:http']) {
    assert.equal(parseDialAddress(bad), null, bad)
  }
})
