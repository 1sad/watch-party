<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte'

  import {
    ERROR_SENTENCES,
    ROOM_OVER_SENTENCE,
    type ChatMessage,
    type CommandFrame,
    type ErrorCode,
    type Media,
    type NudgeFrame,
    type NodeAddress,
    type Playback,
    type PlaybackReason,
    type ReadyAckFrame,
    type ReportFrame,
    type ServerFrame,
    type SetMediaFrame,
    type SetOffsetFrame,
    type WireMember,
  } from '../shared/protocol.ts'
  import { parseJoinLink, readJoinLink, UNREADABLE_LINK, UNREACHABLE_ROOM } from './join.ts'
  import { ROOM_CODE_META, servedRoomCode } from './served-code.ts'
  import { BOOT_SENTENCE_ID } from './boot-sentence.ts'
  import { copyTextToClipboard, readTextFromClipboard } from './clipboard.ts'
  import { invitationAddress, type InviteSurface } from './invite-address.ts'
  import { memberIdentity, rememberMemberName, rememberSeat } from './identity.ts'
  import { normalizeName } from '../shared/names.ts'
  import {
    MEASURE_TIMEOUT_MS,
    checkExtension,
    loadRefusal,
    mediaTitle,
    mediaUrl,
    type LoadRefusal,
  } from '../shared/media.ts'
  import { PAGE_STAGE_MS, canonicalPage, playbackAfterPageCommit, setPageFrame } from '../shared/page.ts'
  import { siteViewAddress, youtubeVideoId, isYouTubeEmbedAddress } from '../shared/youtube.ts'
  import { previewHolds, type PendingPreview } from './preview.ts'
  import { PRESS_PLAY_BUTTON, gateWaitingLine, pictureFor, pressPlaySentence } from './picture-area.ts'
  import {
    arrived,
    initialFacts,
    layoutCookie,
    layoutFromCookie,
    otherLayout,
    panelVisible,
    woke,
    type CinemaFacts,
    type Layout,
  } from './cinema.ts'
  import { EMBED_POLL_MS, createEmbedSite, embedFrameOf, type EmbedSite } from '../shared/embed-site.ts'
  import {
    closeOutcome,
    commitLeftDocuments,
    pageSide,
    pageCommitFields,
    pageFollowStep,
    screenFor,
    siteAfterPreview,
    nudgedOffset,
    offsetControlsShown,
    offsetLabel,
    OFFSET_NUDGES,
    HIDE_SITE_MESSAGE,
    NO_PUT_BACKS,
    type PutBackRecord,
  } from './room-view.ts'
  import {
    POPUP_NOTICE_MS,
    expirePopup,
    noPopups,
    notePopup,
    popupSentence,
    type PopupState,
  } from './popup-notice.ts'
  import { readClockSkew } from './dev-clock.ts'
  import { readDevPlay } from './dev-drift.ts'
  import {
    APP_GONE_SENTENCE,
    createReconnect,
    reportedOnline,
    type RetryTimers,
  } from './reconnect.ts'
  import {
    PEER_ALLOW_WAIT_MS,
    TRANSFER_DEMOTED_SENTENCE,
    authorityLine,
    dismissNotice,
    loadFailedSentence,
    noLoadFailed,
    noPeerLine,
    noteLoadFailed,
    notePeerBlocked,
    pageLoaded,
    peerAllowAnswered,
    peerAllowAsked,
    peerLineSentence,
    raiseNotice,
    reapNotices,
    reconnectNotice,
    refusalNotice,
    replacedPlayer,
    settleLoadFailure,
    settlePeerLine,
    type LoadFailedState,
    type Notice,
    type PeerLinePhase,
    type PeerLineState,
  } from './notices.ts'
  import { CHAT_MUTE_MS, parseChatCommand } from '../shared/chat.ts'
  import Player from './Player.svelte'
  import {
    PLAYER_MESSAGE_KINDS,
    documentsLeft,
    elect,
    mergeReports,
    reportIsNewer,
    type FrameCandidate,
    type FrameReport,
    type PlayerCandidate,
    type PlayerEvent,
    type PlayerReason,
  } from '../shared/player.ts'
  import {
    ALIGN_TOLERANCE_MS,
    alignmentOverdue,
    createSiteEchoes,
    createSiteNudge,
    decidePageEvent,
    driftFromPlayer,
    driftLogDue,
    echoEntries,
    followerStep,
    gateSeekPlan,
    planFromState,
    reportFromPlayer,
    type FollowerStep,
    type PagePlan,
    type PlayerActionEvent,
    type PlayerPageCommand,
  } from '../shared/site-player.ts'
  import {
    GATE_READY_STATE,
    NUDGE_WATCH_MS,
    PING_INTERVAL_MS,
    SEEK_SKIP_SECONDS,
    alignOffset,
    authorityNow,
    emptyEstimate,
    estimateOffset,
    expected,
    sampleFrom,
    seekTargetFor,
    type OffsetEstimate,
  } from '../shared/timing.ts'

  interface DiscoveryResult {
    kind: 'ok' | 'cgnat' | 'upnp_unavailable' | 'no_gateway' | 'timeout'
    externalIp?: string
    mappedPort: number | null
    localPort: number
    detail: string
    addressClass: 'public' | 'private' | 'cgnat' | 'unknown'
    /** The router's own refusal code, or null when none arrived (T73). */
    faultCode: number | null
    /** The gateway's LAN address, the page a person opens to forward by hand (T73). */
    gatewayIp: string | null
    /** The arms that produced no answer at all (T73). */
    silent: string[]
    /** True when mapping was deliberately skipped with WATCHPARTY_NO_MAP (T73). */
    mappingDisabled: boolean
    sentence: string
  }

  interface InviteLinks {
    primary: string
    raw: string
    lanRaw: string | null
  }

  interface StartPayload {
    status: 'pending' | 'ready'
    roomCode: string
    lanIp: string | null
    localPort: number
    result: DiscoveryResult | null
    invite: InviteLinks | null
  }

  let payload = $state<StartPayload | null>(null)
  /**
   * T185 / R51 as amended, ADR-056: the sidecar's one composed invitation. Only
   * its plain `raw` address is printed; `primary` (the `watchparty://` form) is
   * still built so nothing that reads a join link loses it, but it is no longer
   * on any screen.
   */
  const invite = $derived(payload?.invite ?? null)
  /**
   * T64: this window joined from a link (or the box), so the room it shows is
   * someone else's. `/discovery` no longer answers a guest (`app.ts`), and a
   * guest's page must not be drawn as the host's own start screen.
   */
  let fromLink = $state(false)
  let unreachable = $state(false)
  /**
   * T185 / R51 as amended, ADR-056: the one Invite button writes, and only a
   * write that resolved may put "Copied" on it. A refused copy says so in
   * words instead (`clipboard.ts`); nothing here can claim a copy that did not
   * happen. Two screens draw the button, but only one is on show at a time.
   */
  let copied = $state(false)
  let copyNotice = $state<string | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined

  // The room on screen is only ever what the last frame said (T3b item 4):
  // `welcome` starts it, `members` replaces it. No ordering, no names, no
  // presence is worked out here — names and the duplicate suffix arrive ready
  // to show (`WireMember.displayName`), so the page cannot disagree with itself.
  let selfId = $state<string | null>(null)
  let roomCode = $state<string | null>(null)
  let members = $state<WireMember[]>([])
  /**
   * T154 / ADR-049: the roster is a count, not a list. The people the authority
   * has heard from - `offline` is 20 s of silence (§4.4), so a closed window's
   * member leaves the count and the names without leaving the frame. The same
   * list is the header's number and the rows under it, so the two cannot say
   * different things.
   */
  const present = $derived(members.filter((member) => member.status !== 'offline'))
  /**
   * T229 / §4.5: the badge a flagged member's roster row carries, or `null` for
   * everyone else. The **fact** is the room's - `differentCopies` is exactly
   * §5's `sourceInfo` list, so this page never decides who differs - and the
   * number is the gap between that member's own `source.duration` and the room's
   * canonical `timelineDuration`, which travel on their own frames. A page not
   * yet told the canonical says the copy differs and invents no seconds: §4.5's
   * trap is that the delta flags and never aligns.
   */
  function differentCopyBadge(member: WireMember): string | null {
    if (!differentCopies.includes(member.id)) return null
    const words = member.id === selfId ? 'your copy differs' : 'copy differs'
    const own = member.source?.duration
    const canonical = playback?.timelineDuration
    if (own === undefined || canonical === undefined) return words
    return `${words}: ${Number(Math.abs(own - canonical).toFixed(1))} s`
  }
  /** ADR-049: the names are closed until a press opens them. */
  let rosterOpen = $state(false)
  /**
   * T229 / §4.5 / §5: the members the room has flagged as watching a different
   * copy, exactly as the authority's `sourceInfo` frame names them. Nothing here
   * works the list out - the threshold is the room's (2.5 s), and a page that
   * derived its own answer could disagree with it. The badge's *number* is the
   * one thing read off what this page already holds: the member's own
   * `source.duration` and the room's canonical `timelineDuration` in `playback`.
   */
  let differentCopies = $state<string[]>([])
  /**
   * ADR-033 + ADR-049: the crown marks the room's **owner**, which is the
   * snapshot's `owner` and never `controllers` - control can be granted, so a
   * crown read from `controllers` would move to whoever was handed the controls.
   * The owner never changes hands for the life of a room (ADR-024).
   */
  let roomOwner = $state<string | null>(null)
  let sentence = $state<string | null>(null)

  // §4.6's chat, in arrival order only. `welcome.chatTail` starts it and every
  // later `chat` frame appends; the page never writes its own copy of a message
  // and never reorders one (§5: chat is centralised on the broadcast).
  let chat = $state<ChatMessage[]>([])
  /**
   * T149 / ADR-049: the room's transient lines - muted, too many messages, the
   * player has not caught up, put back - as notices with an end and a dismiss,
   * drawn between the messages and the input. They are not chat: nothing here
   * enters the ring buffer, so a late joiner never reads tonight's mute.
   * `src/ui/notices.ts` owns when a line goes; this page owns why it was raised.
   */
  let notices = $state<Notice[]>([])
  /**
   * T240: when this page last said why a press was refused (`not_controller`), on
   * its own clock, so the same press refused twice is one line and a new press is
   * a new one. `ui/notices.ts` makes that decision; this page keeps its answer.
   */
  let refusalSaidAt: number | null = null
  /** Every accepted line of this person's chat, so the flood notice can end on
   *  the next one (ADR-049). Only `user` messages count: a system line is the
   *  room's news, not this member's message being accepted. */
  let chatAccepted = $state(0)
  let chatDraft = $state('')
  let chatList = $state<HTMLDivElement | null>(null)

  let joinText = $state('')

  // T03b: §5's address bar. `pageNotice` is the bar's one line: what the field
  // could not use, why the clipboard was unreadable, or (T105) why a guest's
  // site view was put back.
  let pageDraft = $state('')
  let pageNotice = $state<string | null>(null)
  /**
   * T95b: the field itself, so a refused clipboard read can leave the caret
   * where the person's Ctrl+V would go.
   */
  let addressInput = $state<HTMLInputElement | null>(null)

  /**
   * T04b: R37's line in the same top row. The host cancels every `window.open`
   * the site asks for and posts which host asked; this page owns the sentence
   * (ADR-038). One line per host per navigation, cleared on its own after
   * `POPUP_NOTICE_MS` — the rule and the reasons are `ui/popup-notice.ts`.
   */
  let popups = $state<PopupState>(noPopups())
  let popupTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * T232 / R35, ADR-031: the blocked-site line, in the bar's own notice slot
   * beside the popup sentence. The host reports a blocked attempt (T231) and
   * this page decides what to say and for how long; one line names the site and
   * carries the one switch that allows it. The rule - one line per site in a
   * run, and when the press's wait ends - is `ui/notices.ts`, where a unit test
   * can hold it. Nothing of this is chat.
   */
  let peer = $state<PeerLineState>(noPeerLine())

  /**
   * T241b / §14: the failed load's line, in the same bar slot and under the same
   * rule - the host says one report per address (T241), the page decides when the
   * line goes (`ui/notices.ts`). It names the address and the reason, and carries
   * the one way out: T241's `openInBrowser`. None of this is chat.
   */
  let loadFailed = $state<LoadFailedState>(noLoadFailed())

  /**
   * T03c: the room's committed page, as `welcome` or the last `pageCommitted`
   * said it — the address everyone else is still watching while a preview runs,
   * and the one Cancel goes back to. `null` in file mode, and in a room that
   * has no page yet.
   */
  let roomPage = $state<string | null>(null)
  /**
   * T03c: this window's own staged page, while the authority's window is open
   * (ADR-032 as amended 2026-11-21). Its presence *is* "a change is pending":
   * the site view is already on `page`, the bar counts down and offers Cancel,
   * and `previewHolds` (ui/preview.ts) keeps this page from behaving as a
   * follower until the window ends. Tickets 06 and 07 consult it; only a frame
   * or a Cancel clears it, never a timer here.
   */
  let pendingPreview = $state<PendingPreview | null>(null)
  /** R29's countdown redraw — a beat that moves the seconds shown, and nothing else. */
  let previewTick = $state(0)

  // §4.1's `playback` as the room last said it, and `revision` beside it (§4.3
  // invariant 2). Only a `welcome` or a `state` writes these; the player is the
  // only reader, and it applies them through `expected()` (invariant 9).
  let playback = $state<Playback | null>(null)
  let revision = $state(0)
  /**
   * §6.5's gate, as this window sees it (ticket 226): where this member's own
   * copy must be for the room's seek — the room's target plus this member's
   * `timelineOffset` (§6.7), worked out with `targetFor` so the offset sign is
   * written once. `null` when no gate is open. Both players answer the room with
   * `readyAck` once they are on it; `gateSeq` names the open gate, so one window
   * answers each gate once however many reports it sends.
   */
  let gateTarget = $state<number | null>(null)
  let gateSeq = 0
  let gateAckedSeq = 0
  /**
   * T227 / R8: §5's `ready` frame's two halves as the last one stated them, so the
   * picture area can say who the room is waiting for ("waiting for 2 of 5"). The
   * frame is the room's own count — `waiting[]` against the members it called
   * online — so this window reads it rather than guessing from anything local, and
   * a `state` (the release, §6.5 step 4) takes the line away with it.
   */
  let gateWaiting = $state<{ ready: string[]; waiting: string[] } | null>(null)
  /**
   * The authority epoch this window's room view is stamped with (§4.3 invariant
   * 6): `welcome` says which era the replica belongs to, and every
   * authority-bearing frame this page sends carries it (§5).
   */
  let epoch = $state(0)
  /**
   * T03 / `spec.md` §4.4: the seat that holds the room now, and where each
   * node answers (`roomState.nodes`). The pair is what the invitation prints
   * after a transfer - the app a guest dialled may be the one that died - and
   * the window never reads it for anything else: the film comes from the
   * `welcome`/`state` frames it always came from.
   */
  let authorityMemberId = $state<string | null>(null)
  let roomNodes = $state<NodeAddress[]>([])
  /**
   * T251 / §14 row 4: who this window believed held the room before the `welcome`
   * that just re-seated it, or `null` when the last welcome was this window's first
   * seat. A transfer re-seats every window through that welcome and sends
   * `authorityChanged` right behind it, so by the time the frame arrives
   * `authorityMemberId` already names the new holder; `notices.ts`'s
   * `authorityLine()` reads this belief beside it to tell the move from a repeat.
   */
  let believedBeforeWelcome: string | null = null
  /**
   * A nudge for the player when the room refused this window's command or a
   * `welcome` replaced the room: both mean "put the element back on the room",
   * and neither is a `state` frame of its own.
   */
  let realign = $state(0)
  /**
   * The authority's latest `nudge` for this window (§6.3, T7b2). Only the player
   * reads it; it holds no room state of its own, so it is not part of `playback`.
   */
  let nudge = $state<NudgeFrame | null>(null)
  /**
   * §4.2's `media` as the room last said it (T9a3): `welcome`'s snapshot, and
   * then one `media` frame when the owner picks. Every window plays this same
   * file, and `media.duration` is the owner's measurement — no window here
   * measures it again (§4.2, T9a2 item 3).
   */
  let media = $state<Media | null>(null)
  /**
   * The owner's address, as this window connected to it. A guest's page comes
   * from its own sidecar, which holds no file, so the `<video>` source has to
   * name this origin rather than the page's (`mediaUrl`).
   */
  let ownerOrigin = $state<string | null>(null)
  /** Where the player loads the room's file from, or `null` while the room has none. */
  const playerSrc = $derived(ownerOrigin === null ? null : mediaUrl(ownerOrigin, media, roomCode))

  /**
   * T230 / §4.5: this member's own `timelineOffset`, read off the room's
   * `members` frame. The **authority** stores it and broadcasts it, so what the
   * panel shows is the number the room computes this member's targets from —
   * never a second copy kept here (§6.7's "an offset the room does not know is a
   * member being seeked back every few seconds").
   */
  const myOffset = $derived(members.find((member) => member.id === selfId)?.timelineOffset ?? 0)
  /**
   * §4.5's scope and §7.2's: the offset controls belong to **website mode**.
   * File mode hands every window the same bytes, so the panel is not drawn there
   * and `timelineOffset` stays 0; the room's own fields decide, exactly as
   * `pageSide` reads them.
   */
  const offsetPanel = $derived(offsetControlsShown({ page: roomPage, media }))

  /**
   * T07 item 2's one line. A page that has not been put on the room's position
   * within §6.3's hard-seek threshold is visibly behind, and saying so is
   * better than leaving a window that looks stuck (06b's reload finding).
   */
  const ALIGN_LATE_SENTENCE = "The site's player has not caught up with the room yet."

  /**
   * §14: a file room ends with its owner's app (ADR-024), because the owner's app
   * is the only place the bytes exist. T98 / ADR-047: the room's own `roomOver`
   * word is the only thing that sets this, and the window then goes back to its
   * own first screen (`endRoom`); a bare close is a lost connection instead.
   */
  let roomEnded = $state(false)

  /**
   * T98 / ADR-047: the first screen's one line after a room ended. It is not
   * `roomEnded`, because `refresh()` reconnects to this machine's own sidecar and
   * `connect()` clears `roomEnded` for the new connection while the line stays
   * until the person enters a room again.
   */
  let endedNotice = $state(false)

  /**
   * T98 / `spec.md` §6's "connection drops": a close with no `roomOver` leaves
   * the watching screen and one line saying so; nothing is cleared.
   * T228 / §14 row 1: that line is now the re-dial's own state - it says the
   * window is reconnecting, and the `welcome` of the connection that lands
   * clears it (`ui/reconnect.ts` holds the ladder).
   */
  let connectionLost = $state(false)

  /**
   * T05 / ADR-061: the dial was **refused**, which is the app that served this
   * page being gone rather than a blink (§14). A browser guest has no node of
   * its own, so there is nothing to follow and nothing to re-dial: one plain
   * sentence, and no line claiming recovery. It is not `roomEnded`: that is the
   * room's own `roomOver` word, which puts an app window back on its first
   * screen - a browser guest's first screen was served by the app that is gone.
   */
  let appGone = $state(false)

  /**
   * ADR-047 / T95: the window has **entered** its room, so it is past the front
   * door and on the room's own screen. It is window-local and does not cross the
   * wire, and it is not `enteredRoom` below: that flag keeps the boot poll's one
   * connection from being made twice, and both are meant to exist (ADR-047).
   * T95 sets it from **Start a room** (the host's own room), and T110 sets it
   * from the first `welcome` in a room that is not this window's own - a guest
   * is in the room as soon as the room says so, never on the attempt. Ticket 98
   * resets it when the room ends.
   */
  let entered = $state(false)
  /** ADR-047: the one screen on show, decided by `ui/room-view.ts`'s `screenFor`. */
  const screen = $derived(screenFor({ entered, roomEnded }))

  /**
   * T03b: §5's address bar follows §4.2 — the room's committed state is a site or
   * a file, never both, and a staged preview does not change it.
   * T37 / ADR-038's amendment: a room that holds a file **may take a page**, so
   * the bar stays available while a file plays and that transition has a route.
   * T95 / ADR-047: what decides the bar on screen is the **screen**, not
   * membership — the first screen is the front door and carries no address bar,
   * and the room's controls live on the watching screen.
   */
  const showAddressBar = $derived(screen === 'watching')

  $effect(() => {
    // T95 / ADR-047: the screen is on the root element, so the page's CSS and a
    // check can name it without reading the markup.
    document.documentElement.dataset.screen = screen
  })

  /**
   * T99 / ADR-047 ("the host's dock wins"): `chat` while the host docks the app
   * view as a column - website mode, and the staged-preview second while a file
   * room previews a page - and null otherwise. The host sets `data-panel` on the
   * root element after every dock change and once the app view has loaded, so the
   * page watches it rather than reading it once. With `chat` the page draws the
   * chat column alone and no picture, and that wins over `data-layout` at every
   * window width: a narrow page-mode window must not draw a second, empty
   * picture (the narrow dock that makes it narrow is ticket 107).
   */
  let panel = $state<string | null>(null)

  /**
   * T235 / R28: the two ways to watch, and the fade. `cinemaOffered` is a picture
   * to float the chat over: the file's own (R11, ADR-038) or, in website mode,
   * the host's site view - a `chat` column or T236's cinema dock. Nothing about
   * this choice reaches the room: it is this member's, kept where ADR-062 says.
   */
  const cinemaOffered = $derived(media !== null || panel === 'chat' || panel === 'cinema')

  /**
   * ADR-062: the choice is kept in a cookie on the app's own host - `wp_layout`,
   * beside ADR-053's seat - because the page's origin dies with the sidecar's
   * port and this has to survive a run. A browser that refuses the cookie leaves
   * the column, which is R28's default.
   */
  let layout = $state<Layout>(layoutFromCookie(document.cookie))
  const cinemaMode = $derived(layout === 'cinema' && cinemaOffered)

  /** The fade's facts (T235): the pin, the last wake, the last message. */
  let facts = $state<CinemaFacts>(initialFacts(performance.now()))
  /** Whether cinema's floating panel is on screen. R28: it fades, it comes back. */
  let cinemaVisible = $state(true)

  /** How often the fade is re-read while cinema is up. Cheap, and invisible. */
  const CINEMA_TICK_MS = 100

  /** The fade's clock, in the one shape `cinema.ts` reads. */
  function cinemaClock(): number {
    return performance.now()
  }

  /** The toggle, both ways, remembered (R28, ADR-062). */
  function toggleCinema(): void {
    layout = otherLayout(layout)
    document.cookie = layoutCookie(layout)
    // The press that brings cinema in arms the panel: it arrives whole and
    // earns its own idle period, rather than fading under the person's hand.
    if (layout === 'cinema') {
      facts = woke(facts, cinemaClock())
      cinemaVisible = true
    }
  }

  /** R28: any pointer movement or keypress brings the panel back. */
  function wakePanel(): void {
    if (!cinemaMode) return
    facts = woke(facts, cinemaClock())
    cinemaVisible = true
  }

  /** R28: the pin holds the panel up; unpinning lets it fade from this press. */
  function togglePin(): void {
    facts = { ...facts, pinned: !facts.pinned, lastActivity: cinemaClock() }
    cinemaVisible = panelVisible(facts, cinemaClock())
  }

  /**
   * The fade's one tick. The instant is read outside the effect's dependencies,
   * so a pointer moving ten times a second does not restart the interval: the
   * facts are the page's, the timer is one. `cinema.ts` owns the arithmetic and
   * the numbers; this effect only asks it again.
   */
  $effect(() => {
    if (!cinemaMode) return
    cinemaVisible = untrack(() => panelVisible(facts, cinemaClock()))
    const tick = setInterval(() => {
      cinemaVisible = untrack(() => panelVisible(facts, cinemaClock()))
    }, CINEMA_TICK_MS)
    return () => clearInterval(tick)
  })

  /**
   * T236 / R28: in website mode the picture is the host's site view, so the panel
   * is not a rectangle this page can draw - the host floats the whole app view
   * over it and this page fills that dock (`data-panel="cinema"`). One message
   * carries the two facts the host needs: whether cinema is on (dock, or put the
   * column back) and whether the panel is faded (shrink the dock to the hidden
   * size, so the picture's own controls stay clickable). A page with no site view
   * asks for nothing: in file mode the app view is the whole window and the panel
   * is this page's own (T235).
   */
  $effect(() => {
    if (panel !== 'chat' && panel !== 'cinema') return
    postToHost({ kind: 'cinemaDock', on: cinemaMode, faded: !cinemaVisible })
  })

  /** T95: Start a room enters the room that is already live; it creates nothing. */
  function enterRoom(): void {
    endedNotice = false
    entered = true
  }

  let socket: WebSocket | null = null
  /**
   * T01 / ADR-061: where this page's room socket goes. `host`/`port` are the
   * socket's own address and `node` is the room the sidecar there relays to
   * (`<room host>:<room port>`), or `null` when that sidecar *is* the room. A
   * window that hosts a room dials its own sidecar with no `node`; a window
   * that was handed an invitation dials its own sidecar with one, so its socket
   * is its own origin and the room is one hop away.
   */
  type DialTarget = { host: string; port: number; code: string; node: string | null }
  /**
   * T228 / §14 row 1: where this window's room is, exactly as `connect` was
   * given it. The re-dial reads this and nothing off the screen, so a socket a
   * person never asked for still arrives at the same room, port and code.
   */
  let dialTarget: DialTarget | null = null
  /** T228: `hello` frames this page has sent, counted in a dev build only (the live read's own line). */
  let hellosSent = 0
  /** True once this page has decided which room it dials; the poll never overrides it. */
  let enteredRoom = false
  /**
   * T98 / ADR-047 and §14: this connection saw the room's own `roomOver` frame.
   * `closeOutcome` (ui/room-view.ts) reads it beside the close, so only the
   * room's word ends a room and a bare close is a lost connection (§6).
   */
  let roomOverSeen = false

  // T5: the dev-only clock skew and overlay. A shipped page is `vite build`
  // (mode `production`), where this folds to `false` — both the flag and the
  // overlay are dropped from `dist/`, so a shipped member's page can never be
  // bent by a URL. `npm run build:dev` is the build that keeps them.
  const dev = import.meta.env.DEV || import.meta.env.MODE === 'development'
  const clockSkew = dev ? readClockSkew(location.search) : 0
  /**
   * T7b2's dev switch: this window's deliberate stall, or a nudge it never
   * received. `null` in a shipped page, so a released window cannot be asked to
   * drift by a URL (dev-drift.ts, the same arrangement as the skew above).
   */
  const devPlay = dev ? readDevPlay(location.search) : null
  /**
   * This window's clock as §6.1 measures against it. The skew is applied here,
   * at the one place a `Date.now()` is read for the offset, so nothing else in
   * the page has to know the flag exists.
   */
  const localNow = (): number => Date.now() - clockSkew

  /** §6.1's `authorityNow()`, in the one place this window can answer it. */
  const authorityClock = (): number => authorityNow(localNow(), estimate)

  // §6.1's clock. The estimator is the page's own (§4.3 invariant 4), starts at
  // `emptyEstimate()` — "I do not know yet", not 0 ms believed — and is reset by
  // `connect()` on every reconnect. All its arithmetic is `shared/timing.ts`.
  let estimate = $state<OffsetEstimate>(emptyEstimate())
  /** The instants the last `pong` produced, so the overlay can show which way the sign points. */
  let clockSeen = $state<{ local: number; authority: number } | null>(null)
  /** `performance.now()` anchor for the next beat: a wall-clock step must not stretch 5 s. */
  let pingAt = 0
  let pingTimer: ReturnType<typeof setTimeout> | undefined

  // The window's own room keeps the whole start screen; a room someone else
  // started does not have this window's invite link to show. A window that
  // joined from a link is never in its own room, whatever a frame says (T64).
  const inOwnRoom = $derived(
    !fromLink && (roomCode === null || payload === null || roomCode === payload.roomCode),
  )

  /**
   * T150: the empty picture's one line, in the role's terms. A guest waits for
   * the host to pick; the owner is the one who picks, so it is never told to
   * wait for itself. The page and `Player` both draw this one string.
   */
  const emptyPictureLine = $derived(
    inOwnRoom ? 'Pick a page or a file to start.' : 'Waiting for the host to pick something.',
  )

  /**
   * T127 / ADR-047 ("room end"): only the window whose own sidecar owns the room
   * hears a goodbye when its page unloads, so the host waits for one only there.
   * That is a window-local fact like `data-layout`, never room state the host
   * reads (ADR-034): this page says which way it goes, on a change and once on
   * load, because a fresh document has to say it again. A guest's own sidecar has
   * no owner to lose, so its window closing at once is right.
   *
   * T133: the ownership, not the entry. The room is live from the sidecar's boot
   * (ADR-047), so a host still on its first screen already owns the room a guest
   * joined; waiting for `entered` there let the close stop the sidecar before its
   * `[room] over`, and every early guest was left on a lost connection. `entered`
   * is not part of this because `inOwnRoom` already answers it: false for a guest,
   * for a window that came by a link, and for a host that joined another room.
   */
  $effect(() => {
    postToHost({ kind: 'ownRoom', own: inOwnRoom })
  })

  function stopPing(): void {
    if (pingTimer !== undefined) clearTimeout(pingTimer)
    pingTimer = undefined
  }

  /**
   * §6.1: one loop, two jobs — the liveness beat and the clock sample. T5 sends
   * `ping{t0}` every 5 s from the moment the room answers `welcome`, and turns
   * each `pong` into one sample. The cadence is measured on `performance.now()`
   * so that the same clock step the sample is watching for cannot also stretch
   * the interval between samples.
   */
  function pingTick(): void {
    pingTimer = undefined
    if (socket === null || selfId === null) return
    socket.send(JSON.stringify({ type: 'ping', t0: localNow() }))
    pingAt += PING_INTERVAL_MS
    // A window that was asleep catches up with one beat, never a burst of them.
    if (performance.now() - pingAt > PING_INTERVAL_MS) pingAt = performance.now() + PING_INTERVAL_MS
    pingTimer = setTimeout(pingTick, Math.max(0, pingAt - performance.now()))
  }

  function startPing(): void {
    stopPing()
    pingAt = performance.now()
    pingTick()
  }

  /**
   * T01 / ADR-061: `host`/`port` are the **room's** address - the owner's, which
   * every media URL and the invite display read. `via` is this page's own
   * sidecar when the room lives in another app: the socket then goes to `via`
   * and names the room as the sidecar's relay target, so the page's socket is
   * its own origin. A window that hosts a room passes no `via` and is served
   * exactly as it always was - its sidecar is the authority.
   */
  function connect(
    host: string,
    port: number,
    code: string,
    via: { host: string; port: number } | null = null,
  ): void {
    const previous = socket
    socket = null
    previous?.close()

    selfId = null
    roomCode = null
    members = []
    chat = []
    notices = []
    playback = null
    revision = 0
    media = null
    nudge = null
    // T14: a different room is a different site view; whatever rate this window
    // held goes back to 1 before its element is left behind.
    endSiteNudge()
    // T03c: a different connection is a different room, so neither its page nor
    // a preview of the old one survives it.
    roomPage = null
    pendingPreview = null
    roomEnded = false
    // T98: another connection is another socket, so neither the last one's
    // `roomOver` word nor its lost line belongs to this one.
    roomOverSeen = false
    connectionLost = false
    // T05: another connection is another dial, so the sentence that stood for
    // an app which was gone does not survive into the room this one reaches.
    appGone = false
    // T9a3: this connection's owner — the window and every guest fetch the room's
    // one file from here (`mediaUrl`), never from their own sidecar.
    ownerOrigin = `http://${host}:${port}`
    // T9a2: a different room has a different owner, so a pending pick is gone.
    picking = false
    pickNotice = null
    pickedPath = null
    // T04b: another room is another site view, so a popup notice and what it
    // already announced do not survive the connection.
    stopPopupTimer()
    popups = noPopups()
    // §6.1: a reconnect resets the filter rather than feeding it an offset that
    // belonged to the previous connection's clock.
    stopPing()
    estimate = emptyEstimate()
    clockSeen = null

    // T228 / §14 row 1: where this window's room is, kept for the re-dial, which
    // must need nothing from the person and nothing off the screen.
    // T01 / ADR-061: the socket's own address may be this window's sidecar while
    // `node` names the room it relays to.
    dialTarget =
      via === null
        ? { host, port, code, node: null }
        : { host: via.host, port: via.port, code, node: `${host}:${port}` }
    // A deliberate connection is a fresh ladder: a stop from the room this one
    // replaced (a refused code, an ended room) does not apply to this room.
    reconnect.reset()
    if (openSocket(dialTarget) === null) sentence = UNREACHABLE_ROOM
  }

  /**
   * T228: one socket, opened and wired, with nothing else touched. `connect` uses
   * it for the connection the person asked for and `redial` for the one the page
   * makes by itself; the two differ in what they reset, not in how they speak.
   * `null` means the address could not even be dialled (`new WebSocket` threw).
   */
  function openSocket(target: DialTarget): WebSocket | null {
    let opened: WebSocket
    // T05 / ADR-061: the dial's own clock. A refusal is one round trip and a
    // timeout is seconds (see `dialFailure()` in `ui/reconnect.ts`), and the
    // only place the page can read that is the socket's own lifetime.
    const dialledAt = performance.now()
    /** When this dial got a connection, or `0` while it never has. */
    let openedAt = 0
    try {
      // T01 / ADR-061: a page behind a node names the room on its own socket, so
      // the sidecar that served this page relays the frames one hop. The own
      // origin is unchanged either way - the query is not part of it.
      const path = target.node === null ? '/' : `/?node=${encodeURIComponent(target.node)}`
      opened = new WebSocket(`ws://${target.host}:${target.port}${path}`)
    } catch {
      return null
    }

    socket = opened
    opened.onopen = () => {
      if (opened !== socket) return
      openedAt = performance.now()
      // T9b: this line is how a check counts joins in a window's own log — one
      // `hello` per connection, so "zero after the room ended" is countable.
      if (dev) {
        hellosSent += 1
        console.info('[ws] hello')
      }
      // R26: no name, so the member appears as `anonymous`; the roster renames.
      // T148 / ADR-033 rule 1: the stored id is this person's seat, so a
      // reconnect or a second load of the same profile reuses the row instead
      // of adding a second name (a scripted client sends none and still joins).
      // T165 / ADR-053: the id is only a quote without the proof the room issued
      // this seat, kept in the same cookie - so a guest who read the owner's id
      // out of `members` cannot present it as their own.
      // T228 / §14 row 1: this is also the re-dial's `hello`, and it is why a
      // dropped connection comes back to the **same** row with the same name,
      // join time, offset and grant - `memberIdentity()` is the page's own copy,
      // so it answers even when cookies are refused.
      const identity = memberIdentity()
      opened.send(
        JSON.stringify({
          type: 'hello',
          code: target.code,
          id: identity.id,
          ...(identity.proof === undefined ? {} : { proof: identity.proof }),
        }),
      )
    }
    opened.onmessage = (event: MessageEvent) => {
      if (opened !== socket) return
      let frame: ServerFrame
      try {
        frame = JSON.parse(String(event.data)) as ServerFrame
      } catch {
        return
      }
      apply(frame)
    }
    opened.onclose = () => {
      if (opened !== socket) return
      socket = null
      stopPing()
      if (selfId === null) {
        // No `welcome` ever landed on this connection, so this window is not a
        // member of the room yet: there is no seat to rejoin, and the join box
        // already says why (T110, `UNREACHABLE_ROOM`).
        sentence = UNREACHABLE_ROOM
        return
      }
      // T98 / ADR-047 and `spec.md` §6: the close is read, never assumed. Only
      // the room's own `roomOver` word ends a room (§14, and the sidecar sends
      // it before closing every socket); a close with no word is a dropped
      // connection. The rule is `closeOutcome`, held by a unit test.
      const outcome = closeOutcome({ sawRoomOver: roomOverSeen, closed: true })
      if (outcome === 'lost') {
        // T05 / ADR-061: a close that follows a dial which never got a
        // connection is not a dropped link - the dial's own answer says whether
        // the app refused it (gone) or it hung (a blink, and the ladder's).
        if (openedAt === 0) lostDial(performance.now() - dialledAt)
        else loseConnection()
      } else if (outcome === 'ended') endRoom()
    }
    return opened
  }

  /**
   * T228 / `spec.md` §14 row 1: the page re-dials when its socket closes. The
   * ladder itself is `ui/reconnect.ts` (a unit test holds it); this is the page's
   * half, which is one dial: open the same room again and let `openSocket`'s
   * `onopen` send `hello` with the seat id and proof this page already holds.
   * Nothing is cleared and nothing is remounted - the snapshot the `welcome`
   * carries realigns the player in place (§4.3 invariant 9).
   */
  const reconnect = createReconnect(
    () => {
      if (dialTarget === null) return
      if (dev) console.info('[room] re-dial')
      // A dial that cannot even open the socket arms the next wait itself, so a
      // sidecar that is still starting does not end the ladder on the first try.
      if (openSocket(dialTarget) === null) reconnect.afterClose()
    },
    {
      // The page's own timer pair. `window`'s `setTimeout` is `number` and node's
      // is not, which is why the ladder holds its handle opaquely.
      set: (callback, ms) => window.setTimeout(callback, ms),
      clear: (handle) => window.clearTimeout(handle as number),
    } satisfies RetryTimers,
  )

  /**
   * T228's dev-only handle, the arrangement `dev-drift.ts` keeps: one object on
   * the page's own `window` so a check can close this page's socket the way a
   * lost connection does (`drop`) and read the room the re-dial landed on
   * (`facts`). A shipped page folds `dev` to `false`, so neither survives
   * `vite build` and no released window can be asked to drop its own socket.
   */
  interface DevRoomHandle {
    /** Close this page's socket - a dropped connection, with no `roomOver`. */
    drop(): void
    /**
     * What the page holds now: the hellos it sent, the room it last applied, and
     * - T01's read - the socket's own URL beside this document's origin, which
     * the two-window check compares to see the socket is the page's own origin.
     */
    facts(): {
      hellos: number
      revision: number
      connectionLost: boolean
      selfId: string | null
      socket: string | null
      origin: string
    }
  }

  if (dev) {
    ;(window as unknown as { __wpRoom?: DevRoomHandle }).__wpRoom = {
      drop: () => socket?.close(),
      facts: () => ({
        hellos: hellosSent,
        revision,
        connectionLost,
        selfId,
        socket: socket?.url ?? null,
        origin: location.origin,
      }),
    }
  }

  /**
   * T228 / §14 row 1: a page that is going deliberately - the window closing,
   * the document replaced - has nothing left to rejoin, so the ladder stops
   * here rather than leaving a timer armed in a document that is about to be
   * dropped. `endRoom` says the same for a room that ended while the page stays.
   */
  onDestroy(() => {
    reconnect.stop('leave')
  })

  /**
   * T98 / ADR-047 and §14: the room's own `roomOver` word ends the room. The
   * window goes back to the **first screen**, and because that screen is this
   * machine's own front door the dead room's state is cleared in full - code,
   * invite, chat, roster, playback, media - and `refresh()` dials this machine's
   * own sidecar rather than the dead room's closed socket. Only a close that
   * follows that word reaches here; a bare close is `loseConnection` below.
   */
  function endRoom(): void {
    if (roomEnded) return
    roomEnded = true
    // T228 / §4.4: a room that is over has nothing to rejoin, so the re-dials
    // stop here and no timer is left running (the page stays where the room
    // ended, on its own first screen).
    reconnect.stop('room-over')
    // The one line the first screen keeps: it says what happened, and it stays
    // until the person enters a room again (`enterRoom`, `submitJoin`).
    endedNotice = true
    connectionLost = false
    stopPing()
    nudge = null
    // T14: a room that is over must not leave a sped-up element behind.
    endSiteNudge()
    // The room's state goes with it, every field of it: a dead room's code,
    // invite, chat or roster must not appear on this machine's own front door.
    selfId = null
    roomCode = null
    members = []
    chat = []
    notices = []
    playback = null
    revision = 0
    media = null
    ownerOrigin = null
    roomPage = null
    pendingPreview = null
    pageDraft = ''
    // A guest's join box still holds the link it arrived by; that link names
    // the dead room's code, so the first screen must not show it either.
    joinText = ''
    chatDraft = ''
    sentence = null
    hideSiteView()
    // The closed socket is no longer this window's, so its close event cannot
    // claim the new connection (`opened !== socket` above).
    const dead = socket
    socket = null
    dead?.close()
    // ADR-047: the first screen is the room's front door. `payload` is that
    // machine's own `/discovery` answer, so the poll below reconnects to the
    // local sidecar - a guest's page is served from its own loopback - and
    // shows its own code and link.
    payload = null
    fromLink = false
    entered = false
    enteredRoom = false
    void refresh()
    if (dev) console.info('[room] ended owner-left')
  }

  /**
   * T98 / `spec.md` §6's "connection drops": a close with no `roomOver` frame is
   * not the end of the room. The watching screen, the room's code, chat, roster
   * and playback all stay, and one line says the window is reconnecting.
   * T228 / §14 row 1: that line is not the end of the story either - the page
   * arms its next re-dial here (`ui/reconnect.ts`), and the `welcome` of the
   * connection that lands clears both the line and the ladder.
   */
  function loseConnection(): void {
    connectionLost = true
    reconnect.afterClose()
    if (dev) console.info('[room] connection lost')
  }

  /**
   * T05 / ADR-061 and `spec.md` §14: a dial that never got a connection. A
   * **refused** dial means the app that served this page is gone - the connection
   * is refused, it does not hang - so the retry ends here with one plain
   * sentence and no timer, because a browser guest has no node and cannot follow
   * the room. A **timed-out** dial is a dropped link, which keeps M3's ladder
   * (R8, ticket 228) so a blink costs no seat. Both rules live in
   * `ui/reconnect.ts` where a unit test holds them.
   */
  function lostDial(elapsedMs: number): void {
    const verdict = reconnect.failedDial({ elapsedMs, online: reportedOnline() })
    if (verdict === 'refused') {
      appGone = true
      connectionLost = false
      if (dev) console.info('[room] app gone')
      return
    }
    connectionLost = true
    if (dev) console.info('[room] dial timed out')
  }

  /** The chat refusals are the panel's business; every other error stays a sentence. */
  function isChatRefusal(code: ErrorCode): boolean {
    return code === 'chat_too_long' || code === 'chat_rate_limited' || code === 'chat_byte_limit'
  }

  /** How close to the newest line still counts as being on it, in px. */
  const PIN_SLACK_PX = 8

  /** The distance from the list's newest line, in px; 0 at the bottom. */
  function gapToNewest(): number {
    const list = chatList
    if (list === null) return 0
    return list.scrollHeight - list.scrollTop - list.clientHeight
  }

  /**
   * T153b: whether the reader is on the newest line, **remembered** rather than
   * asked at the moment a line arrives. A notice strip appearing, or the window
   * changing height, takes height off the list without moving `scrollTop`, so
   * the same question answered after that change reads a reader who never
   * scrolled as scrolled up - and the newest line stayed 150 px below the fold
   * after a flood notice (153b's BEFORE). Only the list's own scroll moves this
   * flag, because only the person moves the list: the page's own scroll to the
   * newest line lands on the bottom, which reads as pinned again.
   */
  let pinned = $state(true)

  function pinFromScroll(): void {
    pinned = gapToNewest() <= PIN_SLACK_PX
  }

  /**
   * Ask the next DOM update to stay at the newest line. The effect below also
   * runs when the panel first mounts (a late joiner's welcome arrives before
   * its list exists), so the tail is scrolled once there is something to scroll.
   */
  let stickToBottom = $state(false)
  $effect(() => {
    const list = chatList
    void chat.length
    if (!stickToBottom || list === null) return
    stickToBottom = false
    list.scrollTop = list.scrollHeight
  })

  /**
   * T153b: the pin survives the list being made shorter. A notice strip above
   * the input, a shorter window and a narrower column all change the list's box
   * while its `scrollTop` stays where the reader left it, so a pinned reader is
   * put back on the newest line once the new height is laid out. A reader who
   * scrolled up is left exactly where they are - `pinned` is false for them and
   * this does nothing.
   */
  $effect(() => {
    const list = chatList
    if (list === null) return
    const observer = new ResizeObserver(() => {
      if (!pinned) return
      list.scrollTop = list.scrollHeight
    })
    observer.observe(list)
    return () => observer.disconnect()
  })

  function followNewest(stick: boolean): void {
    if (!stick) return
    // Staying with the newest line is the pin: a welcome re-pins a window that
    // had scrolled up in whatever it was looking at before.
    pinned = true
    stickToBottom = true
  }

  /**
   * T149: one notice raised with its end. `id` names the line, so raising it
   * again replaces it instead of stacking a second copy of the same news;
   * `until` and `when` are the two ways it ends by itself (ADR-049).
   */
  function notice(id: string, text: string, end: { until?: number; when?: () => boolean } = {}): void {
    notices = raiseNotice(notices, { id, text, ...end })
  }

  /** How often the page re-checks a notice's end: four times a second, so a
   *  condition that turned false is gone well inside the eye's next glance. */
  const NOTICE_TICK_MS = 250

  function apply(frame: ServerFrame): void {
    if (frame.type === 'welcome') {
      // T251 / §14 row 4: a welcome that re-seats a window already in this room is
      // sent with the transfer's own `authorityChanged` behind it, so the holder it
      // names below is the new one. The belief this window holds a moment before is
      // kept for that frame: it is what says whether the room moved for this window.
      believedBeforeWelcome = selfId === null ? null : authorityMemberId
      selfId = frame.selfId
      // T165 / ADR-053: the room's proof for this seat, kept in the identity
      // cookie so the next load presents it and re-seats this one row.
      // T172: the proof belongs to the id the room answered with - a hello it
      // refused is seated under a new id - so the record adopts both, or the
      // next load quotes an id no row was issued and is refused again.
      rememberSeat({ id: frame.selfId, proof: frame.proof ?? null })
      roomCode = frame.room.code
      members = frame.members
      // T229: a fresh snapshot is a fresh room view, so a flag from the
      // connection this one replaced is not this room's until it says so. The
      // authority sends `sourceInfo` to a newcomer when the flag is already up.
      differentCopies = []
      // T154: the crown comes from the snapshot's owner, never `controllers`.
      roomOwner = frame.room.owner
      // §4.3 invariant 9: a fresh welcome is a new room view. `realign` tells
      // the player to put the element on it, whatever it had before (a reload,
      // a reconnect, a different room).
      playback = frame.room.playback
      revision = frame.room.revision
      // T226: a fresh snapshot is a fresh room view; a gate from the connection
      // this one replaced is not something this window can still answer.
      gateTarget = null
      gateWaiting = null
      // §4.1's controllers, as the snapshot stated them: T06 uses this to tell a
      // controller's click on the site's player from a guest's.
      controllers = frame.room.controllers
      playbackReason = 'join'
      // §5: `welcome` carries the epoch, and `setMedia` sends it back.
      epoch = frame.epoch
      // T03 / §4.4: the snapshot names the host too, so a window that reconnects
      // during a transfer reads who has the room from the same frame as the film.
      authorityMemberId = frame.room.authority.memberId
      // T248 / §14 row 5, R33: a window that held this room and lands in it
      // again under another seat is an ordinary member - the room keeps its row,
      // its name and its seat, and its presses are refused - and it says §14's
      // one line rather than letting the join quietly re-seat it as if nothing
      // had happened. The room's own snapshot names both facts: the owner is the
      // seat that would hold the room (ADR-016: the owner never moves), and the
      // authority is who holds it now. A room whose authority is its owner has
      // not moved and says nothing.
      if (roomOwner !== null && roomOwner === selfId && authorityMemberId !== selfId) {
        notice('authority', TRANSFER_DEMOTED_SENTENCE, {
          until: performance.now() + AUTHORITY_NOTICE_MS,
        })
      }
      // §4.2 + invariant 9: the snapshot also says which file; a window landing
      // here plays it and realigns below, so a late joiner or a reload arrives
      // where the room is (T9a3).
      media = frame.room.media
      // T03c item 5: the snapshot already carries the room's page, so a window
      // that arrives late — a guest, or this one reconnecting — lands on what
      // everyone is watching instead of waiting for the next change.
      // T26: and a snapshot that carries a file is a room with no page, so a
      // window that was already showing a site view takes it away (ADR-038).
      // T03: and a welcome can arrive on a window that never left - a transfer
      // re-seats this page over its own socket (§4.4 rule 2) without closing it.
      // Moving the site view to the page already on screen would reload it, which
      // is exactly the remount a transfer must not cause, so the address is
      // compared before anything is asked of the host.
      const side = pageSide(frame.room)
      if (side.kind === 'site' && side.page !== roomPage) moveSiteView(side.page)
      else if (side.kind === 'file') hideSiteView()
      roomPage = side.kind === 'site' ? side.page : null
      pendingPreview = null
      realign += 1
      // A late joiner's panel is the ring buffer the authority sent (R5).
      chat = [...frame.chatTail]
      sentence = null
      // T98: a welcomed connection is a live one again, so no stale lost line.
      connectionLost = false
      // T05: and the app that served this page is demonstrably running, so its
      // gone-sentence goes with the room this `welcome` re-seated.
      appGone = false
      // T228 / §14 row 1: the re-dial landed - the room answered this page's
      // second `hello` with this snapshot - so the ladder is back on its first
      // rung and no wait stays armed.
      reconnect.reset()
      followNewest(true)
      // T110 / ADR-047: a window that joined someone else's room has entered it
      // on this frame - the one carrying this page's own id - because the room
      // was live from the host's boot and there is no screen between the
      // connect and the room's answer. The attempt sets nothing: a link that
      // never gets a `welcome` leaves the guest on the first screen, where the
      // join box already says why (`UNREACHABLE_ROOM`). The host's own window
      // is `inOwnRoom` here and stays on the first screen until its own press
      // (T95), and a host that joins another room by its box is a guest too.
      if (!inOwnRoom) entered = true
      // The one loop starts once this connection has a member identity to beat for.
      startPing()
    } else if (frame.type === 'state') {
      // ADR-032 as amended: while this window's own preview is up it is not a
      // follower, so the room's frame is held rather than applied — a command
      // aimed at the old film must not drag the preview with it. The commit and
      // the Cancel are the two ways this window rejoins the room.
      if (previewHolds(pendingPreview, frame.type)) return
      // The room's one writer's answer to a command (§5). Older revisions are
      // dropped here so the button and the bar cannot show an undone future;
      // the player applies the same rule to its own copy.
      if (frame.revision < revision) return
      playback = frame.playback
      revision = frame.revision
      playbackReason = frame.reason
      // §6.5: a `state` is the room moving the playhead, and the gate's own
      // release is one of them — either way the seek this window was waiting to
      // answer is over, so no further `readyAck` belongs to it, and T227's line
      // goes with the gate it was drawn for.
      gateTarget = null
      gateWaiting = null
      // T06 item 1: the site view's player is a follower too (ADR-029), and a
      // `state` is the one frame that moves it.
      driveSite(frame)
    } else if (frame.type === 'ready') {
      // §6.5 steps 2-3: the room is paused at the seek's target and this window
      // owes it an answer. Where its own copy belongs is `seekTargetFor` — the
      // room's position plus this member's `timelineOffset` (§6.7), floored at
      // the start of the film so a member holding −5 early on is put on 0 rather
      // than asked to seek past it (§4.5's clamping) — and the file player and
      // the site view each take it from here rather than deriving it again.
      const me = members.find((member) => member.id === selfId)
      gateTarget =
        playback === null
          ? null
          : seekTargetFor(
              playback,
              { timelineOffset: me?.timelineOffset ?? 0 },
              authorityClock(),
              playback.timelineDuration,
            )
      gateSeq += 1
      // T227: the line's count is the room's own, read off this frame - the
      // half it still owes an answer from, against the members it named online.
      gateWaiting = { ready: frame.ready, waiting: frame.waiting }
      // The site view's half of "seek to your own target first": the gated
      // `state` moved the elected element to the room's position, and the offset
      // is this window's alone, so the seek that carries it is made here.
      if (gateTarget !== null && roomPage !== null && pendingPreview === null) {
        postToSite(gateSeekPlan(elected, gateTarget, revision, 'seek'))
      }
    } else if (frame.type === 'pageCommitted') {
      // §5: the authority's word that the staged page is now the room's. Every
      // window moves on this frame and on nothing else — the bar's countdown is
      // a label, so no client timer can commit early or late (ADR-032).
      const wasPending = pendingPreview !== null
      // T229: a new page is a new film, so the room's canonical duration goes
      // and every copy is measured again - the flag starts empty here and comes
      // back only from a later `sourceInfo`.
      differentCopies = []
      // This window's site view is already on the page when the frame is its own
      // preview's: navigating again would reload the page it just loaded, which
      // is the visible revert ADR-032 exists to avoid.
      const previewed = pendingPreview !== null && pendingPreview.page === frame.page
      // T03d: the instant this window learned of the commit. The initiator's site
      // view moved on Enter, so `moveSiteView` below is skipped for it and the
      // navigation line is the **guest's** only; without this line the initiator's
      // log would hold nothing at the commit at all, and ADR-032's five seconds
      // could not be measured in the window that started them.
      if (dev) console.info(`[page] pageCommitted page=${frame.page} previewed=${previewed}`)
      // T37 / ADR-038's 2026-11-22 amendment, §4.2: a room that held a file may
      // take a page, and the commit clears the file in every window. The frame
      // carries only the page, so this window drops its own `media` beside the
      // page write: without it the file picture stays up, the bar's absence keeps
      // the room one-way, and T26's gate on site events would silence the view
      // this commit just asked for.
      const committed = pageCommitFields({ page: roomPage, media }, frame.page)
      roomPage = committed.page
      media = committed.media
      pendingPreview = null
      // ADR-050: a commit clears the bound, so a real page change still puts
      // the guest back once however often the previous page left.
      putBackRecord = NO_PUT_BACKS
      // T14: the old page's player is gone (or about to be); the hold on it goes
      // with the document, whether or not this window navigates here.
      endSiteNudge()
      // T07 item 4, §5's `pageCommitted` row: a new page is a new film, so the
      // room's playback is at position 0 and paused from this frame on. The
      // authority reset it (`commitDuePage`) but sends only the page, so this
      // window makes the same one — otherwise the next realignment would seek
      // the new film to the old one's position.
      playback = playbackAfterPageCommit(frame.at)
      playbackReason = 'join'
      // The site view is about to navigate (or already has, as a preview). Its
      // old player is not this page's: nothing it said survives, and the new
      // document's own election is what realigns - to 0, because the room is.
      // This frame itself applies nothing: a page change resets, only a player
      // replacement realigns.
      //
      // T18: the documents held at this instant are the page the room has just
      // left, and noting them before the clear is what refuses a report still in
      // flight from one of them. A window that previewed its own page is already
      // on it, so what it holds is the new page's — noting that would throw away
      // the election this commit is asking for.
      //
      // T197: which documents are left is `ui/room-view.ts`'s rule, because a
      // page-mode guest's own embed for the page just committed is still the
      // picture - it has not navigated anywhere - and noting that document would
      // refuse every report it will ever make (the guest goes quiet until it is
      // reloaded).
      if (!previewed) {
        notePageLeft(commitLeftDocuments(playerFrames.values(), frame.page, location.origin, host !== null))
      }
      playerFrames.clear()
      playerEvents = []
      elected = null
      if (!unaligned) {
        unaligned = true
        startAlignWatch()
      }
      // Ours, or someone else's that replaced ours (ADR-032's cost line): either
      // way the bar goes back to the address the authority actually committed.
      if (wasPending) pageDraft = frame.page
      if (!previewed) moveSiteView(frame.page)
    } else if (frame.type === 'media') {
      // T9a3: the owner picked a file while this window was already here. The
      // player gets a new source and is put on the room's position (invariant 9),
      // exactly as a `welcome` that carried the same field would.
      media = frame.media
      // T229: a picked file is the room's one copy, so no member differs on it
      // (§4.5's scope line: file mode hides the offset and the flag with it).
      differentCopies = []
      // T26 / ADR-038: a pick is the room turning into a file. `setMedia` cleared
      // the page and the frame above is the only one that says so, so the page
      // side goes here — no committed page — and the host takes the site view
      // away rather than leaving a file squeezed into a column. That side is the
      // room's state, not "no preview": a file room may stage a page (ADR-038,
      // amended 2026-11-22), and this line is what ends such a preview when
      // another window picks a file (`pendingPreview` is cleared below).
      if (pageSide({ page: null, media: frame.media }).kind === 'file') {
        roomPage = null
        pendingPreview = null
        hideSiteView()
      }
      realign += 1
    } else if (frame.type === 'nudge') {
      // §6.3, to this window only: a rate and the authority instant it ends by.
      // It is handed to the player as a new object, so the same nudge cannot be
      // applied twice by a re-render. The elected site player gets the same hold
      // through the bridge (T14); with none elected that path writes nothing.
      nudge = frame
      applySiteNudge(frame)
    } else if (frame.type === 'sourceInfo') {
      // T229 / §4.5 / §5: who is watching a different copy, as the room decided.
      // It is a roster row and nothing else: no chat line, no notice, nothing
      // over the picture (R34).
      differentCopies = frame.membersWithDifferentSource
    } else if (frame.type === 'members') {
      members = frame.members
      // T245 / R33: ADR-033's "the roster shows who has it", so the frame that
      // moves the roster is the frame that moves control too. A grant, a claim or
      // someone leaving the room reaches this window's belief here - the reason
      // this page can no longer act on the control it was seated with.
      controllers = frame.members.filter((member) => member.controllers).map((member) => member.id)
    } else if (frame.type === 'chat') {
      // T22: one line per frame, the sender and the length - never the text,
      // and ASCII whatever was typed (`AGENTS.md` rule 10). Dev-only like the
      // other `[ws]`/`[page]` lines; the message id pairs it with the sidecar's.
      if (dev) {
        const from = frame.memberId ?? 'system'
        console.info(`[chat] m=${frame.id} from=${from} chars=${frame.text.length}`)
      }
      // T153b: the pin as of the reader's last scroll, not a measurement taken
      // now - a notice that has already taken height off the list would read
      // this reader as scrolled up.
      const stick = pinned
      chat = [...chat, frame]
      if (frame.kind === 'user') chatAccepted += 1
      // T235 / R28: a new line shows cinema's panel for its own short stretch,
      // whether or not the pointer has moved. A `welcome`'s history is not a
      // message arriving: only here does the log grow while the page is up.
      facts = arrived(facts, cinemaClock())
      followNewest(stick)
    } else if (frame.type === 'pong') {
      // §6.1: t0 is ours (echoed untouched), t1/t2 the authority's, t3 this
      // instant. The estimate, the jump reset and the sign all live in timing.ts.
      const t3 = localNow()
      const sample = sampleFrom(frame.t0, frame.t1, frame.t2, t3)
      if (sample === null) return
      estimate = estimateOffset(sample, estimate)
      clockSeen = { local: t3, authority: authorityNow(t3, estimate) }
    } else if (frame.type === 'roomState') {
      // T03 / ADR-061: the room as a value, and the only frame that names where
      // its nodes answer (`nodes`). The window does not adopt the snapshot from
      // it - `welcome` and `state` are the page's own copy of the film - but it
      // does learn who holds the room and where that app can be dialled, which
      // is what its invitation prints (§4.4).
      authorityMemberId = frame.room.authority.memberId
      epoch = frame.epoch
      roomNodes = frame.nodes ?? []
      // T245 / R33 / ADR-033 rule 2: control moves with the host role, and the
      // frame that says the room has a new host is the room's own snapshot - so
      // the windows that did not take it learn the new holder here, without a
      // reload and without waiting for a roster change that may never come.
      controllers = frame.room.controllers
    } else if (frame.type === 'authorityChanged') {
      // T03 / `spec.md` §4.4 rule 2, ADR-033: the room has a new host. One line,
      // and nothing else moves - the player is not reloaded or remounted, and
      // the film's position keeps advancing across the transfer.
      //
      // T248 / §14 row 5: the frame that names the same holder this window
      // already knows is not news, so it says nothing. That is how the line
      // stays said **once** in the old host's window: it reads §14's sentence
      // when the room goes, and the frame that repeats the new holder on its
      // re-dial does not replace it with "X has the room now". The room's own
      // snapshot says whether this seat is the one the room used to be its own.
      //
      // T251 / §14 row 4, R22: "the same holder" cannot be read off
      // `authorityMemberId` alone, because a transfer re-seats every window
      // through a `welcome` that already carries the new holder (T248's frame was
      // therefore silent in exactly the case the line exists for). The welcome's
      // own belief is kept beside it, and the decision - the new host's line, the
      // others' line, a demoted seat's silence, a first seat's silence - is
      // `authorityLine()` in `notices.ts`, where a unit case holds it.
      const beforeWelcome = believedBeforeWelcome
      believedBeforeWelcome = null
      const believed = beforeWelcome === null ? authorityMemberId : beforeWelcome
      const host = members.find((member) => member.id === frame.memberId)
      const line = authorityLine({
        holderId: frame.memberId,
        selfId,
        believedId: believed,
        beforeWelcomeId: beforeWelcome,
        holderName: host?.displayName ?? null,
      })
      epoch = frame.epoch
      authorityMemberId = frame.memberId
      if (line !== null) {
        notice('authority', line, { until: performance.now() + AUTHORITY_NOTICE_MS })
      }
    } else if (frame.type === 'roomOver') {
      // T98 / §14: the room's own last word, and the only thing that may end a
      // room. The sidecar closes every socket straight after this frame, so the
      // close that follows is what acts on it (`closeOutcome`); a bare close
      // never sets this flag and is therefore a lost connection, not an ending.
      roomOverSeen = true
    } else if (frame.type === 'warning') {
      // T149 / ADR-049: the mute's own window, from the server's number, so a
      // frame that arrived a moment late still ends when the mute does.
      notice('mute', frame.message, { until: performance.now() + frame.retryAfterMs })
    } else if (frame.type === 'error') {
      // T3b item 5: one sentence, no code and no jargon. A chat refusal belongs
      // beside the messages it refused; anything else keeps the join box.
      if (isChatRefusal(frame.code)) {
        // ADR-049: "too many messages" ends on the next accepted message, and -
        // when the refusal names a mute - no later than the mute's own end,
        // whichever comes first.
        const acceptedAt = chatAccepted
        notice(`chat-${frame.code}`, ERROR_SENTENCES[frame.code], {
          until: performance.now() + (frame.retryAfterMs ?? CHAT_MUTE_MS),
          // The line stays while no message has been accepted since it was
          // raised: the next accepted one is its end (ADR-049).
          when: () => chatAccepted === acceptedAt,
        })
      } else sentence = ERROR_SENTENCES[frame.code]
      // T228 / §14 row 1: a refused seat is not a dropped connection. `bad_room`
      // is the room's answer to a `hello` it will refuse again - the code is not
      // this room's, the room is closed, or this address is barred (§5) - so the
      // re-dials stop here instead of meeting the same refusal every five
      // seconds. That leaves the page where the refusal left it, with its one
      // sentence, exactly as before this ticket.
      if (frame.code === 'bad_room') reconnect.stop('refused-seat')
      // ADR-030/§14: a room action this window was not allowed to make is
      // undone locally too. Explaining it is not enough — the gesture already
      // moved this element, and the room did not move with it.
      if (frame.code === 'not_controller') {
        realign += 1
        // T240 / R33 / §14: the press says why, in the notice slot - the generic
        // sentence above belongs to the front door, and a member looking at a
        // film that ignored them needs the name of whoever can move it.
        sayRefused()
      }
      // T27: a staged page the authority refused never commits, so the preview
      // it was showing ends here. The error frame does not say which message it
      // refuses, but a preview only exists because this window sent `setPage`,
      // and `previewHolds` keeps the room's frames off it meanwhile, so a
      // refusal that lands with one pending is that `setPage` — and the site
      // view goes back to the room's page, or away when there is none.
      if (frame.code === 'not_controller' || frame.code === 'stale_host') {
        const staged = pendingPreview !== null
        pendingPreview = null
        if (staged) restoreSiteAfterPreview()
      }
    }
  }

  /** §5's commands and §5's `report`, in the one shape the player hands them over. */
  function sendCommand(frame: CommandFrame | ReportFrame | ReadyAckFrame): void {
    if (socket === null || selfId === null) return
    // ADR-032 as amended: what this window measures while a preview is up
    // belongs to the preview's page, not the room's film, so it stays here.
    if (previewHolds(pendingPreview, frame.type)) return
    socket.send(JSON.stringify(frame))
  }

  // ---- T230: §4.5's offset, from the room's own panel ---------------------------

  /**
   * One press of the panel — "Align here" or a nudge. §5's `setOffset` is the
   * frame, and the value is the room's: the authority stores it on this member's
   * row, re-broadcasts `members`, and computes this member's targets from it.
   * Nothing here writes `timelineOffset` locally, so the panel cannot show a
   * number the room has not accepted.
   *
   * §6.7: the press is **silent**. The element is put on its new target locally
   * (the same plan the gate's own seek uses, so the skip window and the echoes
   * are one rule), no `seek` goes to the room, no chat line is posted (R34), and
   * the authority issues no correction for this member for `OFFSET_SUPPRESS_MS`
   * — so the 5 s a press adds is never read as 5 s of drift and sought away.
   * "Align here" wants no movement at all: its target is where this member's
   * playhead already is, and `gateSeekPlan` returns `null` inside
   * `SEEK_SKIP_SECONDS` of it.
   */
  function applyOffset(next: number): void {
    if (socket === null || selfId === null) return
    const frame: SetOffsetFrame = { type: 'setOffset', timelineOffset: next }
    socket.send(JSON.stringify(frame))
    if (playback === null || roomPage === null || pendingPreview !== null) return
    const member = { timelineOffset: next }
    const target = seekTargetFor(playback, member, authorityClock(), playback.timelineDuration)
    postToSite(gateSeekPlan(elected, target, revision, 'seek'))
  }

  /**
   * §4.5's primary control: while the room is paused, one press sets the offset
   * to `my.position − room.position` — the offset is how far **my** copy runs
   * ahead of the room's (ADR-060; the arithmetic is `alignOffset` in
   * `src/shared/timing.ts`, beside the pair whose sign it is one half of). One
   * member with a dub's 5 s front logo reads `+5.0 s`, and their picture stays
   * exactly where it is, because their copy really is that far into the film.
   */
  function alignHere(): void {
    if (playback === null || elected === null) return
    // `room.position` is §6.2's one function: a paused room has not moved, so it
    // is the position itself, and a playing one would be where the room is now.
    applyOffset(alignOffset(expected(playback, authorityClock()), elected.t))
  }

  // ---- T9a2: the owner's picker --------------------------------------------------

  /**
   * The host's message bridge (ADR-034). The path is produced by the native
   * dialog in the host, and a page never names one; a plain browser tab has no
   * bridge, so there is no picker to offer there.
   */
  interface HostWebview {
    postMessage(message: unknown): void
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  }

  function hostWebview(): HostWebview | null {
    const chrome = (window as unknown as { chrome?: { webview?: HostWebview } }).chrome
    return chrome?.webview ?? null
  }

  const host = hostWebview()

  /**
   * T185 / R51 as amended, ADR-056: which of the three screens is offering the
   * invitation. A browser guest has no window host; an app guest is a window
   * that joined a room that is not its own; the owner's own room is the front
   * door, and its watching screen prints the same address.
   */
  const inviteSurface = $derived<InviteSurface>(
    inOwnRoom ? 'front-door' : host === null ? 'browser-guest' : 'app-guest',
  )

  /**
   * T03 / `spec.md` §4.4: where the room's current host answers, when that is a
   * node this window can name (`roomState.nodes`). `null` before the room has
   * said so - and `null` when the host is this very window's own room, whose
   * invitation is already the address its own sidecar composed (the discovered
   * one, not the LAN address a node dials).
   */
  function authorityOrigin(): string | null {
    if (authorityMemberId === null) return null
    const node = roomNodes.find((entry) => entry.memberId === authorityMemberId)
    if (node === undefined) return null
    if (inviteSurface === 'front-door' && authorityMemberId === selfId) return null
    return `http://${node.address}`
  }

  /**
   * T185 / ADR-056: the room's one invitation, in the shape its screen shows.
   * The front door prints the sidecar's own composed address; a guest prints the
   * address it is connected by (an app window) or the origin of the page it was
   * served (a browser) - never its own sidecar's port, which a friend could
   * reach but which would lead to the guest's empty room. The rule, and why
   * each screen learns the address where it does, is `ui/invite-address.ts`.
   *
   * T03: after a transfer the app a guest dialled is gone, so the bar names the
   * node that holds the room now - that address is the one that answers.
   */
  const inviteLink = $derived(
    invitationAddress({
      surface: inviteSurface,
      code: roomCode ?? payload?.roomCode ?? null,
      ownAddress: invite?.raw ?? null,
      roomOrigin: ownerOrigin,
      authorityOrigin: authorityOrigin(),
      pageOrigin: location.origin,
    }),
  )

  /**
   * T178 / R54, ADR-054: what the picture area holds, chosen in one place. A room
   * on a file is the player, a room on a page is the window host's site view, a
   * YouTube room with no host is ticket 179's branch, and any other page room
   * read in a plain browser is one plain sentence naming the app. The rule is
   * `ui/picture-area.ts`; this only gives it the room's fields and this page's
   * own bridge.
   */
  const pictureArea = $derived(pictureFor({ page: roomPage, media, host: host !== null }))

  /**
   * The words the picture area shows, or `null` when a picture is drawn there.
   * T179 filled the YouTube branch with the app-owned embed, so a room on an
   * ordinary website is the only one left as words (R54).
   */
  const pictureWords = $derived(pictureArea.kind === 'words' ? pictureArea.text : null)

  /**
   * T227 / R8, §6.5 step 3: the one plain line the picture area carries while the
   * gate is open, or `null` when the room is not waiting for anybody. The rule is
   * `ui/picture-area.ts`'s and it reads only the authority's frame, so two windows
   * of one room cannot say different counts. It is not a chat line: the chat is
   * the room's log about the film and the page (R42).
   *
   * The line is drawn where the picture area is - the app view's own picture, or
   * the top of the column when the window host has docked this page as the chat
   * beside its site view (ADR-047), because in that layout the app view draws no
   * picture of its own and the line would otherwise be nowhere.
   */
  const gateLine = $derived(gateWaitingLine(gateWaiting))

  /**
   * T179 / R54, ADR-054 and ADR-006 as amended: the address of the app-owned
   * embed the page's picture area carries when there is no window host. It is
   * built exactly as the app's window builds its site view's address
   * (`shared/youtube.ts`'s `siteViewAddress`, ADR-051), so both halves reach the
   * same page. `null` for every picture that is not a YouTube room's.
   */
  const embedAddress = $derived(
    pictureArea.kind === 'youtube' && roomPage !== null
      ? siteViewAddress(roomPage, location.origin)
      : null,
  )

  /** The iframe the embed is carried in, bound by the template below. */
  let embedFrame = $state<HTMLIFrameElement | null>(null)
  /** This page's own transport to that embed while it is up; `null` with a window host. */
  let embedSite: EmbedSite | null = null
  let embedBeat: ReturnType<typeof setInterval> | undefined
  /**
   * T187 / R54: the browser refused the room's play in this picture, so the
   * picture says so and offers the one press that answers it. Asked of the
   * transport on every beat; `false` the moment the player starts, however it
   * started (`shared/embed-site.ts`'s `needsPress`).
   */
  let embedNeedsPress = $state(false)
  /** T145's one line, its subject named by who refused (ticket 187, `ui/picture-area.ts`). */
  const pressPlayLine = $derived(pressPlaySentence(host !== null))

  /**
   * T179: the page's other road to the app-owned embed (ADR-006 as amended). The
   * embed publishes `window.__wpYouTube` on its own top document (ADR-051), and
   * this page is served by the same sidecar origin, so the player's own API is
   * reachable without the window host's bridge - which returns silently when
   * `window.chrome.webview` is absent. `shared/embed-site.ts` turns the API's
   * numbers into the same `playerReport`/`playerEvent` messages the site view
   * posts and applies the room's commands to the API's methods; everything
   * upstream of `onSiteEvent` and downstream of `postToHost` is the path this
   * page already had. With a window host the embed is not drawn here at all, so
   * nothing of this runs.
   */
  $effect(() => {
    const address = embedAddress
    const frame = embedFrame
    stopEmbed()
    embedNeedsPress = false
    if (address === null || frame === null) return
    const site = createEmbedSite({
      source: address,
      frame: () => embedFrameOf(frame.contentWindow),
      post: (payload) => onSiteEvent({ kind: 'siteEvent', source: address, payload }),
    })
    embedSite = site
    site.poll()
    embedNeedsPress = site.needsPress()
    embedBeat = setInterval(() => {
      site.poll()
      embedNeedsPress = site.needsPress()
    }, EMBED_POLL_MS)
    return stopEmbed
  })

  /**
   * T187 / R54: the person's press in the picture area. It starts the embed inside
   * their gesture - the only kind the browser's autoplay rule answers - and it is
   * not a room command: the room is already playing, so this is an alignment of
   * this page's own picture, exactly as `Player.svelte`'s `joinPlayback` is for the
   * room's file. A press the browser still refuses leaves the line up.
   */
  function joinPicture(): void {
    embedSite?.join()
    embedNeedsPress = embedSite?.needsPress() ?? false
  }

  function stopEmbed(): void {
    if (embedBeat !== undefined) clearInterval(embedBeat)
    embedBeat = undefined
    embedSite = null
    embedNeedsPress = false
  }

  let picking = $state(false)
  let pickNotice = $state<{ kind: 'ok' | 'error'; text: string } | null>(null)
  /** The host's latest answer; a measurement that finishes after a newer pick is dropped. */
  let pickedPath: string | null = null

  /** §7.2: only the window whose own sidecar owns this room may pick a file. */
  const canPick = $derived(selfId !== null && inOwnRoom)

  function postToHost(message: unknown): void {
    if (host !== null) {
      host.postMessage(message)
      return
    }
    // T179 / ADR-006 as amended: with no window host, a site command is carried by
    // this page to the embed in its own picture area, through the player's own API
    // (`shared/embed-site.ts`). Nothing else crosses this way, and with a host the
    // line above is the only route - the bridge is untouched.
    const sent = message as { kind?: unknown; payload?: unknown }
    if (sent.kind === 'siteCommand') embedSite?.apply(sent.payload)
  }

  function requestFile(): void {
    if (host === null) {
      pickNotice = { kind: 'error', text: "The file picker is only in the app's window, not in a browser tab." }
      return
    }
    picking = true
    pickNotice = null
    pickedPath = null
    postToHost({ kind: 'pick' })
  }

  /** Nothing was sent, so the room is still on what it had — and the host stops exposing the file. */
  function refusePick(sentence: string): void {
    picking = false
    pickedPath = null
    pickNotice = { kind: 'error', text: sentence }
    postToHost({ kind: 'probeDone' })
  }

  function onHostMessage(event: MessageEvent): void {
    const message: unknown = event.data
    if (typeof message !== 'object' || message === null) return
    const kind = (message as { kind?: unknown }).kind

    if (kind === 'siteEvent') {
      onSiteEvent(message)
      return
    }

    // T236b / R28: the bridge in the site view heard a pointer movement or a
    // keypress there. In cinema the host floats this page over that view, so the
    // picture is the other document and its pointer never reaches the window's
    // own two handlers - this is that wake. Nothing is focused and nothing is
    // scrolled: the person is watching the picture, and only the panel returns.
    if (kind === 'siteInput') {
      wakePanel()
      return
    }

    if (kind === 'picked') {
      const path = (message as { path?: unknown }).path
      if (typeof path !== 'string') {
        refusePick('The file picker answered with no file name.')
        return
      }
      // The first check, before the file is loaded or anyone hears of it.
      const check = checkExtension(path)
      if (!check.playable) {
        refusePick(check.refusal)
        return
      }
      pickedPath = path
      postToHost({ kind: 'probe', type: check.contentType })
      return
    }

    if (kind === 'probeReady') {
      const url = (message as { url?: unknown }).url
      if (pickedPath === null) {
        picking = false
        return
      }
      if (typeof url !== 'string') {
        refusePick('The app could not read the file it chose.')
        return
      }
      void measureAndRegister(pickedPath, url)
      return
    }

    if (kind === 'cancelled') {
      picking = false
      return
    }

    if (kind === 'popupCancelled') {
      const host = (message as { host?: unknown }).host
      const nav = (message as { nav?: unknown }).nav
      if (typeof host !== 'string' || host.length === 0) return
      // No count means the same navigation the page already knows about, which
      // keeps a repeat from becoming a second notice.
      notePopupCancelled(host, typeof nav === 'number' ? nav : popups.nav)
      return
    }

    if (kind === 'peerBlocked') {
      // T232 / R35: T231's one report per navigation and site. The page decides
      // how often that is worth saying, exactly as it does for a popup.
      const site = (message as { site?: unknown }).site
      const nav = (message as { nav?: unknown }).nav
      if (typeof site !== 'string' || site.length === 0) return
      notePeerBlock(site, typeof nav === 'number' ? nav : 0)
      return
    }

    if (kind === 'peerAllowed') {
      // T232b: T231's host now answers an allow. This message is the line's only
      // end - a yes clears it, a no leaves it up saying nothing was remembered.
      const site = (message as { site?: unknown }).site
      const ok = (message as { ok?: unknown }).ok
      if (typeof site !== 'string' || site.length === 0) return
      notePeerAllowed(site, ok === true)
      return
    }

    if (kind === 'siteLoadFailed') {
      // T241b: T241's one report per address, naming the address the person
      // asked for and the engine's reason. The page decides how often that is
      // worth saying, exactly as it does for a popup and a block.
      const url = (message as { url?: unknown }).url
      const error = (message as { error?: unknown }).error
      const status = (message as { status?: unknown }).status
      const nav = (message as { nav?: unknown }).nav
      if (typeof url !== 'string' || url.length === 0) return
      noteLoadFailedReport(
        url,
        typeof error === 'string' ? error : '',
        typeof status === 'number' ? status : 0,
        typeof nav === 'number' ? nav : 0,
      )
      return
    }

    if (kind === 'failed') {
      const sentence = (message as { sentence?: unknown }).sentence
      refusePick(typeof sentence === 'string' ? sentence : 'The app could not read the file it chose.')
    }
  }

  /**
   * T05: every frame of the site view as its last report described it, keyed by
   * the frame's URL (the host names the sender). Nothing here is drawn: 06 reads
   * the winner and feeds the room, and this ticket's only surface is the host's
   * one `player:` line.
   */
  const playerFrames = new Map<string, FrameReport>()
  /**
   * T18: which documents belonged to a page this window (or the room) has left.
   * A commit navigates every window, but a report already in flight still names
   * the old page and lands after the clear — 07b measured the guest's old-page
   * report arriving 32 ms after the commit and holding the election for the 5 s
   * expiry. Those tokens are what refuses it; grown, never replaced, so a report
   * crossing two page changes is still refused.
   */
  let pageLeftDocs: ReadonlySet<string> = new Set()
  /** The bridge's `emptied`/`loadstart` messages since the last election (§7.1). */
  let playerEvents: PlayerEvent[] = []
  /** §10.1's winner: one per room, kept until it goes. */
  let elected: PlayerCandidate | null = null
  /**
   * T07: the elected player has not been put on the room's position yet, so
   * nothing it measures or does is the room's news (ADR-029 rule 1). Set by an
   * election change, by a document of the site view completing, and by the
   * `pageCommitted` that makes the site view navigate; cleared by the apply.
   */
  let unaligned = false
  /** When this window started waiting for that apply, for the one late line. */
  let alignWaitingSince: number | null = null
  let alignTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * T242: a replaced player's line is up until that player is back on the room's
   * position - the first report the site sends afterwards is the landing
   * (`ui/notices.ts` holds both of the line's ends).
   */
  let replacedPending = false
  /**
   * §4.1's controllers, as the room last stated them - the `welcome` snapshot,
   * every `members` frame after it, and the `roomState` a transfer sends. ADR-030's
   * one writer decides, but this window also has to: a guest's click on the site's
   * own player is corrected back rather than sent to a room that would refuse it.
   * T245: it is no longer the snapshot this window joined with - a window that
   * kept that belief sent commands the room refused and treated a control it did
   * not have as its own (R33, T240's `Friction:`).
   */
  let controllers: string[] = []
  /** The reason of the last `state`, so a correction re-applies the room under the same name. */
  let playbackReason: PlaybackReason = 'join'
  /** §6.6's set, one per element: the file player has one, a site has ads and a player. */
  const siteEchoes = createSiteEchoes()
  /**
   * T14: §6.3's nudge for the site view — `Player.svelte`'s `held` hold with the
   * elected element behind the bridge. One owner of its `playbackRate`: `apply`
   * sets the rate, and `step` (the deadline and the watch) and `end` (a `state`)
   * are the only restores, all through this one object.
   */
  const siteNudge = createSiteNudge()
  let siteNudgeTimer: ReturnType<typeof setTimeout> | undefined
  let siteNudgeWatch: ReturnType<typeof setInterval> | undefined
  /** `performance.now()` of the last `player: drift` line; null before the first. */
  let driftLineAt: number | null = null

  /** ADR-050: the put-back line's own end, whichever comes first with "the room moved". */
  const PUT_BACK_NOTICE_MS = 30_000
  /**
   * T03 / §4.4: how long "Sam has the room now" stays. Long enough to be read by
   * someone looking at the film, short enough that it is the transient line the
   * milestone says it is - the roster badge is what keeps saying it.
   */
  const AUTHORITY_NOTICE_MS = 6_000

  /** T152: how long a refused `/name`'s reason stays before it goes by itself;
   *  the line can also be dismissed at once (ADR-049's notice store). */
  const NAME_REFUSAL_NOTICE_MS = 8_000

  /**
   * ADR-050: this window's own put-back count for one stray address and one
   * room page. A `pageCommitted` clears it, so a real page change still puts
   * the guest back once; nothing of it crosses the wire.
   */
  let putBackRecord: PutBackRecord = NO_PUT_BACKS

  /**
   * T105 / ADR-048: the top document says where it went, and this window decides
   * what that means. The host already drops a `pageAddress` sent from a player
   * frame, but the page does not trust a frame's word either: a payload that does
   * not say `top === true` is ignored outright, and so is one with no usable
   * address.
   *
   * A controller's new address goes through `stagePage` - the ordinary `setPage`
   * with the preview, its five-second countdown and Cancel (ADR-032) - but the
   * site view is not navigated again, because the site itself is already there.
   * A guest has no page to offer, so its site view is put back on `roomPage`
   * (or hidden in a room with no page), with one line in the bar saying so.
   * ADR-050 bounds that to three tries for one address and then stops.
   */
  function onPageAddress(body: Record<string, unknown>): void {
    if (body.top !== true) return
    if (typeof body.href !== 'string' || body.href.length === 0) return
    const address = canonicalPage(body.href)
    if (address === null) return

    const step = pageFollowStep(
      {
        address,
        roomPage,
        previewPage: pendingPreview === null ? null : pendingPreview.page,
        controller: isController(),
      },
      putBackRecord,
    )
    putBackRecord = step.record
    const putBackOn = roomPage
    if (step.kind === 'ignore') return

    if (step.kind === 'stage') {
      // The site view already shows this address, so only the wire is told.
      if (stagePage(address, false) && dev) console.info(`[page] followed ${address}`)
      return
    }

    // ADR-050: the bound is reached, so this window stays where the site took
    // it and says so once. Nothing more is navigated or logged for the pair.
    if (step.kind === 'stop') {
      if (!step.announce) return
      if (dev) console.info('[page] the site keeps leaving the room - stopped going back')
      notice('putback', 'The site keeps leaving the room, so this window stopped going back.', {
        until: performance.now() + PUT_BACK_NOTICE_MS,
        when: () => roomPage === putBackOn,
      })
      return
    }

    if (dev) console.info(`[page] put back from ${address}`)
    // ADR-048: the room is not asked; the existing restore route takes the site
    // view to the committed page, or hides it when the room has none yet.
    restoreSiteAfterPreview()
    // ADR-049: the put-back line is a notice like the others, and it ends when
    // the room moves - the sentence "the room is on X" is stale the moment the
    // room's page changes - or after 30 s (ADR-050), whichever comes first.
    notice(
      'putback',
      putBackOn === null
        ? 'The room has no page yet, so this window was put back.'
        : `The room is on ${putBackOn}, so this window was put back.`,
      { until: performance.now() + PUT_BACK_NOTICE_MS, when: () => roomPage === putBackOn },
    )
  }

  /**
   * The relay's other half: one frame's report, one reload event, or the top
   * document's address. The host has already refused every kind but those
   * (`RelaySiteEvent`), so this only has to keep the shape honest.
   */
  function onSiteEvent(message: object): void {
    // T105 / ADR-048: a site's own navigation is heard even while the room holds
    // a file. A staged page over a file room has both views up (`media` set,
    // `roomPage` null), and its site view navigates like any other - so this
    // branch comes before T26's gate, not after it.
    const payload = (message as { payload?: unknown }).payload
    if (typeof payload === 'object' && payload !== null) {
      const body = payload as Record<string, unknown>
      if (body.kind === 'pageAddress') {
        onPageAddress(body)
        return
      }
    }

    // T26 / ADR-038: a room with a file has no site view, so nothing the hidden
    // one still says describes what the room plays. A report in flight at the
    // switch must not elect a player, realign it, or write a `player:` line.
    if (media !== null) return
    const source = (message as { source?: unknown }).source
    if (typeof source !== 'string' || source.length === 0) return
    if (typeof payload !== 'object' || payload === null) return

    const body = payload as Record<string, unknown>
    const kind = body.kind
    if (typeof kind !== 'string' || !(PLAYER_MESSAGE_KINDS as readonly string[]).includes(kind)) return

    if (kind === 'playerReport') {
      const seq = typeof body.seq === 'number' ? body.seq : 0
      // T07: a reloaded document's bridge counts from 1 again, so the number
      // alone would call it older news and drop it — 06b measured the election
      // never coming back for exactly that reason. The document token says
      // which bridge sent it.
      const doc = typeof body.doc === 'string' ? body.doc : ''
      const known = playerFrames.get(source)
      if (!reportIsNewer(known, { doc, seq })) return
      // A document this frame has not shown us before is a navigation that
      // completed: it earns the same realignment a replacement does (item 2).
      const newDocument = known !== undefined && known.doc !== doc
      const candidates: FrameCandidate[] = []
      if (Array.isArray(body.candidates)) {
        for (const raw of body.candidates) {
          const candidate = frameCandidate(raw)
          if (candidate !== null) candidates.push(candidate)
        }
      }
      playerFrames.set(source, {
        source,
        href: typeof body.href === 'string' && body.href.length > 0 ? body.href : source,
        doc,
        seq,
        candidates,
        receivedAt: Date.now(),
      })
      const step = followSite(electPlayer(), newDocument)
      if (!step.report) return
      // T242: a report may go out only once the page is on the room's position
      // again, so this is the replaced player's realign landing.
      replacedPending = false
      // The same report also carries the elected element's playhead, which is
      // §5's `report` (T06 item 2) when this frame holds the winner.
      reportFromSite(source, candidates)
      return
    }

    if (body.kind === 'playerEvent') {
      const id = body.id
      const event = body.event
      if (typeof id !== 'number') return

      // T145: a play the page refused, and the one more try that refusal earns.
      // Neither is a room event - nothing played, so nothing is sent anywhere -
      // and the retry is the bridge's own, so no `player: applied` line names it.
      // These two lines are that record in the host's log (the measuring build
      // forwards this page's console: `page: [player] refused ...`).
      if (event === 'refused' || event === 'retry') {
        if (dev) {
          console.info(event === 'refused'
            ? `[player] refused id=${id} name=${typeof body.name === 'string' ? body.name : '(none)'}`
            : `[player] retry id=${id} why=${typeof body.why === 'string' ? body.why : '(none)'}`)
        }
        return
      }

      if (event === 'emptied' || event === 'loadstart') {
        playerEvents.push({ source, id, event, t: typeof body.t === 'number' ? body.t : 0 })
        followSite(electPlayer())
        return
      }

      if (event === 'applied') {
        // T06 item 4: one line per command the bridge carried out, written by
        // the host in both builds exactly as the election line is.
        postToHost({
          kind: 'playerApplied',
          reason: typeof body.reason === 'string' ? body.reason : '(none)',
          target: typeof body.target === 'number' ? body.target : 0,
          from: typeof body.from === 'number' ? body.from : 0,
        })
        return
      }

      const playbackEvent = event === 'play' || event === 'pause' || event === 'seeked' ? event : null
      if (playbackEvent === null) return
      // T07: until the elected player has been put on the room's position it is
      // not a follower, so what it does on its own is not the room's news - and
      // a just-loaded page playing from 0 must not become a seek to 0.
      if (unaligned) return
      const action: PlayerActionEvent = {
        source,
        id,
        event: playbackEvent,
        t: typeof body.t === 'number' ? body.t : 0,
        wasPlaying: body.wasPlaying === true,
        // T15: the bridge says whether its own write caused this, so §6.6's
        // decision does not lean on a report that may be half a second old.
        caused: body.caused === true,
        // T17: and whether the element was already out of the document, which
        // is the only thing that separates a removal's pause from a person's.
        detached: body.detached === true,
      }
      // §6.6 and ADR-030: ours is dropped, the controller's is a command, and a
      // guest's is corrected back rather than sent to a room that would refuse.
      const decision = decidePageEvent(action, elected, siteEchoes, performance.now(), isController())
      if (decision.kind === 'send') {
        sendCommand(decision.command)
        return
      }
      if (decision.kind === 'correct' && playback !== null) {
        // T240 / R33: this is the refusal a member actually meets - the press
        // moved their own picture and the room did not move with it. The reason
        // is drawn before the put-back, so the line is up while it lands.
        sayRefused()
        postToSite(
          planFromState(playback, revision, playbackReason, elected, authorityClock(), myOffset),
        )
      }
    }
  }

  /** One reported `<video>`, or null for anything that is not one. */
  function frameCandidate(raw: unknown): FrameCandidate | null {
    if (typeof raw !== 'object' || raw === null) return null
    const candidate = raw as Record<string, unknown>
    if (typeof candidate.id !== 'number' || typeof candidate.w !== 'number'
      || typeof candidate.h !== 'number' || typeof candidate.readyState !== 'number') return null
    return {
      id: candidate.id,
      w: candidate.w,
      h: candidate.h,
      readyState: candidate.readyState,
      hasSrc: candidate.hasSrc === true,
      playing: candidate.playing === true,
      duration: typeof candidate.duration === 'number' ? candidate.duration : 0,
      t: typeof candidate.t === 'number' ? candidate.t : 0,
      // T06: §5's `report` fields, measured by the bridge on the element itself.
      paused: candidate.paused === true,
      buffered: typeof candidate.buffered === 'number' ? candidate.buffered : 0,
      rate: typeof candidate.rate === 'number' ? candidate.rate : 1,
    }
  }

  /**
   * §10.1, once per report: score every frame's candidates and keep the winner.
   * Only a change is sent anywhere — the host writes one `player:` line per
   * election, and 06 is the first reader of the value that line names. The
   * reason comes back because T07 treats a change as "unaligned".
   */
  function electPlayer(): PlayerReason | null {
    const merged = mergeReports(playerFrames.values(), Date.now(), pageLeftDocs)
    // T157, ADR-051: a YouTube room page is played by the app's own embed, whose
    // top document reports the IFrame player. The nested youtube.com frame's own
    // `<video>` is not the driver, so for that page only the embed is eligible.
    const candidates = media === null && roomPage !== null && youtubeVideoId(roomPage) !== null
      ? merged.filter((one) => isYouTubeEmbedAddress(one.source))
      : merged
    const result = elect(
      elected,
      candidates,
      playerEvents,
      pageLeftDocs,
    )
    playerEvents = []
    // Kept even when nothing changed: the winner is the element as its latest
    // report describes it, and a reload can only be `replaced` if the snapshot
    // we hold knows the element was playing (05b measured the placeholder).
    elected = result.elected
    if (result.reason === null) return null
    postToHost({
      kind: 'playerElected',
      reason: result.reason,
      frame: result.elected === null
        ? null
        : {
            href: result.elected.href,
            w: result.elected.w,
            h: result.elected.h,
            duration: result.elected.duration,
          },
    })
    return result.reason
  }

  /**
   * T07: take one step of the follower rule, with this window's own room view
   * filled in. The apply goes out with its echoes recorded first (§6.6), and no
   * report follows until the page is on the room's position — the page's own
   * `currentTime` is never sent while it is unaligned (ADR-029 rule 1).
   */
  function followSite(reason: PlayerReason | null, newDocument = false): FollowerStep {
    const step = followerStep({
      reason,
      newDocument,
      previewPending: pendingPreview !== null,
      unaligned,
      playback,
      revision,
      stateReason: playbackReason,
      elected,
      nowMs: authorityClock(),
      // T230 / §6.7: a newly elected or newly navigated player is put on **this
      // member's** position, not the room's, so an offset survives a mirror
      // switch instead of being undone by the first realign.
      memberOffset: myOffset,
    })
    if (step.unaligned && !unaligned) startAlignWatch()
    if (!step.unaligned) stopAlignWatch()
    unaligned = step.unaligned
    if (step.realign !== null) {
      // T242 / §14: a replaced player is put back on the room's position
      // silently otherwise (T238 row 7), so the line goes up while the write is
      // in flight and comes down when that report lands, or at its own stretch.
      if (replacedPlayer(reason)) {
        replacedPending = true
        notices = raiseNotice(notices, reconnectNotice(performance.now(), () => replacedPending))
      }
      postToSite(step.realign)
    }
    return step
  }

  /**
   * The one line T07 allows when the page has not caught up: it is said only
   * once per wait, and only after the room's own tolerance has passed, so a
   * reload that realigns in half a second says nothing at all.
   */
  function startAlignWatch(): void {
    if (alignTimer !== undefined) clearTimeout(alignTimer)
    const startedAt = performance.now()
    alignWaitingSince = startedAt
    alignTimer = setTimeout(() => {
      alignTimer = undefined
      if (!unaligned || alignWaitingSince !== startedAt) return
      if (!alignmentOverdue(startedAt, performance.now())) return
      // T149 / ADR-049: the line ends when the picture aligns, so the notice's
      // own condition is the wait itself rather than a second timer.
      notice('align', ALIGN_LATE_SENTENCE, { when: () => unaligned })
    }, ALIGN_TOLERANCE_MS)
  }

  function stopAlignWatch(): void {
    if (alignTimer !== undefined) clearTimeout(alignTimer)
    alignTimer = undefined
    alignWaitingSince = null
  }

  /**
   * T240 / R33 / §14: a press the room will not take says why, in the notice slot
   * and with the controller's name. Two ways a member learns "not you" meet here:
   * the room's own `not_controller` frame, and - far more often - §6.6's local
   * correction of a guest's press on the site's player, which is never sent to a
   * room that would refuse it. `refusalNotice` decides that one press is one
   * line, so the second refusal of the same gesture adds nothing.
   */
  function sayRefused(): void {
    const now = performance.now()
    const line = refusalNotice(refusalSaidAt, controllerName(), now)
    if (line === null) return
    refusalSaidAt = now
    notices = raiseNotice(notices, line)
  }

  /** Whether this window is one the room will listen to (ADR-024, ADR-030). */
  function isController(): boolean {
    return selfId !== null && controllers.includes(selfId)
  }

  /**
   * T240 / §14: the person who can change the film, as the room stated its
   * controllers, or `null` when this window cannot read one - the sentence then
   * falls back to the generic words rather than inventing a name. The first id in
   * the room's own order is the one named: the room lists whoever holds control,
   * and a window that was handed control is named there too.
   */
  function controllerName(): string | null {
    for (const id of controllers) {
      const member = members.find((entry) => entry.id === id)
      if (member !== undefined) return member.displayName
    }
    return null
  }

  /**
   * T14 item 3: a rate write is a page message and nothing else. It records no
   * §6.6 entry and spends none, so a play or seek in flight keeps the entry it
   * is owed, and it is never posted through `postToSite`, which clears them.
   */
  function postRateCommands(commands: readonly PlayerPageCommand[]): void {
    for (const command of commands) postToHost({ kind: 'siteCommand', payload: command })
  }

  /** The one clearer: a hold and its two timers end together, or not at all. */
  function stopSiteNudge(): void {
    if (siteNudgeTimer !== undefined) clearTimeout(siteNudgeTimer)
    siteNudgeTimer = undefined
    if (siteNudgeWatch !== undefined) clearInterval(siteNudgeWatch)
    siteNudgeWatch = undefined
  }

  /**
   * T21: how old the elected element's numbers are, in millis. `elected` is the
   * snapshot of its last report, not a fresh look - a site reports at most once a
   * second - so a gap compared against `expected` at a later tick charges the
   * reading's own age to the drift. 09b measured it: a 1.151 s lead read as about
   * 0.2 s, the rate went back to 1 four seconds in, again every five seconds for
   * 100 s.
   */
  function electedReadingAgeMs(): number {
    if (elected === null) return 0
    const known = playerFrames.get(elected.source)
    return known === undefined ? 0 : Math.max(0, Date.now() - known.receivedAt)
  }

  /**
   * §6.3's nudge, on the elected site player only (T14). The deadline is the
   * hold's own `untilAuthorityMs` — the frame's number, or the older hold's when
   * a frame held nothing — on this window's clock. The watch is the file
   * player's: a sleeping window throttles timers, so a late tick still ends the
   * hold rather than leaving 1.05 behind. With no element elected nothing is
   * held and nothing is written.
   */
  function applySiteNudge(frame: NudgeFrame): void {
    // ADR-032: a window with its own preview up is not a follower, so the room's
    // ladder is not applied to a film that is not the room's.
    if (pendingPreview !== null) return
    const now = authorityClock()
    stopSiteNudge()
    postRateCommands(siteNudge.apply(frame.rate, frame.untilAuthorityMs, elected, now))
    const live = siteNudge.current()
    if (live === null) return
    siteNudgeTimer = setTimeout(() => {
      siteNudgeTimer = undefined
      postRateCommands(siteNudge.step(elected, playback, authorityClock(), electedReadingAgeMs()))
      if (siteNudge.current() === null) stopSiteNudge()
    }, Math.max(0, live.hold.untilAuthorityMs - now))
    siteNudgeWatch = setInterval(() => {
      if (siteNudge.current() === null) {
        stopSiteNudge()
        return
      }
      postRateCommands(siteNudge.step(elected, playback, authorityClock(), electedReadingAgeMs()))
      if (siteNudge.current() === null) stopSiteNudge()
    }, NUDGE_WATCH_MS)
  }

  /** The room moved the playhead: §6.3's last rule restores the rate with it. */
  function endSiteNudge(): void {
    postRateCommands(siteNudge.end())
    stopSiteNudge()
  }

  /**
   * T06 item 3's rule, in the one place it can be kept: record every event the
   * command will cause **before** it is posted, then post it. The bridge cannot
   * be touched before the message arrives, so the entry is in the set before
   * the write it describes (§6.6).
   */
  function postToSite(plan: PagePlan | null): void {
    // The room is putting the page on its position — a pause, a seek or a snap —
    // so §6.3's hold ends with it, before the plan can move the playhead (T14).
    endSiteNudge()
    // T179: `postToHost` is the one router - the window host's bridge in the app's
    // window, the embed's own API in a browser - so the echo entries are recorded
    // for both, before the write they describe.
    if (plan === null) return
    const target = { source: plan.command.source, id: plan.command.id }
    // T15: this command supersedes whatever the element still owes, so a hold's
    // predicted `play` is dropped here rather than left to swallow a person's
    // next one inside the echo window.
    siteEchoes.clear(target)
    siteEchoes.expect(target, echoEntries(plan, performance.now()))
    postToHost({ kind: 'siteCommand', payload: plan.command })
  }

  /**
   * T06 item 1: the `state` frame's play / pause / seek, posted to the elected
   * element only. A website room is the only one with a site view to drive, and
   * a preview is not a follower yet (ADR-032 as amended) — the same two rules
   * `Player` keeps for the file.
   */
  function driveSite(frame: { playback: Playback; revision: number; reason: PlaybackReason }): void {
    if (roomPage === null || pendingPreview !== null) return
    // T230 / §4.5: the `state` carries the **room's** position; this member's
    // copy belongs this member's offset along it, so the same frame lands two
    // differently-edited copies in the same place in the film.
    postToSite(
      planFromState(frame.playback, frame.revision, frame.reason, elected, authorityClock(), myOffset),
    )
  }

  /**
   * T06 item 2: the elected element's own numbers become §5's `report`, and one
   * `player: drift` line a second goes to the host beside it. The room's ladder
   * is the only corrector; nothing here decides a correction. A paused room gets
   * reports too: §6.3's paused row (snap directly) can only act on a measurement.
   */
  function reportFromSite(source: string, candidates: readonly FrameCandidate[]): void {
    const winner = elected
    if (winner === null || winner.source !== source) return
    if (playback === null || pendingPreview !== null) return
    const candidate = candidates.find((one) => one.id === winner.id)
    if (candidate === undefined) return
    const reading = {
      t: candidate.t,
      paused: candidate.paused === true,
      readyState: candidate.readyState,
      buffered: candidate.buffered ?? 0,
      rate: candidate.rate ?? 1,
    }
    const duration =
      Number.isFinite(candidate.duration) && candidate.duration > 0 ? candidate.duration : undefined
    sendCommand(reportFromPlayer(reading, {
      duration,
      origin: location.origin,
      rtt: estimate.rtt,
    }))
    // §6.5 step 3, the site view's half: the element is on the gate's target and
    // can play it, so this window answers the room — once per gate, however many
    // reports follow (a second ack is harmless, but one is enough). The reading
    // must be at the target as well as ready: a report from before the seek is
    // an answer about the wrong frame.
    if (
      gateTarget !== null &&
      gateAckedSeq !== gateSeq &&
      reading.readyState >= GATE_READY_STATE &&
      Math.abs(reading.t - gateTarget) <= SEEK_SKIP_SECONDS
    ) {
      gateAckedSeq = gateSeq
      sendCommand({ type: 'readyAck' })
    }
    const now = performance.now()
    if (!driftLogDue(driftLineAt, now)) return
    driftLineAt = now
    const drift = driftFromPlayer(
      reading,
      playback,
      authorityClock(),
      { timelineOffset: myOffset },
      duration,
    )
    postToHost({
      kind: 'playerDrift',
      expected: drift.expected,
      actual: drift.actual,
      deltaMs: drift.deltaMs,
    })
  }

  /**
   * The second check (§7.2): the owner's own page loads the file and waits for
   * `loadedmetadata`. Only a duration above zero means the room may have it,
   * and that duration is the one written to the room — measured once, here.
   */
  async function measureAndRegister(path: string, url: string): Promise<void> {
    const outcome = await measureFile(url)
    postToHost({ kind: 'probeDone' })
    if (path !== pickedPath) return

    if (outcome.kind !== 'ok') {
      refusePick(loadRefusal(path, outcome.kind))
      return
    }
    if (socket === null || selfId === null) {
      refusePick(`${mediaTitle(path)} was measured, but this window is not in the room.`)
      return
    }

    const frame: SetMediaFrame = {
      type: 'setMedia',
      id: crypto.randomUUID(),
      title: mediaTitle(path),
      duration: outcome.duration,
      path,
      epoch,
    }
    socket.send(JSON.stringify(frame))
    picking = false
    pickedPath = null
    pickNotice = {
      kind: 'ok',
      text: `Picked ${mediaTitle(path)} — this window measured ${outcome.duration.toFixed(1)} s.`,
    }
  }

  type Measurement = { kind: 'ok'; duration: number } | { kind: LoadRefusal }

  /** One throwaway `<video>`: metadata only, never played, and always cleaned up. */
  function measureFile(url: string): Promise<Measurement> {
    return new Promise((settle) => {
      const video = document.createElement('video')
      video.preload = 'metadata'
      video.muted = true

      let done = false
      const finish = (outcome: Measurement): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        video.removeAttribute('src')
        video.load()
        settle(outcome)
      }

      const timer = setTimeout(() => finish({ kind: 'timeout' }), MEASURE_TIMEOUT_MS)
      video.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          finish({ kind: 'ok', duration: video.duration })
        } else {
          finish({ kind: 'no-duration' })
        }
      })
      video.addEventListener('error', () => finish({ kind: 'error' }))
      video.src = url
    })
  }

  function submitJoin(event: SubmitEvent): void {
    event.preventDefault()
    // T183 / R57: the box reads either shape through one parser, so the plain
    // address joins the same way the app form does. A shape it cannot read is
    // the box's one unreadable-link sentence, unchanged (ticket 177's wording).
    const reading = readJoinLink(joinText)
    if (reading.kind === 'refused') {
      sentence = reading.sentence
      return
    }
    const target = reading.target
    // T183 / R57, the ticket's first trap: an address that names this window's
    // **own** room is an entry, not a second connection. The room is live from
    // the sidecar's boot and this page already holds the owner's seat, so
    // dialling it again would close that seat - which §14 reads as the owner
    // leaving, and the room would end under the person who asked to enter it.
    // Both facts the address carries are checked: the room's own port (an
    // address on any other port is another copy's room, and goes to `connect`
    // below - or says nothing answered) and the code (ADR-044: a wrong one is
    // refused in the room's own words, the same sentence its `bad_room` frame
    // would have produced).
    if (inOwnRoom && selfId !== null && payload !== null && target.port === payload.localPort) {
      if (target.code === payload.roomCode) {
        endedNotice = false
        sentence = null
        enterRoom()
        return
      }
      sentence = ERROR_SENTENCES.bad_room
      return
    }
    enteredRoom = true
    // T98: joining another room is leaving the line about the one that ended.
    endedNotice = false
    // T64: a page with no start state of its own is a guest's, and `/discovery`
    // answers only loopback now (`app.ts`). The room it just joined is what it
    // shows; the start screen's discovery fields stay empty because this window
    // has no answer of its own to put there.
    if (payload === null) {
      fromLink = true
      payload = joinedFrom({ code: target.code, port: target.port })
    }
    connect(target.host, target.port, target.code)
  }

  /**
   * T64: the start screen of a window that joined from a link - the room's code
   * and nothing else. `inOwnRoom` is false for such a window, so none of
   * `result`, `invite` or `status` is ever read; they are here because
   * `StartPayload` is the one shape the screen renders.
   */
  function joinedFrom(target: { code: string; port: number }): StartPayload {
    return {
      status: 'ready',
      roomCode: target.code,
      lanIp: null,
      localPort: target.port,
      result: null,
      invite: null,
    }
  }

  /**
   * T03b / T95b / T105: the one send every route uses - Enter in the address bar,
   * the Paste button, and (ADR-048) a controller's site navigating itself.
   * `setPageFrame` is the whole decision — a blank field or an unusable address
   * yields no frame, so nothing leaves this window (the authority would otherwise
   * drop it silently, ticket 03).
   *
   * `moveView` is true for the bar, whose window has to show the page it just
   * asked for, and false for a site that has already navigated: there the
   * ordinary `setPage` is the preview, and navigating again would reload the page
   * the site just loaded — the visible revert ADR-032 exists to avoid.
   *
   * Returns whether the frame left, so the route that logged "followed" only
   * says so when the room really heard it.
   */
  function stagePage(address: string, moveView: boolean): boolean {
    const frame = setPageFrame(address, epoch)
    if (frame === null) {
      pageNotice = 'That is not a web address — paste a page link like example.com/watch.'
      if (dev) console.info(`[page] refused as unusable: ${address.trim()}`)
      return false
    }
    if (socket === null || selfId === null) {
      pageNotice = 'This window is not in the room, so the address was not sent.'
      return false
    }

    socket.send(JSON.stringify(frame))
    pageNotice = null
    // T03c item 1: this window shows the new page at once — the preview — while
    // everyone else keeps the old one until `pageCommitted` (ADR-032). It starts
    // at the instant the frame leaves, because that is when the authority's
    // window starts too.
    pendingPreview = { page: frame.page, epoch, sentAt: Date.now() }
    if (moveView) moveSiteView(frame.page)
    // T03b's live check reads this line's absence for a bad address, so the
    // success is as explicit as the refusal above.
    if (dev) console.info(`[page] setPage ${frame.page}`)
    return true
  }

  /** T03b: the bar's field, sent by the one path; blank sends nothing at all. */
  function sendPage(address: string): void {
    if (address.trim().length === 0) {
      pageNotice = null
      return
    }
    stagePage(address, true)
  }

  /** T03b: Enter in the address bar — the field's own text, sent by the one path. */
  function submitPage(event: SubmitEvent): void {
    event.preventDefault()
    sendPage(pageDraft)
  }

  /**
   * T18: every document the site view is holding right now belongs to the page
   * it is leaving, so a report still in flight from one of them is not the new
   * page's candidate (a document's identity is never reused). Grown rather than
   * replaced: a report that crosses two page changes is still refused.
   */
  function notePageLeft(left: ReadonlySet<string> = documentsLeft(playerFrames.values())): void {
    pageLeftDocs = new Set([...pageLeftDocs, ...left])
  }

  /**
   * T03c: the only way the site view ever moves (ADR-038) — a `siteCommand` the
   * host performs itself. Nothing outside this window hears of it, which is what
   * makes the preview a preview: a guest's site view is not moved until the
   * authority's `pageCommitted` reaches it.
   */
  function moveSiteView(page: string): void {
    // T14: a new document is a new element at rate 1; the hold on the old one
    // ends here so its deadline cannot fire into the page that replaced it.
    endSiteNudge()
    // T18: a preview and a Cancel move the site view no less than a commit does,
    // so the documents held here are the page being left in every case.
    notePageLeft()
    // ADR-051, T156b: a YouTube page's picture is the app's own embed, while
    // the room's page and the address bar stay the one watch form. Every other
    // page is loaded exactly as it is.
    const address = siteViewAddress(page, location.origin)
    postToHost({ kind: 'siteCommand', payload: { kind: 'navigate', url: address } })
    if (dev) console.info(`[page] site view -> ${address}`)
  }

  /**
   * T26 / ADR-038's other half: with no page there is no site view. The room
   * holds a file, so the host hides the pane and the app view fills the window
   * exactly as in M1. Everything this window held about the site goes with it:
   * the documents the hidden view still holds are the page the room has left, so
   * a report in flight from one of them is refused (T18); the elected player,
   * its events and its rate hold belong to that page, not to the file; and an
   * alignment this window was waiting for can never arrive, so it is dropped
   * rather than said about a player that no longer matters.
   */
  function hideSiteView(): void {
    endSiteNudge()
    notePageLeft()
    playerFrames.clear()
    playerEvents = []
    elected = null
    unaligned = false
    stopAlignWatch()
    // ADR-038 keeps the host the only owner of the layout, so this is a
    // window-internal command: nothing crosses the wire (§5 has no such frame).
    postToHost(HIDE_SITE_MESSAGE)
    if (dev) console.info('[page] site view hidden')
  }

  /**
   * T27 / ADR-032's amendment: both ways a preview ends without a commit land
   * here. Cancel and a refused `setPage` leave the room exactly where it was, so
   * the site view goes back to the committed page — or, in a room whose page was
   * never set, T26's hide path takes the pane away and the app view fills the
   * window as in M1. The preview's own address is never what is left showing.
   */
  function restoreSiteAfterPreview(): void {
    const side = siteAfterPreview(roomPage)
    if (side.kind === 'show') moveSiteView(side.page)
    else hideSiteView()
    // T241b: the site view is being taken off the address that failed - back to
    // the room's page, or away for a file - so the line about it goes. The room's
    // page does not change here, which is why the tick alone cannot see this.
    const next = pageLoaded(loadFailed, side.kind === 'show' ? side.page : null)
    if (next !== loadFailed) loadFailed = next
  }

  /**
   * R29's countdown, in whole seconds, from this window's own clock. It is a
   * label and not the window: the pending preview ends on `pageCommitted`, on a
   * Cancel or on a refusal, never on this number reaching zero — the authority
   * owns the five seconds (ADR-032), and a client timer that decided would be a
   * second authority.
   */
  const previewSeconds = $derived.by(() => {
    void previewTick
    const pending = pendingPreview
    if (pending === null) return 0
    return Math.max(0, Math.ceil((pending.sentAt + PAGE_STAGE_MS - Date.now()) / 1000))
  })

  // R29: the countdown has to move. It runs only while a preview is up, so a
  // window with none has exactly the timers it had before.
  $effect(() => {
    if (pendingPreview === null) return
    const beat = setInterval(() => (previewTick += 1), 250)
    return () => clearInterval(beat)
  })

  /**
   * R29's Cancel: §5's `cancelPage` with this window's epoch, the site view back
   * on the room's committed page, and the countdown gone. That is the whole of
   * it on the wire — "nobody else ever hears of it" (§5), so no chat line, no
   * notice and no toast for the other windows.
   */
  function cancelPreview(): void {
    const pending = pendingPreview
    if (pending === null) return
    pendingPreview = null
    if (socket !== null && selfId !== null) {
      socket.send(JSON.stringify({ type: 'cancelPage', epoch: pending.epoch }))
    }
    // A room that had no page yet has nothing to go back to, so the preview's
    // navigation is undone by T26's hide rather than a second address (T27).
    restoreSiteAfterPreview()
    if (dev) console.info(`[page] cancel ${pending.page}`)
  }

  /**
   * T04b: one popup the host refused. The page decides how often it says so;
   * the host only reports the fact. A repeat from the same host on the same
   * navigation comes back as the same state object, so the line and its timer
   * are left exactly where they are and nothing flickers.
   */
  function notePopupCancelled(host: string, nav: number): void {
    const next = notePopup(popups, { host, nav }, Date.now())
    if (next === popups) return
    popups = next
    armPopupTimer()
    if (dev) console.info(`[popup] cancelled host=${host} nav=${nav}`)
  }

  /** The line clearing itself: nothing else dismisses it, and nothing re-shows it for the same page. */
  function onPopupExpired(): void {
    popupTimer = undefined
    const next = expirePopup(popups, Date.now())
    if (next !== popups) popups = next
    // A clock that disagreed with the timer gets one more wait rather than a spin.
    if (popups.notice !== null) armPopupTimer()
  }

  function armPopupTimer(): void {
    if (popupTimer !== undefined) clearTimeout(popupTimer)
    popupTimer = setTimeout(onPopupExpired, POPUP_NOTICE_MS)
  }

  function stopPopupTimer(): void {
    if (popupTimer !== undefined) clearTimeout(popupTimer)
    popupTimer = undefined
  }

  /**
   * T232 / R35: one site the host blocked, recorded in the bar's notice slot.
   * The same site in the same run comes back as the same state object, so a page
   * that retries three times - and the host's own repeat across a reload - is
   * still one line.
   */
  function notePeerBlock(site: string, nav: number): void {
    const next = notePeerBlocked(peer, { site, nav }, Date.now())
    if (next === peer) return
    peer = next
    if (dev) console.info(`[peer] blocked site=${site} nav=${nav}`)
  }

  /**
   * ADR-031's one switch: 231's allow message, and the line waits for the host
   * rather than claiming the site is allowed. T232b made that wait answerable:
   * the host's `{kind:'peerAllowed',site,ok}` ends the line, so the press only
   * starts it. The reload the person makes next is still what shows the site
   * playing; `peer-allow.txt` keeps the answer for every window of this copy.
   */
  function allowPeerSite(): void {
    const line = peer.line
    if (line === null || line.phase === 'allowing') return
    postToHost({ kind: 'peerAllow', site: line.site })
    peer = peerAllowAsked(peer, Date.now())
    if (dev) console.info(`[peer] allow site=${line.site}`)
  }

  /**
   * T232b: the host's word about an allow, which is now the only thing that ends
   * the line - a yes clears it, a no makes it say the site was not remembered.
   */
  function notePeerAllowed(site: string, ok: boolean): void {
    const next = peerAllowAnswered(peer, { site, ok }, Date.now())
    if (next === peer) return
    peer = next
    if (dev) console.info(`[peer] allowed site=${site} ok=${ok}`)
  }

  /** The switch's one word per phase: it never claims more than the host said. */
  function peerButtonLabel(phase: PeerLinePhase): string {
    if (phase === 'allowing') return 'Allowing…'
    if (phase === 'refused') return 'Try again'
    if (phase === 'waiting') return 'Ask again'
    return 'Allow this site'
  }

  /**
   * T241b / §14: one failed load, recorded in the bar's notice slot. `roomPage`
   * is what the line is raised against - the page the site view was on before the
   * address that failed - so the commit of that address is not mistaken for a
   * page that loaded (the end rule is `ui/notices.ts`). The same address again
   * comes back as the same state object and leaves the line exactly where it is.
   */
  function noteLoadFailedReport(url: string, error: string, status: number, nav: number): void {
    const next = noteLoadFailed(loadFailed, { url, error, status, nav }, roomPage)
    if (next === loadFailed) return
    loadFailed = next
    if (dev) console.info(`[page] load failed url=${url} error=${error} status=${status}`)
  }

  /**
   * T241b: the line's end. A page the room moves to that is neither the address
   * that failed nor the one it was raised against is a page that loaded, so the
   * line goes and the error it named is no longer what the site view shows. A
   * room that went to a file has no site view left, so that clears it too.
   */
  $effect(() => {
    const page = roomPage
    const line = loadFailed.line
    if (line !== null && page !== line.url && page !== line.page) {
      loadFailed = settleLoadFailure(loadFailed, page)
    }
  })

  /** T241's way out: the host opens the address in the person's own browser and
   *  nothing else changes - the site view, the room and this line all stay. */
  function openFailedLoadInBrowser(): void {
    const line = loadFailed.line
    if (line === null) return
    postToHost({ kind: 'openInBrowser', url: line.url })
    if (dev) console.info(`[page] open in browser url=${line.url}`)
  }

  // T232b: the wait's end is the claim's end, not the line's. After it the line
  // says the window has not answered yet and stays until that answer arrives.
  $effect(() => {
    const line = peer.line
    if (line === null || line.phase !== 'allowing') return
    const wait = Math.max(0, line.at + PEER_ALLOW_WAIT_MS - Date.now())
    const timer = setTimeout(() => (peer = settlePeerLine(peer, Date.now())), wait)
    return () => clearTimeout(timer)
  })

  /**
   * T03b / T95b: the visible Paste button. WebView2's own clipboard grant does
   * the reading (the host allows `ClipboardRead` for this one view), and Ctrl+V
   * and the right-click menu are the engine's, so neither passes through here.
   * T95b: the press does the whole job - fills the field and sends it down
   * `sendPage`, the same path Enter takes - so there is nothing left to press.
   * A refused or empty read sends nothing and leaves the field focused, where
   * Ctrl+V belongs; a stale address is never sent in its place.
   */
  async function pasteAddress(): Promise<void> {
    pageNotice = null
    const result = await readTextFromClipboard()
    if (result.text === null) {
      // T177 / R51: the guard's own sentence, and it names the browser - a guest
      // has no window host here, so blaming "this window" was never true.
      pageNotice = result.notice
      addressInput?.focus()
      return
    }
    const text = result.text
    if (text.trim().length === 0) {
      pageNotice = 'The clipboard has nothing to paste.'
      addressInput?.focus()
      return
    }
    pageDraft = text.trim()
    sendPage(pageDraft)
  }

  /**
   * T152 / R43: `/name Ada` in the box is the rename, carrying the same frame
   * the roster's form used to send - never a chat line, never a keystroke into
   * the site (R19). A refused command says why as a notice and leaves the typed
   * line where it is, so it is edited rather than retyped.
   */
  function submitChat(event: SubmitEvent): void {
    event.preventDefault()
    if (socket === null || selfId === null) return
    const text = chatDraft
    if (text.length === 0) return

    const command = parseChatCommand(text)
    if (command.kind === 'rename') {
      socket.send(JSON.stringify({ type: 'rename', name: command.name }))
      // T148: the identity record keeps the name beside the id, so a second load
      // of this profile greets the room as the same person, not a blank one.
      rememberMemberName(normalizeName(command.name))
      chatDraft = ''
      return
    }
    if (command.kind === 'rejected') {
      notice('name', command.reason, { until: performance.now() + NAME_REFUSAL_NOTICE_MS })
      return
    }

    // The only way a line reaches the panel is this gate and the broadcast that
    // comes back (T4). The page never appends its own copy first.
    socket.send(JSON.stringify({ type: 'chat', text }))
    chatDraft = ''
  }

  /** `hh:mm:ss.mmm`, for the overlay's two clocks: the sign of an offset is easier to read than argue. */
  function clock(ms: number): string {
    const date = new Date(ms)
    const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  }

  /**
   * ADR-049 / §4.6: a message's own time, `hh:mm`, from the authority's `ts` -
   * everyone reads the same number, whatever their own clock says. Not
   * `formatClock`, which draws a *picture's* position (mm:ss from zero).
   */
  function timeOfDay(ts: number): string {
    const date = new Date(ts)
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  async function refresh(): Promise<void> {
    clearTimeout(timer)
    try {
      const response = await fetch('/discovery', { cache: 'no-store' })
      if (!response.ok) throw new Error(`discovery answered ${response.status}`)
      payload = (await response.json()) as StartPayload
      unreachable = false
      if (!enteredRoom) {
        // The window loads this page from 127.0.0.1, so its own connection is
        // the local one, and the owner seat is settled on it (socket.ts).
        enteredRoom = true
        connect(location.hostname, Number(location.port), payload.roomCode)
      }
      if (payload.status === 'pending') timer = setTimeout(() => void refresh(), 750)
    } catch {
      unreachable = true
    }
  }

  async function retry(): Promise<void> {
    try {
      await fetch('/discovery/retry', { method: 'POST' })
    } finally {
      await refresh()
    }
  }

  /**
   * T185 / R51 as amended, ADR-056: the one Invite press. The clipboard module
   * owns the decision - no `navigator.clipboard` on a plain `http://` page, or a
   * write the browser refuses, is a refusal - and only a resolved write sets the
   * copied state, which the button shows for a moment and then drops. A refusal
   * names the address on screen instead of claiming a copy that did not happen.
   */
  async function copy(text: string): Promise<void> {
    const result = await copyTextToClipboard(text)
    copied = result.copied
    copyNotice = result.notice
    if (result.copied) {
      setTimeout(() => {
        copied = false
      }, 1500)
    }
  }

  onMount(() => {
    // T177 / R56: the sidecar's plain line is for a browser that could not run
    // this bundle. The bundle has run, so the page takes the line away.
    document.getElementById(BOOT_SENTENCE_ID)?.remove()
    // T99 / ADR-047: the host's dock is an attribute on the root element, and it
    // arrives after this page's first paint, so the page watches it rather than
    // reading it once. A document with no attribute (a browser, a test) has no
    // panel and owns its own picture-and-chat layout.
    const root = document.documentElement
    const readPanel = (): void => {
      panel = root.dataset.panel ?? null
    }
    readPanel()
    const panelWatch = new MutationObserver(readPanel)
    panelWatch.observe(root, { attributes: true, attributeFilter: ['data-panel'] })

    // R26's no-typing path: `?join=<encoded link>` is parsed before the first
    // discovery answer can claim this window's own room. T64: the invite link's
    // own form (`/join?c=<code>`) carries the room in this window's address, so
    // the same parser reads it from there - either way the code in the link is
    // the room. A window with a link never asks `/discovery`, which now answers
    // only loopback (`app.ts`); a guest is not loopback.
    const params = new URLSearchParams(location.search)
    const pasted = params.get('join')
    if (pasted !== null) joinText = pasted
    const target = pasted !== null
      ? parseJoinLink(pasted)
      : params.has('c')
        ? parseJoinLink(location.href)
        : null

    // T176 / R52: a browser guest whose reload has no code in its address is
    // still in the room by its `wp_key` cookie, and the page the sidecar served
    // it carries the code (the tag `app.ts` writes). `/discovery` is the last
    // source, not the first: it answers loopback only, and asking it here is
    // what drew the "room process is not answering" fault at a live room.
    const served = target === null
      ? servedRoomCode(document.querySelector(`meta[name="${ROOM_CODE_META}"]`)?.getAttribute('content'))
      : null

    if (pasted !== null && target === null) sentence = UNREADABLE_LINK

    if (target !== null) {
      fromLink = true
      enteredRoom = true
      payload = joinedFrom({ code: target.code, port: target.port })
      // T01 / ADR-061: `?join=` is only ever written by the window host, so a
      // page carrying it is served by **this** window's sidecar and the room is
      // another app's. The socket goes to the page's own origin and names the
      // room the invite holds; that sidecar relays. The `c=` form below is a
      // page the room itself served - a browser guest - so it stays the room's
      // direct client (ADR-061, ADR-054).
      const via = pasted === null ? null : { host: location.hostname, port: Number(location.port) }
      connect(target.host, target.port, target.code, via)
    } else if (served !== null) {
      // The link's load again, on the same seat: the id and proof in `wp_member`
      // are what `connect()` presents, so the room re-seats this row rather than
      // adding one. It is not this window's own room, so no "Start a room".
      fromLink = true
      enteredRoom = true
      payload = joinedFrom({ code: served, port: Number(location.port) })
      connect(location.hostname, Number(location.port), served)
    } else {
      void refresh()
    }

    // T149 / ADR-049: a notice's own end. One tick for every line on screen:
    // the timer (`until`) and the condition (`when`) are both checked here, and
    // the array comes back identical when nothing ended, so the DOM is not
    // touched four times a second for nothing.
    const noticeWatch = setInterval(() => {
      notices = reapNotices(notices, performance.now())
    }, NOTICE_TICK_MS)

    host?.addEventListener('message', onHostMessage)
    return () => {
      panelWatch.disconnect()
      host?.removeEventListener('message', onHostMessage)
      clearTimeout(timer)
      clearInterval(noticeWatch)
      stopPopupTimer()
      stopPing()
    }
  })
</script>

<!-- T235 / R28: the panel's two wakes, on the window so they reach it wherever
     the pointer is - over the picture, over the panel, or nowhere - and from a
     keypress wherever focus is. `cinema.ts` decides what they mean. -->
<svelte:window onpointermove={wakePanel} onkeydown={wakePanel} />

{#if showAddressBar}
  <!-- T03b: R29's address bar, the page's own element drawn inside the app view
       (ADR-047). The host reserves no strip above the site view and owns no
       height for this bar. HTML, drawn by this page, so the right-click menu,
       Ctrl+V and a visible Paste button are the engine's own behaviour. -->
  <header class="address-bar" data-address-bar>
    <!-- T95b / ADR-047: one row carries both routes at every moment. The Paste
         press acts on its own (fill and send, the same `sendPage` Enter uses),
         and Open a file sits beside the field rather than in a section of its
         own, so a page room and a file room show the same bar. -->
    <div class="bar-row">
      <form onsubmit={submitPage}>
        <div class="bar-field">
          <input
            type="text"
            aria-label="Page address"
            placeholder="Paste a page address"
            autocomplete="off"
            spellcheck="false"
            bind:this={addressInput}
            bind:value={pageDraft}
          />
          <button type="button" class="paste" data-paste onclick={() => void pasteAddress()}>Paste</button>
        </div>
      </form>
      {#if canPick}
        <button
          type="button"
          class="open-file"
          data-open-file
          onclick={requestFile}
          disabled={picking || host === null}
        >
          {picking ? 'Waiting for the file…' : 'Open a file'}
        </button>
      {/if}
    </div>
    {#if pickNotice !== null}
      <p class="bar-notice {pickNotice.kind}" role="status">{pickNotice.text}</p>
    {/if}
    {#if pendingPreview !== null}
      <!-- T03c: R29's countdown, beside the address the room is still on, so the
           person can see the change they just made has not landed for anyone
           else yet. At zero the Cancel goes and the row waits for the
           authority's `pageCommitted`: this page keeps no timer that could
           decide the window (ADR-032). -->
      <p class="bar-preview" role="status">
        <span class="bar-committed">Room is on {roomPage ?? 'no page'}</span>
        {#if previewSeconds > 0}
          <span class="bar-countdown">{previewSeconds} s</span>
          <button type="button" class="cancel" onclick={cancelPreview}>Cancel</button>
        {/if}
      </p>
    {/if}
    {#if pageNotice !== null}
      <p class="bar-notice" role="status">{pageNotice}</p>
    {/if}
    {#if popups.notice !== null}
      <!-- T04b: R37's line. Neutral rather than red: nothing failed and no ad
           was blocked — the site asked for a window and this app has one. -->
      <p class="bar-popup" role="status">{popupSentence(popups.notice.host)}</p>
    {/if}
    {#if peer.line !== null}
      <!-- T232 / R35, ADR-031: the site's `host:port` and what it tried, with the
           one switch that allows it. In the bar's notice slot, not the chat: the
           block is this window's business, and the line is the whole interface
           ADR-031 asks for - no settings screen, no second switch, no mute.
           T232b: `data-peer-phase` is how the phase is read back without the
           words; only the host's answer takes the line away. -->
      <p class="bar-peer" role="status" data-peer-line data-peer-phase={peer.line.phase}>
        <span class="peer-text">{peerLineSentence(peer.line)}</span>
        <button
          type="button"
          class="peer-allow"
          data-peer-allow
          disabled={peer.line.phase === 'allowing'}
          onclick={allowPeerSite}
        >
          {peerButtonLabel(peer.line.phase)}
        </button>
      </p>
    {/if}
    {#if loadFailed.line !== null}
      <!-- T241b / §14: the address that would not load, the engine's reason, and
           the one way out T241 gives the host. In the bar's notice slot, not the
           chat: it is this window's own view, and the line names the address so a
           person can see which paste failed. Nothing else - no retry, no second
           button, no settings (ADR-026's rescue is v2). -->
      <p class="bar-failed" role="status" data-load-failed-line>
        <span class="failed-text">{loadFailedSentence(loadFailed.line)}</span>
        <button
          type="button"
          class="failed-open"
          data-open-in-browser
          onclick={openFailedLoadInBrowser}
        >
          Open in your normal browser
        </button>
      </p>
    {/if}
  </header>
{/if}

<main>
  <h1>Watch Party</h1>

  {#if unreachable}
    <p class="sentence">The room process is not answering. Close the window and start Watch Party again.</p>
  {:else if payload === null}
    <p class="sentence">Starting the room…</p>
  {:else if screen === 'first'}
    <!-- T95 / ADR-047: the first screen is this room's front door. The room is
         live from the sidecar's boot, so Start a room enters it rather than
         creating one, and the host's invite is here in full - failure card and
         Try again included (spec §8, §14). Nothing that watches or picks. -->
    {#if endedNotice}
      <!-- T98 / ADR-047: the dead room's one plain line. The first screen below
           is this machine's own front door, reached by `refresh()` - not the
           dead room with an overlay on it - so the line only says what happened
           to the room this window was in. -->
      <p class="ended-line" role="status">{ROOM_OVER_SENTENCE}</p>
    {/if}

    {#if inOwnRoom}
      <section class="invite" data-invite>
        <button type="button" class="start" onclick={enterRoom}>Start a room</button>
        <!-- T150 / ADR-047: the owner inferred a bug from the truth - the room is
             live before the first press. The card says so beside its action, in
             the owner's terms, so the invite can be shared right away. -->
        <p class="already-open">
          The room is already open, so share the invite link below whenever you like -
          <strong>Start a room</strong> only enters it.
        </p>
        <!-- T185 / R51 as amended, ADR-056: one invitation, in the room code's
             own shape and beside it, with one Invite button that copies it. -->
        <div class="room-row">
          <p class="room">Room code <strong data-invite-code>{roomCode ?? payload.roomCode}</strong></p>
          {#if inviteLink !== null}
            <span class="invite-link" data-invite-link title={inviteLink}>{inviteLink}</span>
            <button
              type="button"
              class="invite-button"
              data-invite-copy
              onclick={() => void copy(inviteLink)}
            >
              {copied ? 'Copied' : 'Invite'}
            </button>
          {/if}
        </div>
        {#if copyNotice !== null}
          <p class="copy-notice" role="status">{copyNotice}</p>
        {/if}

      {#if payload.status === 'pending'}
        <p class="sentence">Asking your router to open a port…</p>
      {:else if payload.result !== null}
        <p class="sentence">{payload.result.sentence}</p>

        {#if payload.result.kind !== 'ok'}
          <!-- T67, spec §14's last row: no public link exists, so the two
               fallbacks are named — the same-wifi link above, and this
               machine's own port to forward. -->
          <section class="manual">
            <h3>Open the port yourself</h3>
            {#if payload.result.gatewayIp !== null}
              <p>
                Sign in to your router's settings page at
                <span class="link raw">http://{payload.result.gatewayIp}/</span>
                and add one port forward:
              </p>
            {:else}
              <p>Sign in to your router's settings page and add one port forward:</p>
            {/if}
            <ul>
              <li>Port <strong>{payload.result.localPort}</strong></li>
              <li>Protocol <strong>TCP</strong></li>
              <li>Send it to this computer at <strong>{payload.lanIp ?? 'the address the router shows'}</strong></li>
            </ul>
            <p class="label fallback">The link above still works for everyone on your own network.</p>
          </section>
        {/if}

        <p class="detail">{payload.result.detail}</p>
      {/if}

      {#if payload.status === 'ready'}
        <button type="button" class="secondary" onclick={() => void retry()}>Try again</button>
      {/if}
      </section>
    {:else}
      <!-- T185 / ADR-056: a window that joined someone else's room and has not
           been let in yet still holds the room's invitation - it joined by that
           address, so it may pass it on, like every other screen. -->
      <h2>You joined a room</h2>
      <p class="sentence">The room has not answered yet.</p>
      {#if inviteLink !== null}
        <div class="room-row">
          <span class="invite-link" data-invite-link title={inviteLink}>{inviteLink}</span>
          <button
            type="button"
            class="invite-button"
            data-invite-copy
            onclick={() => void copy(inviteLink)}
          >
            {copied ? 'Copied' : 'Invite'}
          </button>
        </div>
        {#if copyNotice !== null}
          <p class="copy-notice" role="status">{copyNotice}</p>
        {/if}
      {/if}
    {/if}

    <section class="join">
      <h2>Join a room</h2>
      <form onsubmit={submitJoin}>
        <input
          type="text"
          aria-label="Invite link"
          placeholder="Paste the invite link someone sent you"
          bind:value={joinText}
        />
        <button type="submit">Join</button>
      </form>
      {#if sentence !== null}
        <p class="sentence error" role="status">{sentence}</p>
      {/if}
    </section>
  {:else}
    <!-- T95 / ADR-047: the watching screen. Tickets 96-99 lay it out; this ticket
         keeps every control it has today: the picker, the player, the chat and
         the roster. The address bar above is gated the same way.
         T96 / ADR-047: `.watch` is the picture area and the chat column. Which
         way round they sit is the **host's**, read off `data-layout` on the root
         element; the column's width is `--chat-column`, also the host's. Neither
         number is written in this file - the fallbacks in the CSS are for a
         browser or a test. -->
    <div class="watch" class:cinema={cinemaMode}>
      <!-- T227 / R8: while §6.5's gate is open the room says who it is waiting
           for, and the count is the authority's `ready` frame. In this layout the
           app view is the chat column beside the host's site view (ADR-047), so
           the line sits at the top of the column: the picture area it belongs to
           is the site view's here, and this page draws no picture of its own. -->
      {#if panel === 'chat' && gateLine !== null}
        <p class="gate-waiting" role="status" data-gate-waiting>{gateLine}</p>
      {/if}
      <!-- T99 / ADR-047 ("the host's dock wins"): while the host docks the app
           view as a column the page is the chat column alone, so there is no
           picture element at all - not an empty one - whatever `data-layout`
           says. T236: the same is true of the cinema dock, where the picture is
           the site view's and this page is the panel alone. In file mode the
           picture is ours and stays. -->
      {#if panel !== 'chat' && panel !== 'cinema'}
        <div class="picture">
          <!-- T227 / R8: the gate's one plain line above the picture, naming how
               many members the room is waiting for. It is drawn for this window
               too when its own picture is the one not ready yet. -->
          {#if gateLine !== null}
            <p class="gate-waiting" role="status" data-gate-waiting>{gateLine}</p>
          {/if}
          {#if selfId !== null && playback !== null && !roomEnded}
            {#if embedAddress !== null}
              <!-- T179 / R54, ADR-054: a YouTube room with no window host carries
                   the app-owned embed (ADR-051) in this page's own picture area,
                   driven through the player's own API (ADR-006 as amended). It is
                   the same page the app's window loads in its site view; the bridge
                   it speaks to there needs `window.chrome.webview`, which a browser
                   does not have, so this page reads `window.__wpYouTube` instead
                   (`shared/embed-site.ts`). -->
              <div class="embed-shell">
                <iframe
                  class="embed-picture"
                  title="The room's video"
                  src={embedAddress}
                  bind:this={embedFrame}
                  allow="autoplay; encrypted-media; picture-in-picture"
                ></iframe>
                {#if embedNeedsPress}
                  <!-- T187 / R54: the browser's autoplay rule refused the room's
                       play (ticket 179 measured it), so the picture says why in
                       T145's one line and offers the press that answers it. The
                       line is a strip along the top, so YouTube's own centred play
                       button stays reachable too - either press starts the
                       picture, and both are inside the person's gesture. -->
                  <div class="press-play" role="alertdialog" aria-label="Playback did not start" data-press-play>
                    <p>{pressPlayLine}</p>
                    <button type="button" data-press-play-button onclick={joinPicture}>{PRESS_PLAY_BUTTON}</button>
                  </div>
                {/if}
              </div>
            {:else if pictureWords !== null}
              <!-- T178 / R54, ADR-054: a room on an ordinary website cannot be
                   played in a browser (ADR-006), so the picture area is one plain
                   sentence naming the app - never "Waiting for the host", never a
                   blank rectangle. -->
              <p class="empty-picture">{pictureWords}</p>
            {:else}
              <Player
                {playback}
                {revision}
                {realign}
                {nudge}
                {gateTarget}
                {media}
                src={playerSrc}
                {devPlay}
                emptyLine={emptyPictureLine}
                blockedLine={pressPlayLine}
                clock={authorityClock}
                rtt={() => estimate.rtt}
                send={sendCommand}
              />
            {/if}
          {:else}
            <!-- T150: the picture area is never blank, and it never tells the
                 owner to wait for themselves. One line, in the role's terms. -->
            <p class="empty-picture">{emptyPictureLine}</p>
          {/if}
        </div>
      {/if}

      <!-- T97 / ADR-047, T185 / R51 as amended, ADR-056: the invite bar is the
           chat column's top row, not a second panel. The room's code, and beside
           it the room's one invitation in the room code's own shape, with one
           Invite button. Every bar carries it - the owner's, an app guest's and
           a browser guest's - because a guest already holds the address and the
           code (ADR-056). -->
      <section class="invite-bar" data-invite>
        <div class="invite-row">
          <span class="invite-code">Room <strong data-invite-code>{roomCode ?? payload.roomCode}</strong></span>

          {#if inviteLink !== null}
            <span class="invite-link" data-invite-link title={inviteLink}>{inviteLink}</span>
            <button
              type="button"
              class="invite-copy"
              data-invite-copy
              onclick={() => void copy(inviteLink)}
            >
              {copied ? 'Copied' : 'Invite'}
            </button>
          {:else if invite === null && inOwnRoom}
            {#if payload.status === 'pending'}
              <span class="invite-note">Asking your router to open a port…</span>
            {:else if payload.result !== null}
              <span class="invite-note">{payload.result.sentence}</span>
              {#if payload.status === 'ready'}
                <button type="button" class="invite-more" onclick={() => void retry()}>Try again</button>
              {/if}
            {/if}
          {/if}
        </div>

        {#if invite !== null && payload.result !== null && payload.result.kind !== 'ok'}
          <p class="invite-reason">{payload.result.sentence}</p>
          {#if payload.status === 'ready'}
            <button type="button" class="secondary" onclick={() => void retry()}>Try again</button>
          {/if}
        {/if}
        {#if copyNotice !== null}
          <p class="invite-reason" role="status">{copyNotice}</p>
        {/if}

        {#if connectionLost}
          <!-- T98 / §6's "connection drops", T228 / §14 row 1: one plain line,
               not a fault and not a dead player. The room's code, chat, roster
               and playback all stay while the page re-dials, and the `welcome`
               of the connection that lands takes this line away. -->
          <p class="connection-lost" role="status">
            The connection to the room dropped. Reconnecting…
          </p>
        {:else if appGone}
          <!-- T05 / ADR-061: the dial was refused, so the app that held this room
               is gone - one plain sentence, and nothing that claims recovery.
               A browser guest and the add-on have no node and cannot follow it. -->
          <p class="connection-lost" role="status" data-app-gone>{APP_GONE_SENTENCE}</p>
        {/if}
      </section>

      {#if selfId !== null}
        <!-- T235 / R28: in cinema this same element is the floating panel over
             the picture (`class:faded` is the fade), so the message list, the
             notices, the input and the toggle back are one set of elements in
             both ways to watch - never a second copy that could disagree. -->
        <div class="room-body" class:faded={cinemaMode && !cinemaVisible}>
          <section class="chat" aria-label="Chat">
            <!-- T154b / ADR-049: the count sits on the Chat heading's own line,
                 where the owner asked for it ("on top where it says Chat"). The
                 names open under that row, above the message list, so the room's
                 size is read in one place and one set of names is on the screen.
                 T235: the way to watch sits at that row's right end too - the
                 toggle (R28) and, in cinema, the pin that keeps the panel up. -->
            <div class="chat-head">
              <h2>Chat</h2>
              <div class="head-actions">
                {#if cinemaOffered}
                  <button
                    type="button"
                    class="cinema-toggle"
                    data-cinema-toggle
                    aria-pressed={cinemaMode}
                    title={cinemaMode ? 'Put the chat back in its column' : 'Float the chat over the picture'}
                    onclick={toggleCinema}>{cinemaMode ? 'Column' : 'Cinema'}</button
                  >
                {/if}
                {#if cinemaMode}
                  <button
                    type="button"
                    class="cinema-pin"
                    data-cinema-pin
                    aria-pressed={facts.pinned}
                    title={facts.pinned ? 'Let the panel fade again' : 'Keep the panel on screen'}
                    onclick={togglePin}>{facts.pinned ? 'Unpin' : 'Pin'}</button
                  >
                {/if}
                {#if present.length > 0 && !roomEnded}
                  <button
                    type="button"
                    class="roster-toggle"
                    aria-expanded={rosterOpen}
                    aria-controls="chat-names"
                    onclick={() => (rosterOpen = !rosterOpen)}
                  >
                    <span class="chevron" aria-hidden="true"></span>
                    <span class="count">{present.length} online</span>
                  </button>
                {/if}
              </div>
            </div>

            {#if rosterOpen && present.length > 0 && !roomEnded}
              <!-- T154b / ADR-049: the same `present` list the count above reads,
                   so the number and the names cannot disagree; under the heading
                   row and outside the messages' scroller, so a message never
                   moves either. -->
              <ul class="names" id="chat-names">
                {#each present as member (member.id)}
                  {@const differs = differentCopyBadge(member)}
                  {@const silent = member.status === 'suspect'}
                  <li>
                    <span
                      class="dot {member.status}"
                      title={silent ? 'not heard from for 10 s - reconnecting' : member.status}
                    ></span>
                    <span class="name">{member.displayName}</span>
                    {#if silent}
                      <!-- T246 / §14 row 2: ten seconds without a frame from
                           this member. The room's own `members` frame carries
                           the value, and the badge goes the moment it is heard
                           again - no reload, no chat line, nothing over the
                           picture (R34). -->
                      <span class="reconnecting" title="This member's app has gone quiet, and the room is still trying"
                        >reconnecting</span
                      >
                    {/if}
                    {#if differs !== null}
                      <!-- T229: one plain badge, on the member's own row, for
                           everyone - never a chat line, never anything over the
                           picture (R34). -->
                      <span class="differs" title="This member's copy is a different length from the room's"
                        >{differs}</span
                      >
                    {/if}
                    {#if member.id === roomOwner}
                      <span class="crown" role="img" aria-label="the room's owner" title="the room's owner"
                        >&#9819;</span
                      >
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}

            {#if offsetPanel && selfId !== null && !roomEnded}
              <!-- T230 / §4.5: the offset controls are the room's own panel's, and
                   they are here whether or not this member is flagged (T229's badge
                   points at them, it does not reveal them). Hidden entirely in file
                   mode, where every window has the same bytes (§4.5's scope, §7.2);
                   nothing of this is chat (R34). -->
              <div class="offset-panel" data-offset-panel>
                <div class="offset-row">
                  <button
                    type="button"
                    class="align"
                    data-align-here
                    disabled={playback === null || playback.playing}
                    title="With the room paused, put this member's copy back in line with it"
                    onclick={alignHere}>Align here</button
                  >
                  {#each OFFSET_NUDGES as step (step)}
                    <button
                      type="button"
                      class="nudge"
                      data-offset-nudge={step}
                      title="Move this member's own offset by {step} s"
                      onclick={() => applyOffset(nudgedOffset(myOffset, step))}
                    >{step > 0 ? `+${step}` : `−${-step}`}</button>
                  {/each}
                </div>
                <p class="offset-value" data-offset-value>{offsetLabel(myOffset)}</p>
              </div>
            {/if}

            <div class="messages" bind:this={chatList} onscroll={pinFromScroll}>
              {#each chat as message (message.id)}
                {#if message.kind === 'system'}
                  <p class="system">
                    <span class="time">{timeOfDay(message.ts)}</span>
                    <span class="text">{message.text}</span>
                  </p>
                {:else}
                  <p class="message" class:mine={message.memberId === selfId}>
                    <span class="author">{message.name}</span>
                    <span class="time">{timeOfDay(message.ts)}</span>
                    <span class="text">{message.text}</span>
                  </p>
                {/if}
              {/each}
            </div>
            {#if notices.length > 0}
              <div class="notices">
                {#each notices as entry (entry.id)}
                  <p class="notice" role="status">
                    <span>{entry.text}</span>
                    <button
                      type="button"
                      class="dismiss"
                      aria-label="Dismiss this notice"
                      onclick={() => (notices = dismissNotice(notices, entry.id))}>Dismiss</button
                    >
                  </p>
                {/each}
              </div>
            {/if}
            <form onsubmit={submitChat}>
              <input
                type="text"
                aria-label="Message"
                placeholder={roomEnded ? 'The room ended' : '/name your name'}
                autocomplete="off"
                disabled={roomEnded}
                bind:value={chatDraft}
              />
              <button type="submit" disabled={roomEnded}>Send</button>
            </form>
          </section>
        </div>
      {/if}
    </div>
  {/if}

  {#if dev}
    <!-- T5: every later timing ticket is diagnosed with these numbers. Dev only:
         the whole block, inline styles included, is dropped from `vite build`. -->
    <aside
      aria-label="Clock sync (dev)"
      style="position:fixed;right:0.75rem;bottom:0.75rem;z-index:10;padding:0.5rem 0.75rem;border:1px solid #3a3b46;border-radius:6px;background:rgba(20,21,26,0.92);font-family:Consolas,monospace;font-size:0.78rem;line-height:1.55;color:#9a9aab;text-align:left"
    >
      <div>offset <strong>{estimate.offset.toFixed(1)} ms</strong></div>
      <div>rtt <strong>{estimate.rtt.toFixed(1)} ms</strong> · <strong>{estimate.samples}</strong> samples</div>
      {#if clockSeen !== null}
        <div>local {clock(clockSeen.local)} · authority {clock(clockSeen.authority)}</div>
      {/if}
      {#if clockSkew !== 0}
        <div>dev skew <strong>{clockSkew} ms</strong> (this clock slow)</div>
      {/if}
    </aside>
  {/if}
</main>

<style>
  :global(html, body) {
    margin: 0;
    height: 100%;
    background: #14151a;
    color: #e9e9ef;
    font-family: 'Segoe UI', system-ui, sans-serif;
  }

  /* T150: the card is centred in whatever window it is in. `margin-inline: auto`
     splits the leftover width equally, and on a narrow window `main` is the
     window less its padding, so the card never leaves it. */
  main {
    padding: 2.5rem 3rem;
    max-width: 52rem;
    margin-inline: auto;
  }

  /* T150: the window's scrollbar sits inside the right edge, so a centred block
     would read 15 px left of centre against `innerWidth`. Reserving the same
     gutter on both edges keeps the two gaps equal at every width. The watching
     screen never scrolls (ADR-047), so it is spared the gutter. */
  :global(html:not([data-screen='watching'])) {
    scrollbar-gutter: stable both-edges;
  }

  /* T96 / ADR-047: on the watching screen the page is the window, not a column
     that scrolls. The document takes the window's height and the only scroller
     is the chat's list, so the app mount fills the window and `main` fills what
     the address bar leaves. The first screen keeps the rules above -
     `data-screen` is what separates them, and it is the page's own. */
  :global(html[data-screen='watching']) :global(body) {
    overflow: hidden;
  }

  :global(html[data-screen='watching']) :global(#app) {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  :global(html[data-screen='watching']) main {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    max-width: none;
    padding: 0.75rem 1rem;
    overflow: hidden;
  }

  /* T96 / ADR-047: the picture is this screen's, so the page's own title is not
     drawn above it - the window's title bar says the app's name and the invite
     bar (T97) names the room. The line it cost came out of the picture and the
     chat, which are the two things the room is. */
  :global(html[data-screen='watching']) h1 {
    display: none;
  }

  /* ADR-047: picture left, chat column right, and an unset `data-layout` is
     `wide` - the attribute is the host's, and the threshold is read from it, not
     from a media query. The column's top row is where the routes to something to
     watch live (`bar`), under it the chat and the roster (`body`).
     T99 / ADR-047 ("the host's dock wins"): `data-panel="chat"` on the root
     element means the host has docked this page as the column - the picture is
     the site view then, not ours - and the rules after the narrow ones below
     turn this grid into that one column. */
  .watch {
    display: grid;
    grid-template-columns: minmax(0, 1fr) var(--chat-column, 380px);
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-areas:
      'picture invite'
      'picture body';
    gap: 0.75rem 1rem;
    flex: 1 1 auto;
    min-height: 0;
  }

  .picture {
    grid-area: picture;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  /* T97 / ADR-047, T185 / ADR-056: the invite bar is the chat column's top row -
     the room's code and its one invitation on one line, with one Invite button.
     Short lines and ellipsis keep them to the 380 px column; the full address
     stays in the DOM and in `title`. */
  .invite-bar {
    grid-area: invite;
    min-width: 0;
    padding: 0.3rem 0.5rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
    font-size: 0.8rem;
  }

  .invite-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  /* T185 / R51 as amended, ADR-056: the code and its one invitation sit on one
     row, the invitation in the code's own compact shape - a monospaced chip -
     with one Invite button beside it. Short text and ellipsis keep both inside
     the 380 px column; the full address stays in the DOM and in `title`. */
  .room-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    margin: 0 0 1rem;
  }

  .room-row .room {
    margin: 0;
  }

  .invite-code {
    flex: 0 0 auto;
    color: #9a9aab;
    white-space: nowrap;
  }

  .invite-code strong {
    font-family: Consolas, monospace;
    letter-spacing: 0.12em;
    color: #e9e9ef;
  }

  .invite-link {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    padding: 0.15rem 0.45rem;
    border: 1px solid #2c2d36;
    border-radius: 6px;
    background: #15161c;
    font-family: Consolas, monospace;
    font-size: 0.8rem;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: #7fd0a5;
  }

  .invite-button,
  .invite-copy,
  .invite-more {
    flex: 0 0 auto;
    padding: 0.2rem 0.55rem;
    font-size: 0.8rem;
  }

  .invite-note {
    flex: 1 1 auto;
    min-width: 0;
    color: #9a9aab;
  }

  /* T98 / §6: a lost connection's one line, inside the chat column. */
  .connection-lost {
    margin: 0.35rem 0 0;
    color: #ffb3a7;
    line-height: 1.4;
  }

  .invite-reason {
    margin: 0.35rem 0 0;
    line-height: 1.4;
    color: #ffb3a7;
  }

  /* ADR-047: the column moves under the picture and the picture is bounded to
     at most 60% of the content height, so the chat always has room and its own
     list is still the only thing that scrolls. The three parts are stacked in
     the markup's own order - picture, the routes, the chat - and the picture
     gives way first when the window is too short for the column's controls. */
  :global(html[data-layout='narrow']) .watch {
    display: flex;
    flex-direction: column;
    gap: 0.75rem 0;
  }

  :global(html[data-layout='narrow']) .picture {
    flex: 0 1 auto;
    max-height: 60%;
  }

  /* T97: the bar is the chat's first row in narrow too, so it stays between the
     picture and the messages and never floats over either. */
  :global(html[data-layout='narrow']) .invite-bar {
    flex: 0 0 auto;
  }

  /* The chat's heading and input are not the picture's to squeeze: the column
     asks for no width of its own and keeps eight lines' worth, so the picture
     gives way first and the chat's input stays in view. */
  :global(html[data-layout='narrow']) .room-body {
    flex: 1 1 0;
    min-height: 8rem;
  }

  /* T180 / ADR-055: a page with **no window host to ask** decides from its own
     CSS width, in this one media query - the fallback the amendment adds. Every
     rule in it is keyed on `html:not([data-layout])`, so a page the host has
     spoken to matches none of them: the attribute wins when the two disagree, at
     every width. The rules are the narrow ones above, so a phone gets the same
     shape the window's narrow layout has - the chat under the picture, the
     picture bounded at 60% of the height - instead of a 380 px column beside a
     sliver of picture. The picture's own content keeps its `min-height`, so it
     is never zero height. */
  @media (width < 900px) {
    :global(html:not([data-layout])) .watch {
      display: flex;
      flex-direction: column;
      gap: 0.75rem 0;
    }

    :global(html:not([data-layout])) .picture {
      flex: 0 1 auto;
      max-height: 60%;
    }

    :global(html:not([data-layout])) .invite-bar {
      flex: 0 0 auto;
    }

    :global(html:not([data-layout])) .room-body {
      flex: 1 1 0;
      min-height: 8rem;
    }
  }

  /* T99 / ADR-047 ("the host's dock wins"): the host has docked this page as the
     chat column, so the picture is the site view's and this page draws one
     column - the invite bar, then the chat, its names and the controls. These
     rules sit after the narrow ones on purpose: they have the same specificity,
     so `data-panel="chat"` wins over `data-layout="narrow"` by coming later, and
     a narrow page-mode window draws no second, empty picture. */
  :global(html[data-panel='chat']) .watch {
    display: flex;
    flex-direction: column;
    gap: 0.75rem 0;
  }

  :global(html[data-panel='chat']) .invite-bar {
    flex: 0 0 auto;
  }

  :global(html[data-panel='chat']) .room-body {
    flex: 1 1 0;
    min-height: 0;
  }

  /* T03b: the page's own bar at the top of the app view; the host reserves no
     strip above it and gives it no height. Sticky inside the page's own box -
     on the watching screen the page itself does not scroll, only the chat's
     list does (T96), so the bar stays at the top. */
  .address-bar {
    position: sticky;
    top: 0;
    z-index: 5;
    box-sizing: border-box;
    min-height: 48px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 0.2rem;
    padding: 0.2rem 0.75rem;
    background: #14151a;
    border-bottom: 1px solid #2c2d36;
  }

  /* T95b / ADR-047: the bar's one row - the field (with the Paste button drawn
     over its right end) and Open a file beside it. The two routes are always
     both here: the field sends a page, the button opens a file. */
  .bar-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .bar-row form {
    flex: 1 1 auto;
    min-width: 0;
    align-items: center;
  }

  .bar-field {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1 1 auto;
    min-width: 0;
  }

  /* The field's text stops short of the button, so a long address never runs
     under it: the right padding is the button's own width and its margin. */
  .bar-field input {
    width: 100%;
    padding: 0.35rem 4.9rem 0.35rem 0.5rem;
  }

  .address-bar .paste {
    position: absolute;
    right: 0.3rem;
    top: 50%;
    transform: translateY(-50%);
    padding: 0.25rem 0.65rem;
    font-size: 0.9rem;
  }

  .open-file {
    flex: 0 0 auto;
    padding: 0.35rem 0.7rem;
  }

  .open-file:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .bar-notice {
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.25;
    color: #ffb3a7;
  }

  .bar-notice.ok {
    color: #7fd0a5;
  }

  /* T04b: the popup line, in the bar's own quiet grey. It is information, not
     a refusal the person has to answer, and it clears itself in ten seconds. */
  .bar-popup {
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.25;
    color: #c9ccd8;
  }

  /* T232 / R35, ADR-031: the blocked-site line, in the popup line's own quiet
     grey because it is information with one switch, not a refusal. The sentence
     takes the room the switch does not, so the site's `host:port` stays whole in
     a 380 px column. */
  .bar-peer {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.25;
    color: #c9ccd8;
  }

  .peer-text {
    flex: 1 1 auto;
    min-width: 0;
  }

  .bar-peer .peer-allow {
    flex: 0 0 auto;
    padding: 0.2rem 0.6rem;
    font-size: 0.8rem;
  }

  .bar-peer .peer-allow:disabled {
    opacity: 0.6;
    cursor: default;
  }

  /* T241b / §14: the failed-load line, in the peer line's own quiet grey because
     it is information with one way out, not a refusal. The sentence takes the
     room the button does not, so the address stays whole in a 380 px column. */
  .bar-failed {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.25;
    color: #c9ccd8;
  }

  .failed-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .bar-failed .failed-open {
    flex: 0 0 auto;
    padding: 0.2rem 0.6rem;
    font-size: 0.8rem;
  }

  /* T03c: the countdown row — the committed address on the left, the seconds and
     Cancel on the right, in the same 0.8rem as the notice so the bar's height
     does not jump while a preview runs. */
  .bar-preview {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.25;
    color: #c9ccd8;
  }

  .bar-committed {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .bar-countdown {
    flex: 0 0 auto;
    font-variant-numeric: tabular-nums;
    color: #a9b4ff;
  }

  .bar-preview .cancel {
    flex: 0 0 auto;
    padding: 0.2rem 0.6rem;
    font-size: 0.8rem;
  }

  h1 {
    margin: 0 0 0.5rem;
    font-size: 2rem;
    letter-spacing: -0.02em;
  }

  h2 {
    margin: 1.75rem 0 0.75rem;
    font-size: 1.05rem;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: #c8c8d2;
  }

  .room {
    margin: 0 0 1.5rem;
    color: #9a9aab;
  }

  .room strong {
    font-family: Consolas, monospace;
    font-size: 1.15rem;
    letter-spacing: 0.12em;
    color: #e9e9ef;
  }

  .sentence {
    margin: 0 0 1.5rem;
    font-size: 1.1rem;
    line-height: 1.5;
  }

  /* T150: the line beside the front door's action - ordinary size, not small
     print, because it answers what the button does. */
  .already-open {
    margin: 0.75rem 0 1.5rem;
    font-size: 1rem;
    line-height: 1.5;
    color: #c8c8d2;
  }

  /* T227 / R8, §6.5 step 3: the gate's one plain line. It sits above the picture
     (or at the top of the chat column when the host has made this page the chat
     beside its site view, ADR-047), quiet enough not to be mistaken for news and
     never a chat line (R42). */
  .gate-waiting {
    flex: 0 0 auto;
    margin: 0 0 0.5rem;
    padding: 0.3rem 0.6rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
    color: #c8c8d2;
    font-size: 0.85rem;
  }

  /* T150: the empty picture is a sentence in the area, not a dead rectangle. */
  .empty-picture {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    justify-content: center;
    min-height: 10rem;
    margin: 0;
    border: 1px dashed #2c2d36;
    border-radius: 8px;
    color: #9a9aab;
    font-size: 1.1rem;
  }

  /* T179: the app-owned embed is the picture, so it fills the area the player
     would have filled: the same flex share, no border of its own, black behind
     the video while YouTube's frame loads. T187: the shell is what the press line
     is laid over, and the line is a strip along the top so the embed's own
     centred play button is not covered. */
  .embed-shell {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
  }

  .embed-picture {
    flex: 1 1 auto;
    width: 100%;
    min-height: 10rem;
    border: 0;
    border-radius: 8px;
    background: #000;
  }

  /* T187 / R54: T145's line, in the YouTube picture. A strip, not a full cover:
     the person can press here or on the player's own button. */
  .press-play {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 0.25rem 1rem;
    padding: 0.5rem 0.75rem;
    border-radius: 8px 8px 0 0;
    background: rgba(0, 0, 0, 0.85);
    color: #f2f2f5;
    font-size: 1rem;
    text-align: center;
  }

  .press-play p {
    margin: 0;
  }

  .press-play button {
    padding: 0.35rem 0.8rem;
    border: 1px solid #4a4b57;
    border-radius: 6px;
    background: #2b2c36;
    color: inherit;
    font-size: 1rem;
    cursor: pointer;
  }

  .sentence.error {
    margin: 0.75rem 0 0;
    color: #ffb3a7;
  }

  /* T98 / ADR-047: the first screen's line after a room ended. One plain
     sentence, not a red panel: the screen around it is a live room. */
  .ended-line {
    margin: 0 0 1.5rem;
    padding: 0.75rem 1rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
    color: #ffb3a7;
    line-height: 1.5;
  }

  .invite {
    padding: 1rem 1.25rem;
    margin: 0 0 1.5rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
  }

  /* T185 / R51 as amended, ADR-056: a refused copy's sentence, under the row it
     belongs to - the front door's, or the bar's. */
  .copy-notice {
    margin: 0 0 0.75rem;
    line-height: 1.4;
    color: #ffb3a7;
  }

  .manual {
    padding: 1rem 1.25rem;
    margin: 0 0 1.5rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
  }

  .manual h3 {
    margin: 0 0 0.5rem;
    font-size: 0.95rem;
    font-weight: 600;
    color: #c8c8d2;
  }

  .manual p {
    margin: 0 0 0.5rem;
    line-height: 1.5;
    color: #9a9aab;
  }

  .manual ul {
    margin: 0 0 0.5rem;
    padding-left: 1.1rem;
    line-height: 1.7;
  }

  .manual strong {
    font-family: Consolas, monospace;
    color: #e9e9ef;
  }

  .label {
    margin: 0 0 0.35rem;
    font-size: 0.85rem;
    color: #9a9aab;
  }

  .label.fallback {
    margin-top: 1rem;
  }

  .link {
    margin: 0 0 0.75rem;
    font-family: Consolas, monospace;
    font-size: 0.95rem;
    line-height: 1.5;
    overflow-wrap: anywhere;
    color: #7fd0a5;
  }

  .link.raw {
    color: #e9e9ef;
  }

  form {
    display: flex;
    gap: 0.5rem;
    margin: 0;
  }

  input {
    flex: 1 1 auto;
    min-width: 0;
    padding: 0.45rem 0.6rem;
    border: 1px solid #3a3b46;
    border-radius: 6px;
    background: #1a1b22;
    color: #e9e9ef;
    font: inherit;
  }

  ul {
    margin: 0 0 1rem;
    padding: 0;
    list-style: none;
  }

  li {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.35rem 0;
    font-size: 1.05rem;
  }

  .dot {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 50%;
    background: #5a5a66;
  }

  .dot.online {
    background: #3ec78a;
  }

  .dot.suspect {
    background: #e0b34a;
  }

  .dot.offline {
    background: #5a5a66;
  }

  .name {
    overflow-wrap: anywhere;
  }

  /* ADR-047 / ADR-049 / T154b / T152: the chat column - the chat's heading row,
     its names, its list and its input, and the column is the bar's and the body's
     two rows. The chat takes the column's spare height with a definite size, so
     the list below is the only thing that scrolls: the heading and the input keep
     their height, and the invite bar above never moves. */
  .room-body {
    grid-area: body;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
    min-height: 0;
    /* A valve only: the column does not grow past the body, so this never fires
       while the list has room to give. */
    overflow-y: auto;
  }

  .chat {
    display: flex;
    flex-direction: column;
    /* ADR-049: `flex-basis: 0` is what makes the list's height *definite* rather
       than its content's - the heading row above cannot be pushed by a message. */
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  /* T235 / R28, spec §1 lines 81-85: cinema. The chat column goes, the picture
     takes the window's whole width, and the chat becomes one translucent panel
     over the picture's lower corner - its list, its notices, its input and the
     two controls in its head. It is the same `.room-body`, moved and made
     transparent; there is never a second chat. `.faded` is the fade: the panel
     stays in the DOM (R28 says it comes back) and only steps out of the way, so
     the pointer reaches the picture through it. The invite bar keeps its row:
     R40 wants the room's invitation reachable at every moment. */
  .watch.cinema {
    position: relative;
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas:
      'invite'
      'picture';
  }

  /* The picture owns the window's width in either shape the window is in: these
     two rules are one class heavier than the narrow ones above, so a narrow
     window does not bound the picture at 60% while the panel floats over it. */
  .watch.cinema .picture {
    flex: 1 1 auto;
    max-height: none;
  }

  .watch.cinema .room-body {
    position: absolute;
    right: 1rem;
    bottom: 1rem;
    z-index: 6;
    box-sizing: border-box;
    width: min(24rem, calc(100% - 2rem));
    /* A definite height, not a maximum: the chat inside is `flex: 1 1 0` on
       ADR-049's rule, so an auto-height panel would compute the list to nothing
       (measured 2026-11-29: a 19 px panel). */
    height: min(60%, 22rem);
    padding: 0.55rem 0.7rem;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 10px;
    background: rgba(20, 21, 26, 0.72);
    backdrop-filter: blur(6px);
    overflow: hidden;
    transition: opacity 240ms ease;
  }

  .watch.cinema .room-body.faded {
    opacity: 0;
    pointer-events: none;
  }

  /* T236 / R28: the host's cinema dock. In website mode the picture is the site
     view - a second control beside this one (ADR-038) - so the panel cannot be a
     rectangle this page draws inside itself: the host floats the whole app view
     over the picture's lower corner and this page fills that dock. It draws the
     one column the `chat` dock draws (the bar, the invitation, the chat) and no
     picture of its own, and the document itself is transparent, so the site
     view's picture shows through the gaps between the panel's own cards. */
  :global(html[data-panel='cinema']) {
    background: transparent;
  }

  :global(html[data-panel='cinema']) :global(body) {
    background: transparent;
  }

  :global(html[data-panel='cinema']) .watch {
    /* One column, the invitation above the chat, as the `chat` dock has - a grid
       of two rows, not the picture-and-column shape T235's cinema draws. The
       height is the dock's own (the host sized the window to the panel), so the
       chat's row is the space the invitation leaves rather than the whole card's
       content: without it the panel hangs out of the dock and over the picture. */
    height: 100%;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-areas:
      'invite'
      'body';
    gap: 0.5rem 0;
  }

  :global(html[data-panel='cinema']) .invite-bar {
    flex: 0 0 auto;
    border-color: rgba(255, 255, 255, 0.14);
    background: rgba(20, 21, 26, 0.72);
  }

  :global(html[data-panel='cinema']) .room-body {
    /* T235's panel, filling the dock instead of floating over a picture of this
       page's own: the host's rectangle is the panel's size now, and `.faded`
       still steps it out of the way. */
    position: static;
    flex: 1 1 0;
    width: auto;
    height: auto;
    min-height: 0;
    padding: 0.55rem 0.7rem;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 10px;
    background: rgba(20, 21, 26, 0.72);
    backdrop-filter: blur(6px);
    overflow: hidden;
  }

  /* T154b / ADR-049: the Chat heading and the count are one row - `Chat` and
     `N online` - and the names open under that row, above the messages. The row
     and the rows are `flex: 0 0 auto`, so a message can never move them and the
     count's rectangle is the same before and after one arrives (ticket 153's
     rule, kept). */
  .chat-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    flex: 0 0 auto;
    margin-bottom: 0.5rem;
  }

  .chat-head h2 {
    margin: 0;
  }

  .chat form {
    flex: 0 0 auto;
  }

  /* T154 / ADR-049: one line, "N online", beside the heading, and the names only
     under it once asked for. A button, so it is keyboard reachable and its state
     is `aria-expanded`; the chevron turns when it opens. */
  .roster-toggle {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex: 0 0 auto;
    padding: 0.15rem 0.5rem;
    border: 1px solid #2c2d36;
    border-radius: 6px;
    background: #1a1b22;
    color: #c8c8d2;
    font: inherit;
    font-size: 0.9rem;
    text-align: left;
    cursor: pointer;
  }

  .roster-toggle:hover,
  .roster-toggle:focus-visible {
    border-color: #4a4b57;
    color: #e9e9ef;
  }

  .roster-toggle .count {
    font-variant-numeric: tabular-nums;
  }

  /* A drawn triangle, not a character: the header's own text is the count, so a
     quoted `textContent` reads exactly "2 online". */
  .roster-toggle .chevron {
    width: 0;
    height: 0;
    border-left: 5px solid currentColor;
    border-top: 4px solid transparent;
    border-bottom: 4px solid transparent;
    transition: transform 120ms ease;
  }

  .roster-toggle[aria-expanded='true'] .chevron {
    transform: rotate(90deg);
  }

  /* T235 / R28: the way to watch sits at the Chat row's right end, beside the
     count - the head's second child, so `space-between` keeps the heading on
     the left whether or not the count is drawn. The pin appears only in cinema,
     where there is a panel to hold up, and it is the only one that shows a
     state: the toggle's own label is the way back ("Column"). */
  .head-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex: 0 0 auto;
  }

  .cinema-toggle,
  .cinema-pin {
    padding: 0.15rem 0.5rem;
    border: 1px solid #2c2d36;
    border-radius: 6px;
    background: #1a1b22;
    color: #c8c8d2;
    font: inherit;
    font-size: 0.9rem;
    cursor: pointer;
  }

  .cinema-toggle:hover,
  .cinema-toggle:focus-visible,
  .cinema-pin:hover,
  .cinema-pin:focus-visible {
    border-color: #4a4b57;
    color: #e9e9ef;
  }

  .cinema-pin[aria-pressed='true'] {
    border-color: #7fd0a5;
    color: #7fd0a5;
  }

  /* T154b: the rows are the count's own list, opened under the heading row and
     above the messages; `present` is the same derived list, so the number and the
     names cannot disagree. */
  .names {
    flex: 0 0 auto;
    margin: 0 0 0.5rem;
    padding: 0 0.25rem;
    list-style: none;
  }

  .names li {
    display: flex;
    align-items: baseline;
    gap: 0.45rem;
    padding: 0;
    font-size: 0.9rem;
    line-height: 1.6;
  }

  /* ADR-049: the crown is the room's owner, which is the snapshot's `owner`.
     Control is a different thing and may be granted (ADR-033). */
  .names .crown {
    color: #e0b34a;
    font-size: 0.95rem;
  }

  /* T229 / §4.5: the different-copy flag, on the member's own row. It is one
     plain badge and it shrinks and wraps inside the row, so it stays legible in
     the chat column's 380 px (R40) instead of pushing the name out of the
     column. */
  .names .differs {
    flex: 0 1 auto;
    min-width: 0;
    padding: 0 0.35rem;
    border: 1px solid #e0b34a;
    border-radius: 0.4rem;
    color: #e0b34a;
    font-size: 0.75rem;
    line-height: 1.5;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  /* T246 / §14 row 2: the reconnecting badge, on the silent member's own row.
     Same quiet shape as the different-copy flag, in the `suspect` dot's amber,
     and it wraps inside the chat column's 380 px (R40) rather than pushing the
     name out of it. */
  .names .reconnecting {
    flex: 0 1 auto;
    min-width: 0;
    padding: 0 0.35rem;
    border: 1px solid #e0b34a;
    border-radius: 0.4rem;
    color: #e0b34a;
    font-size: 0.75rem;
    line-height: 1.5;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  /* T230 / §4.5: the offset controls, in the room's own panel above the log.
     One row that wraps inside the chat column's 380 px (R40) and one line for
     the value this member holds; the buttons are quiet, so the log stays the
     column's loudest thing. */
  .offset-panel {
    flex: 0 0 auto;
    margin: 0 0 0.5rem;
    padding: 0 0.25rem 0.4rem;
    border-bottom: 1px solid #2c2d36;
  }

  .offset-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem;
  }

  .offset-row button {
    padding: 0.15rem 0.45rem;
    border: 1px solid #3a3b46;
    border-radius: 0.4rem;
    background: #20212a;
    color: #e9e9ef;
    font: inherit;
    font-size: 0.8rem;
    cursor: pointer;
  }

  .offset-row button:hover:enabled {
    border-color: #5a5b68;
  }

  .offset-row button:disabled {
    color: #6a6b78;
    cursor: default;
  }

  .offset-panel .offset-value {
    margin: 0.35rem 0 0;
    color: #9a9aab;
    font-size: 0.78rem;
  }

  /* ADR-049: the messages are the column's only scroller. The bar is thin and
     its thumb is invisible until the pointer is over the list, so a still list
     is a plain panel and a scrolling one shows a quiet hint. These are the
     standard properties: WebView2 157 honours `scrollbar-width`/`scrollbar-color`
     and drops the legacy `::-webkit-scrollbar` rules when they are set. */
  .messages {
    flex: 1 1 0;
    min-height: 0;
    overflow-y: auto;
    padding: 0.5rem 0.75rem;
    border: 1px solid #2c2d36;
    border-radius: 8px;
    background: #1a1b22;
    scrollbar-width: thin;
    scrollbar-color: transparent transparent;
  }

  .messages:hover,
  .messages:focus-within {
    scrollbar-color: #4a4b57 transparent;
  }

  .message,
  .system,
  .notice {
    margin: 0 0 0.5rem;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .message .author {
    margin-right: 0.45rem;
    font-weight: 600;
    color: #c8c8d2;
  }

  /* ADR-049: every line carries its time, small, on the same line as the author;
     a system line has the time and no author. */
  .message .time,
  .system .time {
    margin-right: 0.45rem;
    font-size: 0.72rem;
    color: #6b6b79;
    font-variant-numeric: tabular-nums;
  }

  .message.mine {
    padding-left: 0.6rem;
    border-left: 2px solid #3b6f5a;
  }

  .message.mine .author {
    color: #7fd0a5;
  }

  .message .text {
    white-space: pre-wrap;
  }

  .system {
    color: #7a7a88;
    font-style: italic;
  }

  .notice.error {
    color: #ffb3a7;
  }

  .notice.warning {
    color: #e0b34a;
  }

  /* T149 / ADR-049: the notices are their own strip between the messages and
     the input - the chat's only scroller stays the messages, so these do not
     scroll away with them. One tone: a notice is news about the person's own
     state, not an alarm, and the dismiss button is always beside it. */
  .notices {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0.5rem 0.75rem 0;
  }

  .notice {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
    margin: 0;
    padding: 0.35rem 0.5rem;
    border: 1px solid #4a3f24;
    border-radius: 6px;
    background: #211d14;
    color: #e0b34a;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .notice .dismiss {
    flex: none;
    padding: 0.1rem 0.5rem;
    border-color: #4a3f24;
    background: transparent;
    color: #e0b34a;
    font-size: 0.85rem;
  }

  .chat form {
    margin-top: 0.6rem;
  }

  button {
    padding: 0.45rem 0.9rem;
    border: 1px solid #3b6f5a;
    border-radius: 6px;
    background: #1f3a30;
    color: #d7f5e6;
    font: inherit;
    cursor: pointer;
  }

  button.secondary {
    border-color: #3a3b46;
    background: #22232c;
    color: #c8c8d2;
  }

  .detail {
    margin: 0;
    font-family: Consolas, monospace;
    font-size: 0.8rem;
    color: #6f6f7e;
  }
</style>
