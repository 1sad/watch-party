/**
 * Ticket 206: the add-on finds the site's film.
 *
 * `extension/src/election.ts` is the half that decides, so it is the half that
 * can be tested here without a browser (D2: tests import `extension/src/*.ts`
 * directly). The live reads - the fixture page and the owner's named site - are
 * what prove the browser half, and they are in the ticket, not here.
 *
 * The four cases the ticket names are the first four below. The last one is the
 * one-copy guard: the add-on's score must be `scoreCandidate`'s score, not a
 * number of its own (AGENTS.md: "if one of its numbers appears twice, one copy
 * is wrong").
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { electFilm, scoreVideo, type FrameVideo, type FrameVideos } from '../../extension/src/election.ts'
import {
  CANDIDATES_KIND,
  DOCUMENT_TOKEN,
  FilmReporter,
  documentToken,
  type CandidatesMessage,
  type ElectedMessage,
} from '../../extension/src/content.ts'
import { scoreCandidate } from '../../src/shared/player.ts'

/** A visible, fully loaded, playing 640x360 film: the strong candidate. */
function strong(overrides: Partial<FrameVideo> = {}): FrameVideo {
  return {
    src: 'https://cdn.example/film.mp4',
    duration: 60,
    readyState: 4,
    muted: false,
    width: 640,
    height: 360,
    playing: true,
    ...overrides,
  }
}

function frame(frameHref: string, candidates: FrameVideo[]): FrameVideos {
  return { frameHref, candidates }
}

/** A page's globals, as much as the top frame's reporter touches. */
function stubPage(href = 'https://top.example/watch'): Record<string, string> {
  const dataset: Record<string, string> = {}
  ;(globalThis as Record<string, unknown>).document = { documentElement: { dataset } }
  ;(globalThis as Record<string, unknown>).location = { href }
  return dataset
}

/** A frame's `window`, recording what the top document posts to it. */
function stubSource(posted: ElectedMessage[]): Window {
  return {
    postMessage: (message: ElectedMessage): void => {
      posted.push(message)
    },
  } as unknown as Window
}

/** One report from the player frame: the strong film, in a document named `doc`. */
function playerReport(doc: string, seq: number): CandidatesMessage {
  return {
    kind: CANDIDATES_KIND,
    frameHref: 'https://plyr.example/embed',
    doc,
    seq,
    candidates: [strong({ width: 1280, height: 720 })],
  }
}

test('two frames both offering a video: the better score wins', () => {
  const top = frame('https://top.example/watch', [strong({ width: 320, height: 180, playing: false })])
  const player = frame('https://plyr.example/embed', [strong({ width: 1280, height: 720 })])

  const winner = electFilm([top, player])
  assert.equal(winner?.frameHref, 'https://plyr.example/embed', 'the larger picture must win')
  assert.equal(winner?.duration, 60)
  assert.equal(winner?.readyState, 4)
  assert.equal(winner?.src, 'https://cdn.example/film.mp4')
})

test('an empty page elects nothing', () => {
  // The ticket's safety line, as a check: two frames with no candidates merge to
  // null, so the add-on writes `null` and has nothing to report.
  assert.equal(electFilm([]), null, 'no frames at all must elect nothing')
  assert.equal(
    electFilm([frame('https://top.example/', []), frame('https://player.example/', [])]),
    null,
    'two empty frame lists must merge to null',
  )
})

test('a tie breaks on the shallower frame', () => {
  const top = frame('https://top.example/watch', [strong()])
  const child = frame('https://player.example/embed', [strong()])

  assert.equal(electFilm([top, child])?.frameHref, 'https://top.example/watch', 'the shallower frame wins a tie')
  // Position is depth, not the URL: reversed input elects the other frame.
  assert.equal(
    electFilm([child, top])?.frameHref,
    'https://player.example/embed',
    'the shallower frame is the one listed first',
  )
})

test('a hidden preload never wins, even against a small visible film', () => {
  const hidden = frame('https://top.example/', [strong({ width: 0, height: 0, duration: 0 })])
  const small = frame('https://player.example/embed', [strong({ width: 200, height: 100, readyState: 1 })])
  assert.equal(electFilm([hidden, small])?.frameHref, 'https://player.example/embed')
  assert.equal(electFilm([hidden]), null, 'a 0x0 film alone is no film')
})

test('a player frame that reloads is told it is the elected one again', () => {
  // T213's first blocker. The election is one merged string, so a site that
  // reloads its player frame on the same URL with the same plain-file `src`
  // reports exactly what it reported before: nothing moves, so nothing was
  // said - and the new document has no listener to have heard the old message.
  const dataset = stubPage()
  const posted: ElectedMessage[] = []
  const reporter = new FilmReporter()
  let winners = 0
  reporter.onWinner = (): void => {
    winners += 1
  }

  const first = playerReport('doc-1', 1)
  reporter.report(first, stubSource(posted))
  assert.equal(posted.length, 1, 'the elected frame must be told it is the elected one')
  assert.equal(posted[0]?.frameHref, first.frameHref)
  assert.equal(posted[0]?.src, 'https://cdn.example/film.mp4')
  const written = dataset.wpAddonFilm

  // The site re-opens its player: same URL, same src, duration and readyState,
  // a new document with a count that starts again at 1.
  reporter.report(playerReport('doc-2', 1), stubSource(posted))
  assert.equal(
    posted.length,
    2,
    'a reloaded player frame must be told it is the elected one again, not left reporting and obeying nothing',
  )
  assert.equal(dataset.wpAddonFilm, written, 'the election itself must not move: it is the same film')
  assert.equal(winners, 1, 'the frame is written to again; the election is not re-decided')
})

test('a frame that keeps reporting the same film is told once', () => {
  // The other half of T213's safety line: a re-announce is for a new document,
  // not for every report, so the sent counter is not inflated.
  const dataset = stubPage()
  const posted: ElectedMessage[] = []
  const reporter = new FilmReporter()
  const source = stubSource(posted)

  reporter.report(playerReport('doc-1', 1), source)
  reporter.report(playerReport('doc-1', 2), source)
  reporter.report(playerReport('doc-1', 3), source)

  assert.equal(posted.length, 1, 'one election change is one message, however often the frame repeats itself')
  assert.equal(dataset.wpAddonFilm !== undefined, true)
})

test('an older report from the same document is dropped, as the room drops one', () => {
  const posted: ElectedMessage[] = []
  stubPage()
  const reporter = new FilmReporter()
  const source = stubSource(posted)

  reporter.report(playerReport('doc-1', 4), source)
  reporter.report(playerReport('doc-1', 2), source)

  assert.equal(posted.length, 1, 'reportIsNewer is the imported rule: a lower count in one document is not news')
})

test('every document gets its own token', () => {
  assert.notEqual(documentToken(), documentToken(), 'two documents must not share a token')
  assert.equal(typeof DOCUMENT_TOKEN, 'string')
  assert.equal(DOCUMENT_TOKEN.length > 0, true, 'this document names itself')
})

test('the score is the shared one, field for field', () => {
  const candidate = strong({ width: 321, height: 181, readyState: 2, playing: false })
  assert.equal(
    scoreVideo(candidate),
    scoreCandidate({
      w: candidate.width,
      h: candidate.height,
      readyState: candidate.readyState,
      hasSrc: candidate.src.length > 0,
      playing: candidate.playing,
    }),
    'scoreVideo must call scoreCandidate rather than carry its own numbers',
  )
  // An empty src is a placeholder, not a source: the shared function's lower tie-break.
  assert.equal(scoreVideo(strong({ src: '' })), scoreCandidate({
    w: 640,
    h: 360,
    readyState: 4,
    hasSrc: false,
    playing: true,
  }))
})

test('the frame bridge sends nothing off the machine', () => {
  // The ticket's safety line, as a check: the only channel between frames is
  // `window.postMessage`, so no socket and no request may appear in the code a
  // browser runs. Comments are stripped first, as addon-manifest.test.ts does.
  for (const file of ['content.ts', 'election.ts']) {
    const source = readFileSync(new URL(`../../extension/src/${file}`, import.meta.url), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.equal(/WebSocket/.test(code), false, `${file} must not open a socket`)
    assert.equal(/\bfetch\(/.test(code), false, `${file} must send no request`)
  }
})
