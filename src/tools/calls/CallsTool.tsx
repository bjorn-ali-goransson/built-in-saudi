import { useEffect, useRef, useState, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useLocale, localePath } from '../../i18n'
import { Button, Input, Spinner, Sheet, SheetTitle, SheetActions } from '../../components/ui'
import { DownloadIcon, UploadIcon, ShareIcon, TrashIcon, RefreshIcon, GripIcon, PhoneIcon, EndCallIcon, UsersIcon, UserPlusIcon, ChatIcon, MicIcon, MicOffIcon, CameraIcon, CamOffIcon, WhiteboardIcon, ScreenShareIcon, FileIcon, EraserIcon, UndoIcon, ChevronDownIcon, CopyIcon, CheckIcon, HijabiIcon, LockIcon, CogIcon, BellIcon, DockIcon, ExpandIcon, ShrinkIcon, SmileIcon, MoreVIcon, CompassIcon, ImageIcon, KeyboardIcon } from '../../components/icons'
import { decodeImage } from '../../lib/decodeImage'
import { whyUnreadable } from '../../lib/imageInput'
import { CallRoom, canCall, lockdownLikely, reportNoWebrtc, roomStatus, signalRoom, type ConnectFailure, type DataMsg, type DiagSnapshot, type PeerInfo, type WbObj } from './rtc'
import { setInCall } from '../../lib/inCall'
import { STR } from './strings'
import { callsHost } from './host'
import { MeetingRecorder, canRecord, type RecSource } from './recorder'
import { formatAt, parseAt, atParam, parseDetails, formatWhen, formatMinutes, type MeetingDetails } from './meeting'
import { meetingName } from './invite'
import { LIMITS as GOV_LIMITS, initialGov, stepGov, type GovState, type LinkSample } from './videoGovernor'
import {
  oid, WB_COLORS, EMOJI, TAGS_EN, TAGS_AR, TAGS_KEY, isTag, WB_FONT, TXT_PAD, wrapLines,
  NAME_KEY, HOST_KEY, code6, randName, isDefaultName, chime, osNotify, startRingtone,
} from './helpers'
import {
  StreamVideo, LobbyList, IconBtn, Menu, MenuItem, dropTrigger, AudioSinks,
  DeviceGroup, useSpeaking, useSpeakingSet, useLingering, DebugPanel, ParticipantTile, DeclineComposer, DockResizer, ConnFailPanel,
} from './parts'
import { LockdownHelp } from './LockdownHelp'
import { CallLinkPanel, IncomingCallNote } from './CallLinkPanel'
import { MissedCalls } from './MissedCalls'
import { Contacts } from './Contacts'
import { CallHistory } from './CallHistory'
import { LocationMap, type GeoPin } from './LocationMap'
import { addCall } from '../../lib/callHistory'
import { listenForSpeech } from './mutedSpeech'
import { useContacts } from '../../lib/contacts'
import { claimCallLink, getMyCallLink, reportMissedCall, ringCallLink } from '../../lib/callLink'

type ChatItem = { id: string; from: string; name: string; text?: string; fileName?: string; url?: string; doc?: { url: string; title: string }; reactions?: Record<string, string[]> }

/** A shared live document, accepted only when its link is on this site. */
function liveDoc(d: unknown): { url: string; title: string } | undefined {
  if (!d || typeof d !== 'object') return undefined
  const { url, title } = d as { url?: unknown; title?: unknown }
  if (typeof url !== 'string') return undefined
  try { if (new URL(url).origin !== window.location.origin) return undefined } catch { return undefined }
  return { url, title: typeof title === 'string' && title ? title.slice(0, 120) : '…' }
}

export default function CallsTool() {
  const { locale } = useLocale()
  const s = STR[locale]
  // Captured once at mount — we later rewrite the URL to /join?code=…, which must
  // not flip this (it determines host vs guest). `room=` is accepted for old links.
  // A scheduled meeting's start time, from its link: shown, never enforced.
  const [startsAt] = useState(() => parseAt(window.location.search))
  const [details] = useState<MeetingDetails>(() => parseDetails(window.location.search))
  // The embedder's pre-call panel can ask a guest something first (agree a
  // time) and keep "Ask to join" out of the way until it is answered.
  const [joinHeld, setJoinHeld] = useState(false)
  const [initialRoom] = useState(() => { const p = new URLSearchParams(window.location.search); return p.get('code') || p.get('room') || '' })
  // No WebRTC (iPhone Lockdown Mode): say so before anyone joins, and log it, rather
  // than knock into a connection that can never form (rtc.ts canCall).
  const [noRtc] = useState(() => !canCall())
  const [lockdown] = useState(() => lockdownLikely())
  const [lockdownOpen, setLockdownOpen] = useState(false)
  useEffect(() => { if (noRtc && initialRoom) reportNoWebrtc(initialRoom) }, [noRtc, initialRoom])
  // If this browser hosted this exact room, opening its ?room link means the host
  // is reconnecting (not a guest) — they can resume within the disconnect grace.
  const [isHostReturn] = useState(() => { try { return !!initialRoom && localStorage.getItem(HOST_KEY) === initialRoom } catch { return false } })
  // `start=1` on a host's own meeting: they already chose to start it (Sawi
  // Kalam's "Start the meeting"), so even a scheduled one starts by itself.
  const [startParam] = useState(() => { try { return new URLSearchParams(window.location.search).get('start') === '1' } catch { return false } })
  // While a host's call starts by itself, the screen is the conference view's
  // frame with a spinner rather than the start screen with its button: they
  // have already said to start. Set from the first render, so the start screen
  // never flashes.
  const [autoStarting, setAutoStarting] = useState(() => { try { return isHostReturn && (startParam || !new URLSearchParams(window.location.search).get('at')) } catch { return false } })
  // Only remember a name the user actually TYPED. A stored value that's just the
  // random "Abu …" default (saved by the old behaviour) is ignored → fresh suggestion.
  const storedName = (() => { try { const st = localStorage.getItem(NAME_KEY); return st && !isDefaultName(st) ? st : '' } catch { return '' } })()
  // A visitor from /call/?c=… carries the name they typed there (via sessionStorage,
  // not the URL) so they knock without re-entering it.
  const [name, setName] = useState(() => {
    try { if (new URLSearchParams(window.location.search).has('knock')) { const n = sessionStorage.getItem('bis-call-guest-name'); if (n) return n } } catch { /* */ }
    return storedName || randName(locale === 'ar')
  })
  // A typed (non-default) name shows a "remember me" checkbox; only a ticked custom
  // name is persisted — the random "Abu …" default never sticks.
  const [remember, setRemember] = useState(!!storedName)
  const nameCustom = name.trim() !== '' && !isDefaultName(name)
  // The current name was loaded from this browser's storage (a remembered name).
  const savedName = !!storedName && name === storedName
  // An embedder may skip the name field before the call and ask once the person
  // is waiting or in it (askNameFirst: false). Not asked again once answered.
  const nameFirst = callsHost().askNameFirst
  const [nameAsk, setNameAsk] = useState(() => {
    if (nameFirst || storedName) return false
    try { if (new URLSearchParams(window.location.search).has('knock') && sessionStorage.getItem('bis-call-guest-name')) return false } catch { /* */ }
    return true
  })
  const [nameDraft, setNameDraft] = useState('')
  function answerName() {
    const n = nameDraft.trim().slice(0, 60); if (!n) return
    setName(n); setRemember(true); setNameAsk(false)
    try { localStorage.setItem(NAME_KEY, n) } catch { /* */ }
  }
  function saveName() { try { if (remember && nameCustom) localStorage.setItem(NAME_KEY, name); else localStorage.removeItem(NAME_KEY) } catch { /* */ } }
  // Forget the stored name and drop back to a fresh random suggestion.
  function clearSavedName() { try { localStorage.removeItem(NAME_KEY) } catch { /* */ } setRemember(false); setName(randName(locale === 'ar', gender === 'f')) }
  // Random-name gender: the inset toggle flips it and re-rolls a matching kunya.
  const [gender, setGender] = useState<'m' | 'f'>('m')
  function toggleGender() { const g = gender === 'm' ? 'f' : 'm'; setGender(g); setName(randName(locale === 'ar', g === 'f')) }
  const [phase, setPhase] = useState<'lobby' | 'hosting' | 'waiting' | 'live' | 'ended'>('lobby')
  const [room, setRoom] = useState(initialRoom)
  const [busy, setBusy] = useState(false)
  // ?host=1 (owner answering a ring) forces the host role; also used to escape a
  // stale ?room= guest lobby (startOwnCall).
  const [forceHost, setForceHost] = useState(() => { try { return new URLSearchParams(window.location.search).has('host') } catch { return false } })
  const isGuest = !!initialRoom && !isHostReturn && !forceHost
  // A guest arriving via a link: probe the relay first (spinner) so we don't show
  // "enter your name / ask to join" for a meeting that's already gone. Skipped for a
  // /call visitor (knock=1), who knocks into a room its host hasn't joined yet.
  const [checking, setChecking] = useState(() => { try { const p = new URLSearchParams(window.location.search); return !!initialRoom && !isHostReturn && !p.has('host') && !p.has('knock') } catch { return !!initialRoom && !isHostReturn } })
  // Everyone we've connected to (data channel), with the name/role/lobby state
  // they told us peer-to-peer. The host's waiting list is derived from this.
  const [roster, setRoster] = useState<Map<string, PeerInfo>>(new Map())
  const [graceEndsAt, setGraceEndsAt] = useState<number | null>(null) // host-disconnect deadline
  const hadHost = useRef(false)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [ended, setEnded] = useState<{ reason: 'left' | 'ended' | 'hostEnded' | 'closed' | 'gone' | 'declined' | 'notadmitted'; count: number; message?: string }>({ reason: 'gone', count: 0 })
  // Busy-call handling: a ring that arrives while we're in a call surfaces as a
  // banner (not a takeover). `declineTarget` opens the "send a note" composer.
  const [incomingRing, setIncomingRing] = useState<{ room: string; caller: string } | null>(null)
  // Someone we couldn't reach (or who dropped) who publishes a call-me link — we can
  // ring them back into this call instead of everyone giving up (#222).
  const [lostPeer, setLostPeer] = useState<{ name: string; link: string } | null>(null)
  // Connection health, said out loud (rtc.ts ConnectFailure). A waiting guest's
  // own link to the host, step by step; a connection that did not come up, with
  // why; peers still connecting that have not told us who they are yet (the host
  // sees "someone is connecting" instead of nothing); and whether the call has
  // gone through the relay (voice only).
  const [hostLink, setHostLink] = useState<'none' | 'connecting' | 'connected'>('none')
  const [connFail, setConnFail] = useState<{ title: string; f: ConnectFailure } | null>(null)
  const [connectingIds, setConnectingIds] = useState<Set<string>>(new Set())
  // In-call peers whose connection broke and is being rebuilt (rtc.ts reconnect):
  // they keep their tile, with a spinner over it, instead of vanishing.
  const [reconnectingIds, setReconnectingIds] = useState<Set<string>>(new Set())
  const reconnectingRef = useRef(reconnectingIds); reconnectingRef.current = reconnectingIds
  // Peers reached only through our relay (voice only to them), and whether that is everybody.
  const [relayed, setRelayed] = useState<{ ids: string[]; all: boolean }>({ ids: [], all: false })
  // The relay bar, put away: which relayed legs it was about when it was. It
  // comes back when that changes (somebody else's leg goes through the relay,
  // or every leg does), and once the relay is left it is forgotten, so going
  // through it again is said again.
  const [relayDismissed, setRelayDismissed] = useState('')
  const relayKey = `${relayed.all ? 'all' : 'some'}:${[...relayed.ids].sort().join(',')}`
  const [declineTarget, setDeclineTarget] = useState<{ room: string; mode: 'screen' | 'banner' } | null>(null)
  const addWindowRef = useRef(0) // admit knockers until this time (owner chose "Add to call")

  const rtc = useRef<CallRoom | null>(null)
  // On-screen diagnostics (connection + media state) for debugging. Enabled purely
  // by ?debug=1 in the URL — which the host's invite link carries — so a guest lands
  // with it on and there's no button to find. Read once at mount.
  const [debug] = useState(() => { try { return new URLSearchParams(window.location.search).has('debug') } catch { return false } })
  // Personal "call me" link flow. The VISITOR opens /call/?c=… → arrives here with
  // `knock=1` and auto-knocks into a fresh room, then WAITS in the lobby. The link
  // OWNER, woken by the ring push, arrives with `host=1&ring=1&link=<code>`: they
  // host that room and admit the visitor themselves (no auto-admit). `incomingLink`
  // drives the "stop receiving calls" affordance offered exactly on an incoming call.
  const [knockParam] = useState(() => { try { return new URLSearchParams(window.location.search).has('knock') } catch { return false } })
  // A /call visitor carries the owner's link code so Rejoin can ring them again,
  // plus the owner's name (if the link had it) so an unanswered call can joke about
  // who ghosted (#193).
  const [ringCode] = useState(() => { try { return new URLSearchParams(window.location.search).has('knock') ? (sessionStorage.getItem('bis-call-ring-code') || '') : '' } catch { return '' } })
  const [linkOwnerName] = useState(() => { try { return new URLSearchParams(window.location.search).has('knock') ? (sessionStorage.getItem('bis-call-owner-name') || '') : '' } catch { return '' } })
  const [ownerHost] = useState(() => { try { return new URLSearchParams(window.location.search).has('host') } catch { return false } })
  // Invited into an EXISTING call (#222): Answer knocks as a guest rather than
  // hosting a room that already has people in it.
  const [joinParam] = useState(() => { try { return new URLSearchParams(window.location.search).has('join') } catch { return false } })
  const [incomingLink] = useState(() => { try { const p = new URLSearchParams(window.location.search); return p.has('ring') ? (p.get('link') || '') : '' } catch { return '' } })
  // Who's ringing (carried in the ring push URL) so the incoming screen can name them.
  const [incomingName] = useState(() => { try { return new URLSearchParams(window.location.search).get('caller') || '' } catch { return '' } })
  // An incoming ring shows a phone-style "someone is calling" screen; hosting waits
  // for the explicit Answer tap (which is also the gesture that unlocks the mic).
  const [answered, setAnswered] = useState(false)
  const answeredRef = useRef(false)
  // True only during the brief auto-admit of an answered/added caller, so the lobby
  // list doesn't flash on screen before they're let in (#202).
  const [autoAdmitting, setAutoAdmitting] = useState(false)
  // Reading the refs during render closes the one-frame gap before the effect runs:
  // an answered ring (or an open "add to call" window) means the knocker is coming
  // straight in, so the Let-in button must never flash up at all (#219).
  const willAutoAdmit = () => autoAdmitting || answeredRef.current || Date.now() < addWindowRef.current
  // Whether this browser already has a personal call link (hides Start call/Invite).
  const [hasCallLink, setHasCallLink] = useState(() => { try { return !!getMyCallLink() } catch { return false } })
  // One stable id per call-link call, shared by the missed-call ping and any
  // later "call me back" request — so the second replaces the first (#210/#211).
  const missedIdRef = useRef(code6())
  // Saved contacts (#221): people we've called who publish a call-me link.
  const { contacts, add: addContact, remove: removeContact } = useContacts()
  const contactCodes = new Set(contacts.map((c) => c.code))
  // In-call contact requests (#229): peers we've asked to become saveable (they
  // publish no link yet), and an incoming ask awaiting our explicit approval.
  const [requestedIds, setRequestedIds] = useState<Set<string>>(new Set())
  const [contactReq, setContactReq] = useState<{ id: string; name: string } | null>(null)
  const [callBackState, setCallBackState] = useState<'' | 'busy' | 'done' | 'err'>('')
  const [diag, setDiag] = useState<DiagSnapshot | null>(null)
  const [local, setLocal] = useState<MediaStream | null>(null)
  const [peers, setPeers] = useState<Map<string, MediaStream>>(new Map())
  const [mic, setMic] = useState(false), [cam, setCam] = useState(false), [sharing, setSharing] = useState(false)
  // Recording (recorder.ts): ours, while it runs and once it is ready to save;
  // and anybody else's, which everybody is shown.
  const recRef = useRef<MeetingRecorder | null>(null)
  const [recording, setRecording] = useState(false)
  const [recFinishing, setRecFinishing] = useState(false)
  const [recPkg, setRecPkg] = useState<{ url: string; size: number; file: string } | null>(null)
  const [recBy, setRecBy] = useState<Map<string, { name: string; at: number }>>(new Map())
  // Who is typing in the chat, by peer, with when they last said so.
  const [typingBy, setTypingBy] = useState<Map<string, { name: string; at: number }>>(new Map())
  const typingSent = useRef(0)
  // Video governor: pause OUR outgoing video when the mesh is too crowded or the
  // link is struggling, with a cool-off (videoGovernor.ts). autoOff marks a camera
  // WE turned off, so only that one is turned back on; override means the person
  // asked for video anyway, and the governor stops acting for the rest of the call.
  const [gov, setGov] = useState<GovState>(initialGov)
  const govRef = useRef<GovState>(initialGov()), autoOff = useRef(false), govOverride = useRef(false), camRef = useRef(false)
  camRef.current = cam
  // Input/output device selection (camera, mic, speaker). Labels only populate once
  // permission is granted, so we re-enumerate whenever the cam/mic turn on.
  const [mediaDevices, setMediaDevices] = useState<MediaDeviceInfo[]>([])
  const [camId, setCamId] = useState(''), [micId, setMicId] = useState(''), [spkId, setSpkId] = useState('')
  // "You're muted — unmute?": talking while muted is heard on this device
  // only (mutedSpeech.ts). ✕ quiets it until the mic is next turned on.
  const [mutedTalking, setMutedTalking] = useState(false), [mutedQuiet, setMutedQuiet] = useState(false)
  useEffect(() => {
    if (mic) setMutedQuiet(false)
    if (phase !== 'live' || mic || mutedQuiet) { setMutedTalking(false); return }
    return listenForSpeech(micId || undefined, () => setMutedTalking(true))
  }, [phase, mic, micId, mutedQuiet])
  useEffect(() => {
    if (!mutedTalking) return
    const t = window.setTimeout(() => setMutedTalking(false), 8000)
    return () => window.clearTimeout(t)
  }, [mutedTalking])
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null)
  const [editingName, setEditingName] = useState(false)
  // A rename reaches the others too, not only this screen; settled briefly so
  // typing does not send one update per keystroke.
  useEffect(() => {
    const t = window.setTimeout(() => rtc.current?.setName(name.trim() || s.you), 300)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name])
  // Open by default on every size: desktop shows the side dock, mobile the bottom
  // split. (Mobile used to start whiteboard-fullscreen; now it starts split.)
  // The dock has three modes now: participants, chat, and reactions (null = closed).
  const [dockMode, setDockMode] = useState<'p' | 'c' | 'r' | null>('p')
  const showParticipants = dockMode === 'p', showChat = dockMode === 'c', showReactions = dockMode === 'r'
  // Mobile bottom-dock height (px); null = default 46vh. Dragged via the dock header.
  const [dockH, setDockH] = useState<number | null>(null)
  // Desktop dock width (px), dragged from its inner edge and remembered. The old
  // fixed 224–288px looked like a sliver on a large screen and couldn't be changed (#218).
  const [dockW, setDockW] = useState(() => {
    try { const v = Number(localStorage.getItem('bis-call-dock-w')); if (v >= 240 && v <= 720) return v } catch { /* */ }
    return typeof window !== 'undefined' && window.innerWidth >= 1600 ? 420 : 340
  })
  useEffect(() => { try { localStorage.setItem('bis-call-dock-w', String(dockW)) } catch { /* */ } }, [dockW])
  const dockDrag = useRef<{ startY: number; startH: number; max: number } | null>(null)
  const [maximized, setMaximized] = useState(false) // dock filling the whole mobile view
  // Explain-first notifications: show an in-call banner rationale, and only call the
  // browser's requestPermission() when the user clicks Enable (never auto-prompt).
  const [notifyBar, setNotifyBar] = useState(() => {
    if (!callsHost().notifyPrompt) return false
    try { return typeof Notification !== 'undefined' && Notification.permission === 'default' && localStorage.getItem('bis-call-notify-off') !== '1' } catch { return false }
  })
  function enableNotify() { try { Notification.requestPermission().catch(() => {}) } catch { /* */ } setNotifyBar(false) }
  function dismissNotify() { setNotifyBar(false); try { localStorage.setItem('bis-call-notify-off', '1') } catch { /* */ } }
  const [dragOver, setDragOver] = useState(false)
  const dragDepth = useRef(0) // enter/leave fire per child; count to know when we've truly left
  const [shareOpen, setShareOpen] = useState(false)
  const sharedRef = useRef(false) // has the host opened the share dialog at least once?
  const [shareUrl, setShareUrl] = useState('')
  const [shareQr, setShareQr] = useState('')
  const [copiedShare, setCopiedShare] = useState(false)
  const [view, setView] = useState<'board' | 'file' | 'loc'>('board')
  // Live location sharing (#235): peers' latest positions, shared pins, and whether
  // WE are broadcasting our own position. All peer-to-peer, coordinates only.
  const [geos, setGeos] = useState<Map<string, { lat: number; lng: number; acc?: number }>>(new Map())
  const [pins, setPins] = useState<GeoPin[]>([])
  const [myGeo, setMyGeo] = useState<{ lat: number; lng: number; acc?: number } | null>(null)
  const [sharingLoc, setSharingLoc] = useState(false)
  const geoWatch = useRef<number | undefined>(undefined)
  const [files, setFiles] = useState<{ id: string; name: string; url: string; mime: string; from: string }[]>([])
  const [selected, setSelected] = useState<string>('')
  // Unseen-activity badges (p=participants, c=chat, f=files) — set when a panel is
  // closed; a toast also fires unless you're actively drawing.
  const [unseen, setUnseen] = useState({ p: 0, c: 0, f: 0 })
  const [chat, setChat] = useState<ChatItem[]>([])
  // Live floating reactions drifting up the stage (self + peers). `emoji` is any
  // reaction string — an emoji or a word tag.
  const [floats, setFloats] = useState<{ id: string; emoji: string; who: string; x: number }[]>([])
  // User-defined word tags (persisted), plus the composer for adding one.
  const [customTags, setCustomTags] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(TAGS_KEY) || '[]') } catch { return [] } })
  const [tagDraft, setTagDraft] = useState('')
  function addCustomTag() {
    const t = tagDraft.trim(); if (!t) return
    setCustomTags((cur) => { if (cur.includes(t) || [...TAGS_EN, ...TAGS_AR].includes(t)) return cur; const next = [...cur, t]; try { localStorage.setItem(TAGS_KEY, JSON.stringify(next)) } catch { /* */ } return next })
    setTagDraft('')
  }
  const [msg, setMsg] = useState('')
  const [toast, setToast] = useState('')
  const [selfAspect, setSelfAspect] = useState(1) // our whiteboard canvas w/h
  const fileRef = useRef<HTMLInputElement>(null)
  const rosterRef = useRef<Map<string, PeerInfo>>(new Map())
  const chatRef = useRef<ChatItem[]>([])
  const pinsRef = useRef<GeoPin[]>([])

  // whiteboard (object model synced P2P). Each context — the pure board, each
  // shared file, and a screen-share — has its OWN board, keyed below.
  const wbRef = useRef<HTMLCanvasElement>(null)
  // A picture behind a board, on its own canvas so the eraser (which cuts
  // through the drawing canvas) never erases it. Per board, like the drawing.
  const wbBgRef = useRef<HTMLCanvasElement>(null)
  const bgs = useRef(new Map<string, { id: string; url: string; img?: HTMLImageElement }>())
  const bgParts = useRef(new Map<string, string[]>())
  const bgFileRef = useRef<HTMLInputElement>(null)
  const objects = useRef<Map<string, WbObj[]>>(new Map()) // board key → objects (z-order)
  const myStack = useRef<Map<string, string[]>>(new Map()) // board key → ids I added (undo)
  const drawing = useRef<{ board: string; obj: Extract<WbObj, { kind: 'stroke' }> } | null>(null)
  const boardKeyRef = useRef('board') // the active board, set each render from the current view
  const lastPt = useRef<{ x: number; y: number; t: number } | null>(null) // last pointer sample (screen px) for velocity
  const pointers = useRef<Set<number>>(new Set()) // active touch pointers — 2+ means pinch-zoom, not a stroke
  const [tool, setTool] = useState<'pen' | 'eraser' | 'text'>('pen')
  const [penColor, setPenColor] = useState(WB_COLORS[0])
  const [penW, setPenW] = useState(0.01) // stroke width as a fraction of the board
  // Text being placed/edited: an object with position, size (board units) and rotation.
  // Text being placed/edited — carries its own text + wrap width so a commit never
  // races with opening a new box (the "goes blank" bug).
  // `id`: the placed text this draft reopened (tap it with the text tool), which
  // the commit replaces; none for new text.
  type TextDraft = { u: number; v: number; size: number; rot: number; w: number; text: string; id?: string }
  const [draft, setDraft] = useState<TextDraft | null>(null)
  const draftRef = useRef<TextDraft | null>(null) // mirror so we can commit from anywhere
  const [textSize, setTextSize] = useState(0.035) // remembered font size (board units)
  const textInputRef = useRef<HTMLTextAreaElement>(null)
  const textReady = useRef(false)
  const DEFAULT_TW = 0.4 // default text wrap width (board fraction)
  const incoming = useRef<Map<string, { name: string; mime: string; parts: ArrayBuffer[] }>>(new Map())
  const seen = useRef<Map<string, number>>(new Map()) // id → last heartbeat (ms)
  const panelRef = useRef({ p: true, c: false, f: false }) // which panels are open (for notify)
  const knownInCall = useRef<Set<string>>(new Set()) // ids currently in the call (join/leave detection)
  const connectedOnce = useRef(false) // have we ever reached a 'connected' peer? (guest stuck-waiting detection)
  panelRef.current = { p: showParticipants, c: showChat, f: false }

  // Fire a toast for new activity when its panel is closed, and mark a badge. The
  // toast is suppressed while you're actively drawing; the badge persists.
  function notify(panel: 'p' | 'c' | 'f', message: string) {
    if (panelRef.current[panel]) return // they're looking at it live
    setUnseen((u) => ({ ...u, [panel]: u[panel] + 1 }))
    if (drawing.current === null) { setToast(message); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 3500) }
  }
  const toastT = useRef<number | undefined>(undefined)

  // Liveness (heartbeat refreshes `seen` every 2s over the data channel):
  //  • quiet > IDLE_MS  → dim the peer (a hiccup, or they're stepping away)
  //  • quiet > GONE_MS  → drop them (tab closed / really gone)
  const IDLE_MS = 5000, GONE_MS = 15_000
  const [staleIds, setStaleIds] = useState<Set<string>>(new Set())
  useEffect(() => {
    const iv = window.setInterval(() => {
      const now = Date.now()
      setRoster((r) => {
        let changed = false; const m = new Map(r)
        // Not while their connection is being rebuilt: no heartbeat can arrive then.
        for (const id of [...m.keys()]) if ((seen.current.get(id) || 0) < now - GONE_MS && !reconnectingRef.current.has(id)) {
          const info = m.get(id)
          // A guest who went quiet while still waiting → keep them listed, marked "left".
          if (info && info.role === 'guest' && !info.inCall) setLeftWaiters((l) => l.some((w) => w.id === id) ? l : [...l, { id, name: info.name, at: now }])
          m.delete(id); seen.current.delete(id); changed = true
        }
        return changed ? m : r
      })
      const stale = new Set<string>()
      for (const [id] of rosterRef.current) if ((seen.current.get(id) || 0) < now - IDLE_MS) stale.add(id)
      setStaleIds((prev) => (prev.size === stale.size && [...stale].every((id) => prev.has(id)) ? prev : stale))
    }, 1200)
    return () => window.clearInterval(iv)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Keep the screen awake during a live call so the phone doesn't dim/lock and
  // suspend the media. The OS releases the lock whenever the tab is hidden, so
  // re-acquire it when we come back to the foreground. Auto-released on leave.
  useEffect(() => {
    if (phase !== 'live') return
    let lock: WakeLockSentinel | null = null
    let done = false
    const acquire = async () => {
      try { lock = (await navigator.wakeLock?.request('screen')) ?? null } catch { /* unsupported / denied */ }
    }
    acquire()
    const onVisible = () => { if (!document.hidden && !done) acquire() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { done = true; document.removeEventListener('visibilitychange', onVisible); lock?.release().catch(() => {}) }
  }, [phase])

  // If a knocking guest hasn't connected to the host within a few seconds, say so
  // (instead of an indefinite silent spinner). Cleared once a peer connects.
  const [waitSlow, setWaitSlow] = useState(false)
  useEffect(() => {
    if (phase !== 'waiting') { setWaitSlow(false); return }
    connectedOnce.current = false
    // Only for a host that never answered at all: a connection that started and
    // then failed is reported by onPeerFail, with its reason.
    const t = window.setTimeout(() => { if (!connectedOnce.current) setWaitSlow(true) }, 12_000)
    return () => window.clearTimeout(t)
  }, [phase])

  // Poll the RTC engine for a diagnostics snapshot while the debug panel is open.
  // Runs in every connected phase (hosting/waiting/live), not just live — a guest
  // stuck in the lobby (data channel never opens) is exactly when you need it.
  useEffect(() => {
    const connected = phase === 'live' || phase === 'waiting' || phase === 'hosting'
    if (!debug || !connected) { setDiag(null); return }
    const tick = () => setDiag(rtc.current?.diag() ?? null)
    tick()
    const iv = window.setInterval(tick, 1000)
    return () => window.clearInterval(iv)
  }, [debug, phase])

  // Enumerate cam/mic/speaker devices for the picker. Re-runs when cam/mic turn on
  // (device labels are blank until permission is granted) and on hot-plug.
  useEffect(() => {
    const md = navigator.mediaDevices
    if (!md?.enumerateDevices) return
    const load = () => md.enumerateDevices().then(setMediaDevices).catch(() => {})
    load()
    md.addEventListener?.('devicechange', load)
    return () => md.removeEventListener?.('devicechange', load)
  }, [cam, mic])

  rosterRef.current = roster
  chatRef.current = chat
  pinsRef.current = pins
  const phaseRef = useRef(phase); phaseRef.current = phase
  // "Checking again" spinner: shown once half the current relay-poll delay has
  // elapsed (only while waiting/hosting — not needed in a live call).
  const [recheck, setRecheck] = useState(false)
  const recheckT = useRef<number | undefined>(undefined)
  const nameOf = useCallback((id: string) => roster.get(id)?.name || '•', [roster])
  // The people the host still needs to let in (guests who haven't joined yet).
  const waiting = [...roster].filter(([, i]) => i.role === 'guest' && !i.inCall)
  // Guests who left while still waiting — kept in the list, shown as "left".
  // Kept, with when they left, so a host who looked a moment too late still
  // sees who it was; the banner keeps them until it is dismissed.
  const [leftWaiters, setLeftWaiters] = useState<{ id: string; name: string; at: number }[]>([])
  const [leftSeen, setLeftSeen] = useState<Set<string>>(new Set())
  const bannerLeft = leftWaiters.filter((w) => !leftSeen.has(w.id))
  const knockSeen = useRef<Set<string>>(new Set())
  // A new knocker → close the Share invite, chime, and (host) let it be seen.
  useEffect(() => {
    const freshNames: string[] = []
    for (const [id, info] of waiting) if (!knockSeen.current.has(id)) { knockSeen.current.add(id); freshNames.push(info.name || '•') }
    if (freshNames.length) {
      setShareOpen(false)
      // If we answered an incoming ring — or just chose "Add to call" while busy —
      // the caller who knocks comes straight in. Hide the lobby flash meanwhile
      // (#202), and clear the answer flag so a LATER re-call must be admitted by hand
      // rather than auto-let-in (#199).
      if (!isGuest && (answeredRef.current || Date.now() < addWindowRef.current)) {
        answeredRef.current = false
        setAutoAdmitting(true)
        Promise.all(waiting.map(([id]) => admit(id))).finally(() => setAutoAdmitting(false))
      } else if (!isGuest) {
        // Badge the participants dock + surface the in-app toast as well as the
        // chime. A knock used to only chime, so a host whose dock was closed (or on
        // chat) got nothing on screen and no way to let anyone in (#217).
        chime(); osNotify(freshNames.join(', '), s.waitingToJoin)
        notify('p', `${freshNames.join(', ')} ${s.waitingToJoin}`)
      }
      // A returning guest (same name) supersedes their old "left" entry.
      const names = new Set(waiting.map(([, i]) => i.name))
      setLeftWaiters((l) => l.filter((w) => !names.has(w.name)))
    }
  }, [waiting, isGuest])
  // In-call participants (excludes those still knocking in the lobby).
  const inCallPeers = [...roster].filter(([, i]) => i.inCall)
  // What happened to the host's call, for an embedder that keeps it (onCall):
  // each said once per room, so a re-render or a second guest says nothing new.
  const told = useRef('')
  useEffect(() => {
    const tell = callsHost().onCall
    if (isGuest || !room || !tell) return
    if ((phase === 'hosting' || phase === 'live') && !told.current.startsWith(room + ':')) { told.current = room + ':started'; tell(room, 'started') }
    if (inCallPeers.length > 0 && told.current === room + ':started') { told.current = room + ':joined'; tell(room, 'joined') }
  }, [phase, room, isGuest, inCallPeers.length])
  // When a peer joins the call, the host sends the current whiteboard(s) so they
  // see scribbles made before they arrived. Everyone else dedupes by id (no-op).
  const prevInCall = useRef(0)
  useEffect(() => {
    const n = inCallPeers.length
    if (!isGuest && n > prevInCall.current) resyncBoards()
    // Re-share existing pins to a fresh joiner (#235) — positions re-broadcast
    // continuously on their own, but a pin is one-shot, so a late arrival would miss
    // it. Everyone resends; receivers dedupe by id. Guarded to growth events only.
    if (n > prevInCall.current) for (const p of pinsRef.current) rtc.current?.broadcast({ t: 'pin', ...p })
    prevInCall.current = n
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCallPeers.length, isGuest])

  function resyncBoards() {
    const boards = [...objects.current.entries()].filter(([, o]) => o.length) as [string, WbObj[]][]
    if (boards.length) rtc.current?.broadcast({ t: 'wb-sync', boards })
    for (const [b, bg] of bgs.current) sendBg(b, bg.id, bg.url)
  }
  function resyncShared() { resyncBoards(); for (const p of pinsRef.current) rtc.current?.broadcast({ t: 'pin', ...p }) }
  function onData(id: string, m: DataMsg) {
    if (m.t === 'chat') { setTypingBy((r) => { if (!r.has(id)) return r; const n = new Map(r); n.delete(id); return n }); setChat((c) => [...c, { id: m.id, from: id, name: m.name, text: m.text, doc: liveDoc(m.doc) }]); notify('c', `${m.name}: ${m.text}`) }
    else if (m.t === 'react') addFloat(m.emoji, m.name)
    else if (m.t === 'typing') setTypingBy((r) => new Map(r).set(id, { name: m.name, at: Date.now() }))
    else if (m.t === 'rec') setRecBy((r) => { const n = new Map(r); if (m.on) n.set(id, { name: m.name, at: Date.now() }); else n.delete(id); return n })
    else if (m.t === 'msg-react') {
      // A remote reaction toggled on a message → notify (like a chat) if chat is closed,
      // but only when it ADDS (not when they remove their reaction).
      const cur = chatRef.current.find((c) => c.id === m.id)
      const wasPresent = !!cur?.reactions?.[m.emoji]?.includes(m.name)
      applyMsgReact(m.id, m.emoji, m.name)
      if (!wasPresent) notify('c', `${m.name} · ${m.emoji}`)
    }
    else if (m.t === 'wb') {
      const bk = m.b || 'board'; const active = bk === boardKeyRef.current
      if (m.op === 'clear') { objects.current.set(bk, []); bgs.current.delete(bk); if (active) redraw() }
      else if (m.op === 'start') { boardOf(bk).push({ id: m.id, kind: 'stroke', pts: [...m.pt], color: m.color, width: m.width, erase: m.erase, wds: [m.w ?? m.width] }); if (active) redraw() }
      else if (m.op === 'point') { const o = boardOf(bk).find((x) => x.id === m.id); if (o && o.kind === 'stroke') { o.pts.push(...m.pt); (o.wds ||= []).push(m.w ?? o.width); if (active) drawLastSeg(o) } }
      else if (m.op === 'text') { boardOf(bk).push(m.obj); if (active) redraw() }
      else if (m.op === 'remove') { objects.current.set(bk, boardOf(bk).filter((x) => x.id !== m.id)); if (active) redraw() }
    }
    else if (m.t === 'wb-bg') {
      // Pieces of one picture, keyed by its id; a newer picture replaces it.
      const key = `${m.b}|${m.id}`; let parts = bgParts.current.get(key)
      if (!parts) { parts = []; bgParts.current.set(key, parts) }
      parts[m.i] = m.part
      if (parts.filter((x) => x != null).length === m.n) {
        bgParts.current.delete(key)
        if (bgs.current.get(m.b)?.id !== m.id) setBg(m.b, m.id, parts.join(''))
      }
    }
    else if (m.t === 'wb-sync') { // a full board snapshot for us (we joined late) — merge by id
      for (const [k, objs] of m.boards) { const arr = boardOf(k); const have = new Set(arr.map((o) => o.id)); for (const o of objs) if (!have.has(o.id)) arr.push(o) }
      redraw()
    }
    else if (m.t === 'view') { if (m.file === '@loc') setView('loc'); else if (m.file) openFile(m.file); else { setView('board'); setSelected('') } }
    // Location sharing (#235): track peers' positions and shared pins.
    else if (m.t === 'geo') setGeos((g) => new Map(g).set(id, { lat: m.lat, lng: m.lng, acc: m.acc }))
    else if (m.t === 'geo-stop') setGeos((g) => { const n = new Map(g); n.delete(id); return n })
    else if (m.t === 'pin') setPins((ps) => (ps.some((p) => p.id === m.id) ? ps : [...ps, { id: m.id, lat: m.lat, lng: m.lng, label: m.label }]))
    else if (m.t === 'pin-remove') setPins((ps) => ps.filter((p) => p.id !== m.id))
    // Contact-request handshake (#229). If we already publish a link, just hand it
    // back (no consent needed — it's already public); otherwise ask the user.
    else if (m.t === 'contact-req') {
      const mine = getMyCallLink()
      if (mine?.code) { rtc.current?.sendTo(id, { t: 'contact-approve', link: mine.code, name: name || s.you }); return }
      setContactReq({ id, name: m.name || nameOf(id) }); notify('p', `${m.name || nameOf(id)} · ${s.askToSave}`)
    }
    else if (m.t === 'contact-approve') {
      setRequestedIds((prev) => { const n = new Set(prev); n.delete(id); return n })
      if (m.link) { addContact(m.link, m.name || nameOf(id)); setToast(s.contactSaved(m.name || nameOf(id))); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 4000) }
    }
    else if (m.t === 'contact-decline') {
      setRequestedIds((prev) => { const n = new Set(prev); n.delete(id); return n })
      setToast(s.contactDeclined(m.name || nameOf(id))); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 4000)
    }
    else if (m.t === 'file-start') incoming.current.set(m.id, { name: m.name, mime: m.mime, parts: [] })
    else if (m.t === 'file-end') {
      const f = incoming.current.get(m.id); if (!f) return
      const url = URL.createObjectURL(new Blob(f.parts, { type: f.mime || 'application/octet-stream' }))
      setFiles((fs) => [...fs, { id: m.id, name: f.name, url, mime: f.mime, from: nameOf(id) }])
      setChat((c) => [...c, { id: m.id, from: id, name: nameOf(id), fileName: f.name, url }])
      incoming.current.delete(m.id)
      openFile(m.id) // a dropped file is selected for everyone
      notify('f', `${nameOf(id)} · ${f.name}`)
    }
  }
  // most recent file-start id per peer receives the chunks (channels are ordered)
  function onFileChunk(id: string, chunk: ArrayBuffer) { const last = [...incoming.current.values()].pop(); void id; if (last) last.parts.push(chunk) }

  function ensureRoom(code: string): CallRoom {
    if (rtc.current) return rtc.current
    const r = new CallRoom(code, {
      onLocal: (st) => setLocal(st),
      onPeerStream: (pid, st) => setPeers((p) => new Map(p).set(pid, st)),
      onLeave: (pid) => {
        // Only announce join/leave once WE'RE in the call (a waiting guest shouldn't
        // hear about the meeting's comings and goings).
        if (knownInCall.current.has(pid)) {
          knownInCall.current.delete(pid)
          const info = rosterRef.current.get(pid)
          if (rtc.current?.inCall) notify('p', `${info?.name || '•'} ${s.left}`)
          // Dropped, but reachable — offer to pull them back (#222).
          if (rtc.current?.inCall && info?.link) setLostPeer({ name: info.name || '•', link: info.link })
        }
        else {
          // A guest who left while still waiting — keep them in the list, marked "left".
          const info = rosterRef.current.get(pid)
          if (info && info.role === 'guest') setLeftWaiters((l) => l.some((w) => w.id === pid) ? l : [...l, { id: pid, name: info.name, at: Date.now() }])
        }
        setPeers((p) => { const n = new Map(p); n.delete(pid); return n }); setRoster((n) => { const m = new Map(n); m.delete(pid); return m }); setGeos((g) => { const n = new Map(g); n.delete(pid); return n })
        setConnectingIds((c) => { if (!c.has(pid)) return c; const n = new Set(c); n.delete(pid); return n })
        setReconnectingIds((c) => { if (!c.has(pid)) return c; const n = new Set(c); n.delete(pid); return n })
        if (phaseRef.current === 'waiting' && !rtc.current?.inCall) setHostLink('none')
      },
      onData, onFileChunk,
      onPeer: (id, state) => {
        // A waiting guest is connected to the host alone, so its only peer IS the
        // host link, and the waiting screen says which step that link is on.
        const guestWaiting = phaseRef.current === 'waiting' && !rtc.current?.inCall
        setConnectingIds((c) => { const n = new Set(c); if (state === 'connecting') n.add(id); else n.delete(id); return n })
        const wasReconnecting = reconnectingRef.current.has(id)
        setReconnectingIds((c) => { if ((state === 'reconnecting') === c.has(id)) return c; const n = new Set(c); if (state === 'reconnecting') n.add(id); else n.delete(id); return n })
        if (state === 'reconnecting') { seen.current.set(id, Date.now()); if (guestWaiting) setHostLink('connecting') }
        else if (state === 'connected') {
          connectedOnce.current = true; if (guestWaiting) setHostLink('connected')
          // Back after a break: whatever was drawn or pinned meanwhile never reached
          // them. Receivers merge by id, so resending everything is harmless.
          if (wasReconnecting) window.setTimeout(() => resyncShared(), 800)
        }
        else if (state === 'connecting') { if (guestWaiting) setHostLink('connecting') }
        else if (state === 'failed') {
          // If they publish a call-me link, offer to ring them back in rather than
          // just reporting the bad news (#222). The failure itself is onPeerFail.
          const info = rosterRef.current.get(id)
          if (info?.link) setLostPeer({ name: info.name || '•', link: info.link })
        }
      },
      // Said out loud, with why and what to try — never a toast, which is gone
      // before anybody reads it, and never silence: a guest whose link to the host
      // failed was left reading "waiting for the host to let you in" for ever.
      onPeerFail: (id, f) => {
        const info = rosterRef.current.get(id)
        // Somebody who was in the call and dropped out after every rebuild failed
        // has simply left, as far as we can tell: they are told so (onLeave) and
        // come back by reopening the link. A red error here helps nobody.
        if (f.wasUp && rtc.current?.inCall) return
        if (phaseRef.current === 'waiting' && !rtc.current?.inCall) { setHostLink('none'); setConnFail({ title: s.failTitle, f }); return }
        if (info?.link && rtc.current?.inCall) return // the lost-peer banner offers to ring them back
        setConnFail({ title: info?.name ? `${s.connectFail} ${info.name}` : s.failGuestTitle, f })
      },
      onRelayed: (ids) => {
        const all = !!rtc.current?.allRelayed
        setRelayed((was) => {
          if (all && !was.all) {
            // Every leg is relayed: the engine has already released the camera
            // and stopped any share, as there is nobody left to send video to.
            setCam(false); setSharing(false); setScreenStream(null)
            setToast(s.relayOn); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 8000)
          }
          if (!ids.length) setRelayDismissed('')
          return { ids, all }
        })
      },
      onPeerInfo: (id, info) => {
        seen.current.set(id, Date.now())
        if (info.inCall && !knownInCall.current.has(id)) { knownInCall.current.add(id); if (rtc.current?.inCall) { notify('p', `${info.name || '•'} ${s.joined}`); osNotify(info.name || '•', s.joined) } }
        setRoster((r2) => new Map(r2).set(id, info))
      },
      onAdmitted: () => setPhase('live'), // rtc enables our media itself
      onMuteNotice: (by, targetId, targetIsMe) => {
        if (targetIsMe) setMic(false)
        const who = targetIsMe ? s.you : (rosterRef.current.get(targetId)?.name || '•')
        setToast(`${by} ${s.mutedBy} ${who}`); setTimeout(() => setToast(''), 3500)
      },
      // The relay closed. If WE already hung up (phase 'ended'), leave that screen
      // as-is — don't overwrite "you left / you ended" with "meeting can't be found".
      onClosed: (by) => { rtc.current = null; if (phaseRef.current === 'ended') return; setEnded({ reason: by === 'host' ? 'hostEnded' : 'closed', count: 0 }); setPhase('ended') },
      // Waiting caller: the busy owner told us to join their current call instead —
      // re-knock in that room (our name is already in sessionStorage).
      onRedirect: (dest) => { try { window.location.assign(`${localePath(locale, callsHost().base)}?code=${dest}&knock=1`) } catch { /* */ } },
      // Waiting caller: the owner declined us, optionally with a note to show.
      onDeclined: (message) => { rtc.current?.close(); rtc.current = null; setEnded({ reason: 'declined', count: 0, message }); setPhase('ended') },
      onPollCycle: (delayMs) => {
        // A poll just finished → hide the spinner, then re-show it once half the
        // wait has passed, so it signals "checking again" only while lobby-waiting.
        window.clearTimeout(recheckT.current); setRecheck(false)
        if (delayMs >= 250 && (phaseRef.current === 'waiting' || phaseRef.current === 'hosting')) {
          recheckT.current = window.setTimeout(() => setRecheck(true), delayMs / 2)
        }
      },
    })
    // So in-call peers can save us as a contact and ring us later (#221).
    try { const mine = getMyCallLink(); if (mine?.code) r.setMyLink(mine.code) } catch { /* */ }
    rtc.current = r
    return r
  }
  function mediaError() { setToast('Camera/mic permission needed'); setTimeout(() => setToast(''), 3000) }
  // Put the room code in the URL so it's shareable and rooms are distinguishable.
  function rememberHost(code: string) { saveName(); try { localStorage.setItem(HOST_KEY, code) } catch { /* */ } }
  // URL for an in-call / invite link vs the bare start page. When the host is
  // debugging, carry ?debug=1 into the invite so a (non-technical) guest lands with
  // diagnostics already on — no need to ask them to tap the bug button.
  const joinPath = (code: string) => {
    const q = new URLSearchParams({ code })
    // This meeting's own link keeps what it says about the meeting.
    if (code === initialRoom) {
      if (startsAt) q.set('at', atParam(startsAt))
      if (details.minutes) q.set('dur', String(details.minutes))
      if (details.title) q.set('title', details.title)
      if (details.by) q.set('by', details.by)
      if (details.with) q.set('with', details.with)
    }
    if (debug) q.set('debug', '1')
    return `${localePath(locale, callsHost().base)}/join?${q.toString().replace(/%3A/g, ':')}`
  }
  const lobbyPath = () => localePath(locale, callsHost().base)

  // Host: start the call right away (others still need to be let in).
  async function startHost() {
    if (noRtc) return
    setBusy(true)
    const code = room || code6(); setRoom(code); rememberHost(code)
    const r = ensureRoom(code); r.enterLobby(name || s.you, true)
    // Desktop: auto-open the Share dialog on start — but NOT when answering a ring
    // (someone is already calling; there's nothing to share). Mobile skips it too.
    try { await r.enableMedia(); setPhase('live'); if (!sharedRef.current && !incomingLink && window.innerWidth > 640) openShareModal(code) } catch { mediaError() } finally { setBusy(false) }
  }
  // Answer an incoming ring: host the room (the tap unlocks the mic) and let the
  // caller in as soon as they knock (answeredRef gates the auto-admit below).
  function answerCall() {
    setAnswered(true); answeredRef.current = true
    // An invite into a live call: knock, and let its host admit us. A fresh ring:
    // host the room ourselves (the tap is also what unlocks the mic).
    if (joinParam) { setForceHost(false); askToJoin() } else startHost()
  }
  // Decline the full incoming ring — open the "send a note" composer first.
  function declineCall() { setDeclineTarget({ room: initialRoom, mode: 'screen' }) }
  // Busy: a ring arrived while we're in a call — surfaced as a banner via the
  // global useIncomingCall hook. Add-to-call redirects the caller into THIS room;
  // Decline opens the note composer aimed at the caller's room.
  useEffect(() => {
    function onRing(e: Event) {
      if (phaseRef.current !== 'live') return
      try {
        const url = (e as CustomEvent<{ url?: string }>).detail?.url || ''
        const p = new URLSearchParams(url.split('?')[1] || '')
        const rm = p.get('code') || ''
        if (rm) setIncomingRing({ room: rm, caller: p.get('caller') || '' })
      } catch { /* */ }
    }
    window.addEventListener('bis-incoming-ring', onRing)
    return () => window.removeEventListener('bis-incoming-ring', onRing)
  }, [])
  // The busy banner has no live channel to the caller's room, so if the caller
  // gives up (hangs up / closes the tab) nothing tells us — auto-dismiss it after a
  // ring's worth of time so it never lingers forever (#190).
  useEffect(() => {
    if (!incomingRing) return
    const t = window.setTimeout(() => setIncomingRing(null), 45_000)
    return () => window.clearTimeout(t)
  }, [incomingRing])
  // Ring a sound while a call is coming in — the full incoming screen OR the busy
  // banner — and stop the moment it's answered/dismissed (#197).
  useEffect(() => {
    const calling = (!!incomingLink && !answered) || !!incomingRing
    if (!calling) return
    const stop = startRingtone()
    return stop
  }, [incomingLink, answered, incomingRing])
  /** Ring a lost peer's call-me link and invite them straight back into THIS room,
   *  holding the door open so their knock doesn't need a manual admit. */
  function reinvite() {
    if (!lostPeer || !room) return
    ringCallLink(lostPeer.link, room, name || 'Someone', true)
    addWindowRef.current = Date.now() + 120_000
    setToast(s.invitedBack(lostPeer.name)); setTimeout(() => setToast(''), 4000)
    setLostPeer(null)
  }
  /** Leave and ring them properly instead — for when the meeting is over anyway. */
  function callLost() {
    if (!lostPeer) return
    window.location.assign(`/call/?c=${lostPeer.link}${lostPeer.name ? `&n=${encodeURIComponent(lostPeer.name)}` : ''}`)
  }
  function addToCall() {
    if (!incomingRing || !room) return
    signalRoom(incomingRing.room, 'redirect', { room })
    addWindowRef.current = Date.now() + 60_000 // auto-admit their knock for a minute
    setToast(s.addingToCall); setTimeout(() => setToast(''), 3500)
    setIncomingRing(null)
  }
  // Send the decline note (canned or custom; may be empty) to the caller's room,
  // then dismiss — leaving a live call intact, or exiting the incoming screen.
  function sendDecline(msg: string) {
    const target = declineTarget
    setDeclineTarget(null)
    if (!target) return
    signalRoom(target.room, 'decline', { msg: msg.slice(0, 200) })
    if (target.mode === 'screen') { try { window.location.assign(localePath(locale, callsHost().base)) } catch { /* */ } }
  }
  // Escape a stale ?room= link: drop the room, become a host, clean the URL.
  function startOwnCall() { if (callsHost().newMeetingPath != null) { newCall(); return } setForceHost(true); setRoom(''); try { history.replaceState(null, '', lobbyPath()) } catch { /* */ } }
  // Guest: knock and wait for the host to admit.
  function askToJoin() {
    if (noRtc) return
    saveName()
    const code = room.trim(); if (!code) return
    missedIdRef.current = code6() // each knock is its own (possibly missed) call
    const r = ensureRoom(code); r.enterLobby(name || s.you, false)
    setConnFail(null); setHostLink('none')
    setPhase('waiting')
  }
  // Host: let a specific waiting guest into the call (going live if needed).
  async function admit(id: string) {
    try { await rtc.current?.admit(id); setPhase('live') } catch { mediaError() }
  }
  // In-call contact controls (#229). Saving a peer who publishes a link is instant;
  // one who doesn't is asked to approve (which claims a link + push for them).
  function addOrAskContact(id: string, info: PeerInfo) {
    if (info.link) { if (contactCodes.has(info.link)) removeContact(info.link); else addContact(info.link, info.name || ''); return }
    if (requestedIds.has(id)) return
    rtc.current?.sendTo(id, { t: 'contact-req', name: name || s.you })
    setRequestedIds((prev) => new Set(prev).add(id))
  }
  async function approveContact() {
    if (!contactReq) return
    const req = contactReq; setContactReq(null)
    // Claim a personal link on THIS device (subscribes push + registers) so they can
    // reach us later, then hand the code back. Denied push → tell them nothing saved.
    const code = await claimCallLink(name || s.you)
    if (code) { rtc.current?.setMyLink(code); setHasCallLink(true); rtc.current?.sendTo(req.id, { t: 'contact-approve', link: code, name: name || s.you }) }
    else { rtc.current?.sendTo(req.id, { t: 'contact-decline', name: name || s.you }); setToast(s.contactNoPush); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 5000) }
  }
  function declineContact() {
    if (contactReq) rtc.current?.sendTo(contactReq.id, { t: 'contact-decline', name: name || s.you })
    setContactReq(null)
  }

  useEffect(() => () => { rtc.current?.leave(); stopLocationWatch() }, [])
  // Call history (#231): clock a call from when we go live to when we leave/it ends,
  // remembering everyone who was in it, and save the entry on the way out — including
  // an unmount mid-call (tab close) or a Back-button pop to the lobby.
  const callStartRef = useRef(0)
  const callNamesRef = useRef<Set<string>>(new Set())
  const callRoleRef = useRef<'host' | 'guest'>('guest')
  const recordCall = useCallback(() => {
    const start = callStartRef.current
    if (!start) return
    callStartRef.current = 0
    const end = Date.now()
    if (end - start < 2000) return // ignore misfires / an instant hang-up
    addCall({ id: `c${start}`, at: start, end, role: callRoleRef.current, names: [...callNamesRef.current] })
  }, [])
  useEffect(() => {
    if (phase === 'live') {
      if (!callStartRef.current) { callStartRef.current = Date.now(); callNamesRef.current = new Set(); callRoleRef.current = isGuest ? 'guest' : 'host' }
    } else recordCall() // any non-live phase (ended, or Back to lobby) closes the entry
  }, [phase, isGuest, recordCall])
  // Accumulate participants throughout the call, so someone who left early still counts.
  useEffect(() => { if (callStartRef.current) for (const [, i] of roster) if (i.inCall && i.name) callNamesRef.current.add(i.name) }, [roster])
  useEffect(() => () => recordCall(), [recordCall])
  // Tell the deploy auto-reload to hold off while we're engaged — including a
  // call-link caller waiting to be connected (#195). Kept out of the cleanup so a
  // phase→phase transition never dips to "not in a call" (which would let a deferred
  // deploy reload mid-connect); only a real unmount clears it.
  useEffect(() => {
    const engaged = phase === 'hosting' || phase === 'waiting' || phase === 'live' || (knockParam && phase === 'lobby')
    setInCall(engaged)
  }, [phase, knockParam])
  useEffect(() => () => setInCall(false), [])

  // Returning host (reloaded the ?room link), or the link owner woken by a ring
  // (?host=1) → re-enter / host the room immediately.
  const autoStarted = useRef(false)
  useEffect(() => {
    // A host reload re-enters immediately; a fresh ring (ownerHost + incomingLink)
    // instead shows the ringing screen and waits for Answer.
    // A scheduled meeting waits for its organiser to press Start: opening the link
    // early is to look at it, not to open the room.
    if (((isHostReturn && (!startsAt || startParam)) || (ownerHost && !incomingLink)) && !autoStarted.current) { autoStarted.current = true; void startHost().finally(() => setAutoStarting(false)) }
    else setAutoStarting(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Hardening (#188): the /join route only makes sense with a code (or a host/ring/
  // knock flag). Landing on a bare /apps/calls/join — no query — is meaningless and,
  // on GitHub Pages, served as the SPA 404 fallback. Clean the URL back to the calls
  // root so a stray /join lands on the normal start screen, not a dead join page.
  useEffect(() => {
    try {
      const p = new URLSearchParams(window.location.search)
      const hasState = initialRoom || p.has('host') || p.has('ring') || p.has('knock')
      if (window.location.pathname.replace(/\/$/, '').endsWith('/join') && !hasState) {
        history.replaceState(null, '', lobbyPath())
      }
    } catch { /* */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A /call visitor (?knock=1) auto-knocks into the room and waits to be let in.
  const autoKnocked = useRef(false)
  useEffect(() => {
    if (knockParam && !autoKnocked.current) { autoKnocked.current = true; askToJoin() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Verify a guest's link before showing the join controls.
  useEffect(() => {
    if (!checking) return
    let alive = true
    roomStatus(initialRoom).then((st) => {
      if (!alive) return
      // A scheduled or known meeting nobody has started yet is an empty room, not an ended one.
      if (st === 'open' || (st === 'missing' && (startsAt || callsHost().pendingRoom === initialRoom))) setChecking(false)
      else { setEnded({ reason: st === 'ended' ? 'hostEnded' : st === 'closed' ? 'closed' : 'gone', count: 0 }); setPhase('ended') }
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Entering a call pushes ONE history entry (the room link), so the browser Back
  // button LEAVES the call and returns to a clean lobby — never a stale ?room= trap.
  const pushedCall = useRef(false)
  useEffect(() => {
    const inCall = phase === 'hosting' || phase === 'waiting' || phase === 'live'
    if (inCall && !pushedCall.current && room) {
      pushedCall.current = true
      try { history.pushState({ bisCall: true }, '', joinPath(room)) } catch { /* */ }
    } else if (!inCall) pushedCall.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, room])
  useEffect(() => {
    const onPop = () => {
      if (!pushedCall.current) return // not in a call → let the browser navigate away normally
      pushedCall.current = false
      rtc.current?.leave(); rtc.current = null; resetLive()
      setForceHost(true); setRoom(''); setPhase('lobby') // land on a clean host lobby
      try { history.replaceState(null, '', lobbyPath()) } catch { /* */ }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // How wide we're painting each peer, per render site. A peer can appear both as a
  // dock tile and (when presenting) on the main stage, so the sender is told the
  // largest of the two — and 0 once they're nowhere on screen, which stops their
  // video reaching us at all (#214).
  const sizes = useRef<Map<string, { tile: number; stage: number }>>(new Map())
  const reportSize = useCallback((id: string, where: 'tile' | 'stage', px: number) => {
    const cur = sizes.current.get(id) || { tile: 0, stage: 0 }
    if (cur[where] === px) return
    cur[where] = px
    sizes.current.set(id, cur)
    rtc.current?.requestSize(id, Math.max(cur.tile, cur.stage))
  }, [])

  // ---- recording ------------------------------------------------------------
  // The recorder is told, once a second, everybody's current tracks; a state
  // change (mute, camera, sharing, a name) or somebody arriving or leaving is
  // an event on its clock. The whiteboard and chat arrive through the room's tap.
  const peersRef = useRef(peers); peersRef.current = peers
  const meRef = useRef({ name, mic, cam, sharing }); meRef.current = { name, mic, cam, sharing }
  const recState = useRef(new Map<string, string>())
  async function startRecording() {
    const r = rtc.current; if (!r || recRef.current) return
    const rec = new MeetingRecorder(r.room, name || s.you)
    await rec.start()
    recRef.current = rec; recState.current.clear()
    // Where the whiteboard already is, so it can be redrawn from the start.
    rec.event('wb-sync', 'me', { boards: [...objects.current.entries()] })
    for (const [b, bg] of bgs.current) rec.event('wb-bg-full', 'me', { b, id: bg.id, url: bg.url })
    rec.event('view', 'me', { view, file: selected })
    r.tap = (from, m) => { if (m.t !== 'rec' && m.t !== 'msg-react' && m.t !== 'typing') recRef.current?.event(m.t, from, m) }
    r.setRecordFloor(640)
    r.broadcast({ t: 'rec', on: true, name: name || s.you })
    setRecording(true)
  }
  async function stopRecording() {
    const rec = recRef.current; if (!rec) return
    recRef.current = null; setRecording(false); setRecFinishing(true)
    const r = rtc.current
    if (r) { r.tap = null; r.setRecordFloor(0); r.broadcast({ t: 'rec', on: false, name: name || s.you }) }
    try {
      const { blob } = await rec.stop()
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
      setRecPkg((old) => { if (old) URL.revokeObjectURL(old.url); return { url: URL.createObjectURL(blob), size: blob.size, file: `meeting-${stamp}.zip` } })
    } finally { setRecFinishing(false) }
  }
  useEffect(() => {
    if (!recording) return
    const tick = () => {
      const rec = recRef.current, r = rtc.current; if (!rec || !r) return
      const me = meRef.current, mine = r.myTracks()
      const sources: RecSource[] = [{ who: 'me', name: me.name || s.you, audio: me.mic ? mine.audio : null, video: mine.video }]
      const states = new Map<string, string>([['me', JSON.stringify({ name: me.name, muted: !me.mic, cam: me.cam, sharing: me.sharing })]])
      for (const [id, st] of peersRef.current) {
        const info = rosterRef.current.get(id); if (!info?.inCall) continue
        sources.push({ who: id, name: info.name, audio: st.getAudioTracks()[0] ?? null, video: st.getVideoTracks()[0] ?? null })
        states.set(id, JSON.stringify({ name: info.name, muted: info.muted, cam: info.cam, sharing: info.sharing }))
      }
      for (const [who, st] of states) if (recState.current.get(who) !== st) { rec.event(recState.current.has(who) ? 'state' : 'join', who, JSON.parse(st)); recState.current.set(who, st) }
      for (const who of [...recState.current.keys()]) if (!states.has(who)) { rec.event('leave', who); recState.current.delete(who) }
      rec.sync(sources)
    }
    tick()
    const iv = window.setInterval(tick, 1000)
    // Said again every few seconds, so somebody who joins later is told too.
    const say = window.setInterval(() => rtc.current?.broadcast({ t: 'rec', on: true, name: meRef.current.name || s.you }), 5000)
    return () => { window.clearInterval(iv); window.clearInterval(say) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording])
  // Somebody else's recording is shown while they keep saying so.
  useEffect(() => {
    if (!recBy.size) return
    const iv = window.setInterval(() => setRecBy((m) => { const n = new Map([...m].filter(([, v]) => Date.now() - v.at < 12_000)); return n.size === m.size ? m : n }), 2000)
    return () => window.clearInterval(iv)
  }, [recBy.size])
  // Typing is said again at most every 2.5 s, and forgotten 4 s after the last.
  function sayTyping(v: string) {
    if (!v.trim() || Date.now() - typingSent.current < 2500) return
    // Only a word that reached somebody starts the wait: typing straight after
    // being let in, before the channel or the roster is ready, would otherwise
    // be lost and not said again for 2.5 s (a typing pill that never showed, on CI).
    if (rtc.current?.broadcast({ t: 'typing', name: name || s.you })) typingSent.current = Date.now()
  }
  useEffect(() => {
    if (!typingBy.size) return
    const iv = window.setInterval(() => setTypingBy((m) => { const n = new Map([...m].filter(([, v]) => Date.now() - v.at < 4000)); return n.size === m.size ? m : n }), 1000)
    return () => window.clearInterval(iv)
  }, [typingBy.size])
  function saveRecordingDone() { setRecPkg((old) => { if (old) URL.revokeObjectURL(old.url); return null }) }
  // The finished recording, to save: in the call, and on the screen after it.
  const recSaveBar = (where: 'bar' | 'ended') => recPkg && (
    <div className={where === 'bar' ? 'flex items-center gap-2.5 px-3 py-2 border-b border-[color:var(--line)] bg-[var(--surface)]' : 'w-full flex items-center gap-2.5 rounded-md px-3 py-2 bg-[color-mix(in_srgb,var(--sp-fg)_10%,transparent)]'} data-testid="call-rec-ready">
      <span className={`text-[0.85rem] leading-snug flex-1 ${where === 'bar' ? 'text-ink' : ''}`}>{s.recReady(`${(recPkg.size / 1e6).toFixed(1)} MB`)}</span>
      <a href={recPkg.url} download={recPkg.file} data-testid="call-rec-save"
        className="flex-none inline-flex items-center h-8 px-3 rounded-md bg-green-600 text-sand-50 text-[0.82rem] font-semibold no-underline hover:bg-green-700">{s.recSave}</a>
      <button type="button" onClick={saveRecordingDone} aria-label={s.close} data-testid="call-rec-dismiss"
        className="flex-none grid place-items-center w-8 h-8 rounded-md bg-transparent border-0 cursor-pointer text-[1.05rem] leading-none opacity-70 hover:opacity-100">✕</button>
    </div>
  )

  function resetLive() { stopLocationWatch(); setPeers(new Map()); setLocal(null); setChat([]); setRoster(new Map()); setGraceEndsAt(null); setFiles([]); setSelected(''); setView('board'); setSharing(false); setScreenStream(null); setShareOpen(false); setGeos(new Map()); setPins([]); setMyGeo(null); setSharingLoc(false); knownInCall.current.clear(); sizes.current.clear(); objects.current.clear(); myStack.current.clear(); setLeftWaiters([]); setLeftSeen(new Set()); knockSeen.current.clear(); setConnFail(null); setHostLink('none'); setConnectingIds(new Set()); setRelayed({ ids: [], all: false }) }
  // `confirmed`: the host has agreed to end it for everyone. With nobody else
  // there (in the call or waiting) there is nobody to end it for, so no question.
  function hangup(confirmed = false) {
    if (!isGuest && !confirmed && (inCallPeers.length > 0 || waiting.length > 0)) { setConfirmEnd(true); return }
    setConfirmEnd(false)
    if (recRef.current) void stopRecording() // what was recorded is kept, offered after the call
    if (!isGuest) {
      // Host leaving ends the meeting for everyone (the relay is marked closed, so
      // every peer's poll returns closed → they're dropped into the ended screen,
      // told it was the organiser who ended it).
      rtc.current?.close('host'); try { localStorage.removeItem(HOST_KEY) } catch { /* */ }
      if (room) { callsHost().onCall?.(room, 'ended'); told.current = '' }
      setEnded({ reason: 'ended', count: 0 }); rtc.current = null; resetLive(); setPhase('ended')
      history.replaceState(null, '', lobbyPath()) // clean URL: a reload (e.g. deploy) lands on the host lobby, not ?code= guest mode
    } else {
      // Guest leaving. If they were actually in the call, show "you left" (with a way
      // back in). If they hung up while still WAITING to be admitted (#191), there's
      // no call to have "left" — offer "Call again" instead of "Rejoin".
      const wasAdmitted = phaseRef.current === 'live'
      const others = inCallPeers.length
      rtc.current?.leave(); rtc.current = null; resetLive()
      // Giving up on a call-link call = a MISSED call for the owner — push it to
      // them (with our name) so it isn't silent (#210).
      if (!wasAdmitted && ringCode && room) reportMissedCall(ringCode, room, name || 'Someone', missedIdRef.current)
      setEnded({ reason: wasAdmitted ? 'left' : 'notadmitted', count: wasAdmitted ? others : 0 }); setPhase('ended')
      history.replaceState(null, '', lobbyPath())
    }
  }
  function rejoin() {
    setEnded({ reason: 'gone', count: 0 }); setPhase('lobby')
    if (isGuest) {
      // Call-link visitor: ring the owner again so a missed call re-notifies them.
      if (ringCode && room) ringCallLink(ringCode, room, name || 'Someone')
      askToJoin()
    } else startHost()
  }
  const newCall = () => window.location.assign(localePath(locale, callsHost().newMeetingPath ?? callsHost().base))
  // Ghosted by a call link (#211): claim a call link of OUR own, then re-send the
  // missed call carrying it. The owner's missed-call list turns into a "Call back"
  // button that simply rings us on our link — the roles swap, no new plumbing.
  async function askCallBack() {
    if (!ringCode || !room || callBackState === 'busy') return
    setCallBackState('busy')
    const mine = await claimCallLink(name || 'Someone')
    if (!mine) { setCallBackState('err'); return }
    const ok = await reportMissedCall(ringCode, room, name || 'Someone', missedIdRef.current, mine)
    setCallBackState(ok ? 'done' : 'err')
  }
  // A caller gave up while we were still being rung: the ringing screen is now
  // pointless — drop back to the lobby, where the missed call is listed (#210).
  useEffect(() => {
    if (!incomingLink || answered) return
    const onMissed = () => { try { window.location.assign(localePath(locale, callsHost().base)) } catch { /* */ } }
    window.addEventListener('bis-call-missed', onMissed)
    return () => window.removeEventListener('bis-call-missed', onMissed)
  }, [incomingLink, answered, locale])

  // Host-disconnect grace (guests only): if the host vanishes, count down 2 minutes
  // — a returning host cancels it; on expiry the meeting is nuked for everyone.
  const [, setGraceTick] = useState(0)
  useEffect(() => {
    if (phase !== 'live') return
    const hasHost = [...roster].some(([, i]) => i.role === 'host' && i.inCall)
    if (hasHost) { hadHost.current = true; setGraceEndsAt((g) => (g ? null : g)) }
    else if (isGuest && hadHost.current) setGraceEndsAt((g) => g ?? Date.now() + 120_000)
  }, [roster, isGuest, phase])
  useEffect(() => {
    if (graceEndsAt == null) return
    const iv = window.setInterval(() => {
      if (Date.now() >= graceEndsAt) { window.clearInterval(iv); rtc.current?.close(); rtc.current = null; setGraceEndsAt(null); setEnded({ reason: 'closed', count: 0 }); setPhase('ended') }
      else setGraceTick((t) => t + 1)
    }, 1000)
    return () => window.clearInterval(iv)
  }, [graceEndsAt])

  // Acquire the device on turn-on and release it on turn-off (so the browser's
  // in-use indicator clears when muted/off). Revert the button if permission is denied.
  async function toggleMic() { const v = !mic; setMic(v); const ok = await rtc.current?.toggleMic(v); if (v && ok === false) setMic(false) }
  const speaking = useSpeaking(local, mic) // flash the mic icon while the local user talks
  // Who's currently talking, across all connected peers (#239). Drives the per-tile
  // highlight and the floating "who's talking" badge on the stage — the latter matters
  // because the video grid lives in the dock, which may be closed or on the chat tab.
  const speakingIds = useSpeakingSet([...peers])
  const speakingNames = inCallPeers.filter(([id]) => speakingIds.has(id)).map(([, i]) => i.name || '•')
  const speakingPill = useLingering(speakingNames, 2500)
  async function toggleCam() {
    const v = !cam
    if (v && govRef.current.paused) govOverride.current = true // asked for video anyway
    if (!v) autoOff.current = false // their choice now, not ours to undo
    // On the relay the press first looks for a direct route (rtc.retryDirect),
    // which takes seconds: say so, or the camera seems to ignore the press.
    const retrying = v && !!rtc.current?.allRelayed
    if (retrying) screenToast(s.camRetry)
    setCam(v); const ok = await rtc.current?.toggleCam(v)
    if (v && ok === false) { setCam(false); if (rtc.current?.allRelayed) screenToast(s.camRelay) }
    else if (retrying && ok) screenToast(s.camDirect)
  }
  useEffect(() => {
    if (phase !== 'live') return
    const w = window as unknown as { __CALL_GOV_LIMITS?: Partial<typeof GOV_LIMITS>; __CALL_LINK_STATS?: LinkSample[] }
    if (w.__CALL_GOV_LIMITS) Object.assign(GOV_LIMITS, w.__CALL_GOV_LIMITS) // test hook: shorter timings
    let stop = false
    const tick = async () => {
      const r = rtc.current
      if (!r || stop) return
      const samples = w.__CALL_LINK_STATS ?? await r.linkSamples() // test hook: an injected link
      const next = stepGov(govRef.current, Date.now(), r.inCallPeers(), samples)
      govRef.current = next; setGov(next)
      if (govOverride.current) return
      if (next.paused && camRef.current) { autoOff.current = true; setCam(false); await r.toggleCam(false) }
      else if (!next.paused && autoOff.current) { autoOff.current = false; setCam(true); if ((await r.toggleCam(true)) === false) setCam(false) }
    }
    const id = window.setInterval(() => { void tick() }, 2000)
    return () => { stop = true; window.clearInterval(id) }
  }, [phase])
  async function videoAnyway() { govOverride.current = true; autoOff.current = false; setCam(true); if ((await rtc.current?.toggleCam(true)) === false) setCam(false) }
  function screenToast(msg: string) { setToast(msg); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 5000) }
  async function toggleScreen() {
    if (sharing) { rtc.current?.stopScreen(); setSharing(false); setScreenStream(null); return }
    // iOS Safari doesn't implement getDisplayMedia at all — say so up front.
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) { screenToast(s.screenUnsupported); return }
    try {
      const st = await rtc.current!.shareScreen()
      setSharing(true); setScreenStream(st); st.getVideoTracks()[0]?.addEventListener('ended', () => { setSharing(false); setScreenStream(null) })
    } catch (e) {
      const err = e as DOMException
      // The user dismissing the OS picker is not an error — stay quiet.
      if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') return
      if (err?.name === 'RelayVoiceOnly') { screenToast(s.screenRelay); return }
      // Otherwise surface the real reason (e.g. NotReadableError, NotSupportedError)
      // so mobile failures are diagnosable instead of silent.
      screenToast(`${s.screenFailed}: ${err?.name || err?.message || 'error'}`)
    }
  }
  // A live document: the editor opens in its own tab (leaving this one would end
  // the call), starts a session and posts its join link here on a BroadcastChannel
  // named for the room; we hand that link to everyone as a chat message. Only a
  // link on THIS site is ever rendered as one, so a peer cannot dress up a link
  // to somewhere else as a shared document.
  function openDoc(k: 'word' | 'excel' | 'slides') {
    const d = callsHost().docs
    if (d) window.open(`/${locale}${d[k]}?call=${encodeURIComponent(room)}`, '_blank', 'noopener')
  }
  useEffect(() => {
    if (phase !== 'live' || !room || typeof BroadcastChannel === 'undefined') return
    const bc = new BroadcastChannel(`bis-call-${room}`)
    bc.onmessage = (e) => {
      const doc = liveDoc((e.data as { doc?: unknown })?.doc)
      if (!doc) return
      const id = oid(), text = `${doc.title}: ${doc.url}`
      rtc.current?.broadcast({ t: 'chat', id, name: name || s.you, text, doc })
      setChat((c) => [...c, { id, from: 'me', name: s.you, text, doc }])
    }
    return () => bc.close()
  }, [phase, room, name, s])
  function sendChat() { const t = msg.trim(); if (!t) return; const id = oid(); rtc.current?.broadcast({ t: 'chat', id, name: name || s.you, text: t }); setChat((c) => [...c, { id, from: 'me', name: s.you, text: t }]); setMsg('') }
  // Live meeting reaction: drift a floating emoji/tag up the stage (with the
  // reactor's name above it) and tell everyone.
  function addFloat(emoji: string, who: string) {
    const id = oid(), x = 8 + Math.random() * 84
    setFloats((f) => [...f, { id, emoji, who, x }])
    window.setTimeout(() => setFloats((f) => f.filter((it) => it.id !== id)), 2500)
  }
  function sendReaction(emoji: string) { const who = name || s.you; addFloat(emoji, who); rtc.current?.broadcast({ t: 'react', emoji, name: who }) }
  // Toggle `who`'s reaction on a message (used both locally and for peers).
  function applyMsgReact(id: string, emoji: string, who: string) {
    setChat((c) => c.map((m) => {
      if (m.id !== id) return m
      const r = { ...(m.reactions || {}) }
      const list = r[emoji] || []
      r[emoji] = list.includes(who) ? list.filter((n) => n !== who) : [...list, who]
      if (r[emoji].length === 0) delete r[emoji]
      return { ...m, reactions: r }
    }))
  }
  function reactToMsg(id: string, emoji: string) { const who = name || s.you; applyMsgReact(id, emoji, who); rtc.current?.broadcast({ t: 'msg-react', id, emoji, name: who }) }
  function pickFiles(fl: FileList | null) {
    if (!fl) return
    let lastId = ''
    for (const f of fl) {
      const id = oid(), url = URL.createObjectURL(f) // shared id → same board key on every peer
      rtc.current?.sendFile(f, id)
      setFiles((fs) => [...fs, { id, name: f.name, url, mime: f.type, from: s.you }])
      setChat((c) => [...c, { id, from: 'me', name: s.you, fileName: f.name, url }])
      lastId = id
    }
    if (lastId) openFile(lastId) // show it to me; peers auto-open it on receipt too
  }
  function openFile(id: string) { setSelected(id); setView('file'); setUnseen((u) => ({ ...u, f: 0 })) }
  // A user switching the main stage (a file, or '' for the whiteboard) switches it
  // for everyone — broadcast so peers follow. Remote 'view' messages call the local
  // setters directly (no rebroadcast).
  function syncView(file: string) {
    if (file === '@loc') setView('loc'); else if (file) openFile(file); else { setView('board'); setSelected('') }
    rtc.current?.broadcast({ t: 'view', file })
  }
  // Live location (#235). Toggle GPS sharing: watchPosition broadcasts our position
  // to in-call peers (coordinates only, P2P), and opening the map switches the shared
  // stage there for everyone — like dropping a file does.
  function stopLocationWatch() {
    if (geoWatch.current != null) { try { navigator.geolocation.clearWatch(geoWatch.current) } catch { /* */ } geoWatch.current = undefined }
  }
  function toggleLocation() {
    if (sharingLoc) { stopLocationWatch(); setSharingLoc(false); setMyGeo(null); rtc.current?.broadcast({ t: 'geo-stop' }); return }
    if (typeof navigator === 'undefined' || !navigator.geolocation) { screenToast(s.locUnsupported); return }
    setSharingLoc(true)
    geoWatch.current = navigator.geolocation.watchPosition(
      (pos) => { const g = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }; setMyGeo(g); rtc.current?.broadcast({ t: 'geo', ...g }) },
      () => { screenToast(s.locDenied); stopLocationWatch(); setSharingLoc(false); setMyGeo(null) },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
    )
  }
  function openLocation() { syncView('@loc') }
  function dropPin(lat: number, lng: number) {
    const pin: GeoPin = { id: `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`, lat, lng, label: name || s.you }
    setPins((ps) => [...ps, pin]); rtc.current?.broadcast({ t: 'pin', ...pin })
  }
  function removePin(id: string) { setPins((ps) => ps.filter((p) => p.id !== id)); rtc.current?.broadcast({ t: 'pin-remove', id }) }
  // Reading a code aloud is how two people rule out a relay in the middle (safety.ts).
  const [verify, setVerify] = useState<{ name: string; code: string | null } | null>(null)
  async function openVerify(id: string) {
    setVerify({ name: nameOf(id), code: null })
    const code = await rtc.current?.safetyCode(id) ?? null
    setVerify((v) => v && { ...v, code: code ?? '' })
  }
  function forceMute(id: string) { rtc.current?.forceMute(id); setToast(`${name || s.you} ${s.mutedBy} ${nameOf(id)}`); setTimeout(() => setToast(''), 3500) }
  const seenPanel = (m: 'p' | 'c' | 'r') => { if (m === 'p') setUnseen((u) => ({ ...u, p: 0 })); else if (m === 'c') setUnseen((u) => ({ ...u, c: 0 })) }
  // Open a dock mode (participants / chat / reactions), or close it if it's already showing.
  function toggleMode(m: 'p' | 'c' | 'r') { setDockMode((cur) => (cur === m ? null : m)); seenPanel(m) }
  // Keyboard shortcuts (live only): M mute · W whiteboard · S screen · F file · C chat · P/A participants.
  const kbd = useRef<{ live: boolean; act: Record<string, () => void> }>({ live: false, act: {} })
  kbd.current = { live: phase === 'live', act: {
    M: () => toggleMic(), W: () => { setView('board'); setSelected('') }, S: () => toggleScreen(),
    F: () => fileRef.current?.click(), C: () => toggleMode('c'), P: () => toggleMode('p'), A: () => toggleMode('p'),
  } }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!kbd.current.live || e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      const fn = kbd.current.act[e.key.toUpperCase()]
      if (fn) { e.preventDefault(); fn() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  function deleteFile(id: string) {
    const gone = files.find((f) => f.id === id); if (gone) URL.revokeObjectURL(gone.url)
    objects.current.delete(`f:${id}`); myStack.current.delete(`f:${id}`) // drop its whiteboard
    const rest = files.filter((f) => f.id !== id)
    setFiles(rest)
    if (rest.length === 0) { setView('board'); setSelected('') } // last file → back to whiteboard
    else if (selected === id) setSelected(rest[0].id)
  }

  // ---- whiteboard ----
  // Coordinates are centred and aspect-preserving: the shorter side spans [-0.5,0.5]
  // and the longer side extends beyond, so a stroke looks the same shape on every
  // screen. Each client sees a different window; the non-common area is faded.
  const halfExtents = (a: number) => [0.5 * Math.max(a, 1), 0.5 * Math.max(1 / a, 1)] as const
  function wbPt(e: React.PointerEvent) {
    const c = wbRef.current!; const r = c.getBoundingClientRect()
    const [hx, hy] = halfExtents(r.width / r.height)
    return { x: ((e.clientX - r.left) / r.width - 0.5) * 2 * hx, y: ((e.clientY - r.top) / r.height - 0.5) * 2 * hy }
  }
  function mapper(c: HTMLCanvasElement) {
    const [hx, hy] = halfExtents(c.width / c.height); const sc = Math.min(c.width, c.height)
    return { sc, px: (u: number) => (u / (2 * hx) + 0.5) * c.width, py: (v: number) => (v / (2 * hy) + 0.5) * c.height }
  }
  // Width (board fraction) at point index i, falling back to the constant base.
  const segW = (o: Extract<WbObj, { kind: 'stroke' }>, i: number) => (o.wds?.[i] ?? o.width)
  // Draw one smoothed, variable-width segment "around" point index i (quadratic
  // through the midpoints of (i-1,i-2)…(i-1,i), so speed-tapered widths blend).
  function strokeSeg(x: CanvasRenderingContext2D, m: ReturnType<typeof mapper>, o: Extract<WbObj, { kind: 'stroke' }>, i: number) {
    const P = (k: number): [number, number] => [m.px(o.pts[2 * k]), m.py(o.pts[2 * k + 1])]
    x.beginPath(); x.lineWidth = Math.max(0.75, segW(o, i) * m.sc)
    if (i >= 2) {
      const [ax, ay] = P(i - 2), [bx, by] = P(i - 1), [cx, cy] = P(i)
      x.moveTo((ax + bx) / 2, (ay + by) / 2); x.quadraticCurveTo(bx, by, (bx + cx) / 2, (by + cy) / 2)
    } else { const [ax, ay] = P(0), [bx, by] = P(1); x.moveTo(ax, ay); x.lineTo(bx, by) }
    x.stroke()
  }
  function drawObj(x: CanvasRenderingContext2D, m: ReturnType<typeof mapper>, o: WbObj) {
    if (o.kind === 'stroke') {
      x.save(); if (o.erase) x.globalCompositeOperation = 'destination-out'
      x.strokeStyle = o.color; x.fillStyle = o.color; x.lineCap = 'round'; x.lineJoin = 'round'
      const n = o.pts.length / 2
      if (n <= 1) { const r = Math.max(0.5, (segW(o, 0) * m.sc) / 2); x.beginPath(); x.arc(m.px(o.pts[0]), m.py(o.pts[1]), r, 0, Math.PI * 2); x.fill() } // a dot
      else for (let i = 1; i < n; i++) strokeSeg(x, m, o, i)
      x.restore()
    } else {
      x.save(); x.translate(m.px(o.u), m.py(o.v)); x.rotate(((o.rot || 0) * Math.PI) / 180)
      const fs = Math.max(10, o.size * m.sc)
      x.fillStyle = o.color; x.font = `600 ${fs}px ${WB_FONT}`; x.textBaseline = 'top'
      const maxW = o.w ? o.w * m.sc : Infinity
      const lines = wrapLines(x, o.text, maxW)
      lines.forEach((ln, i) => x.fillText(ln, TXT_PAD, TXT_PAD + i * fs * 1.3)) // TXT_PAD matches the editor's inset
      x.restore()
    }
  }
  function drawLastSeg(o: WbObj) {
    if (o.kind !== 'stroke') return; const c = wbRef.current; if (!c) return; const x = c.getContext('2d'); if (!x) return
    const m = mapper(c); const n = o.pts.length / 2; if (n < 2) return
    x.save(); if (o.erase) x.globalCompositeOperation = 'destination-out'
    x.strokeStyle = o.color; x.lineCap = 'round'; x.lineJoin = 'round'
    strokeSeg(x, m, o, n - 1); x.restore()
  }
  // Per-board object/undo lists (created on first use).
  const boardOf = (key: string) => { let a = objects.current.get(key); if (!a) { a = []; objects.current.set(key, a) } return a }
  const stackOf = (key: string) => { let a = myStack.current.get(key); if (!a) { a = []; myStack.current.set(key, a) } return a }
  function redraw() {
    drawBg()
    const c = wbRef.current; if (!c) return; const x = c.getContext('2d'); if (!x) return
    // Text being edited is drawn by its editor, not twice.
    const editing = draftRef.current?.id
    const m = mapper(c); x.clearRect(0, 0, c.width, c.height); for (const o of boardOf(boardKeyRef.current)) if (o.id !== editing) drawObj(x, m, o)
  }
  // The placed text under a pointer, topmost first: its box as drawObj lays it
  // out, rotated with it, and a few pixels of slack for a finger.
  function textAt(e: React.PointerEvent): Extract<WbObj, { kind: 'text' }> | null {
    const c = wbRef.current; const x = c?.getContext('2d'); if (!c || !x) return null
    const r = c.getBoundingClientRect(), m = mapper(c), slack = e.pointerType === 'touch' ? 12 : 4
    const arr = boardOf(boardKeyRef.current)
    for (let i = arr.length - 1; i >= 0; i--) {
      const o = arr[i]; if (o.kind !== 'text') continue
      const dx = e.clientX - r.left - m.px(o.u), dy = e.clientY - r.top - m.py(o.v)
      const a = (-(o.rot || 0) * Math.PI) / 180
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a)
      const fs = Math.max(10, o.size * m.sc)
      x.save(); x.font = `600 ${fs}px ${WB_FONT}`
      const lines = wrapLines(x, o.text, o.w ? o.w * m.sc : Infinity)
      const w = Math.max(...lines.map((ln) => x.measureText(ln).width)) + 2 * TXT_PAD
      x.restore()
      const h = lines.length * fs * 1.3 + 2 * TXT_PAD
      if (lx >= -slack && lx <= w + slack && ly >= -slack && ly <= h + slack) return o
    }
    return null
  }
  // Reopen placed text in the editor: move, turn, resize, recolour or retype it.
  // It stays on the board (and on everyone else's) until the edit is committed.
  function editText(o: Extract<WbObj, { kind: 'text' }>) {
    finishDraft(); setTool('text'); setPenColor(o.color)
    const d: TextDraft = { u: o.u, v: o.v, size: o.size, rot: o.rot || 0, w: o.w || DEFAULT_TW, text: o.text, id: o.id }
    draftRef.current = d; setDraft(d); setTextSize(o.size); redraw()
  }
  // The picture's SHORTER side spans the board's unit [-0.5, 0.5], so it covers
  // the square every screen shows, in the same place on every screen; what
  // runs past that is cut off on narrower screens, as the fade says.
  function drawBg() {
    const c = wbBgRef.current, w = wbRef.current; if (!c || !w) return
    if (c.width !== w.width || c.height !== w.height) { c.width = w.width; c.height = w.height }
    const x = c.getContext('2d'); if (!x) return
    x.clearRect(0, 0, c.width, c.height)
    const bg = bgs.current.get(boardKeyRef.current); const img = bg?.img
    if (!img || !img.complete || !img.naturalWidth) return
    const m = mapper(c), a = img.naturalWidth / img.naturalHeight
    const hw = a >= 1 ? a / 2 : 0.5, hh = a >= 1 ? 0.5 : 0.5 / a
    x.drawImage(img, m.px(-hw), m.py(-hh), m.px(hw) - m.px(-hw), m.py(hh) - m.py(-hh))
  }
  function setBg(board: string, id: string, url: string) {
    if (!url) { bgs.current.delete(board); drawBg(); return }
    const img = new Image(); img.onload = () => { if (bgs.current.get(board)?.id === id) drawBg() }; img.src = url
    bgs.current.set(board, { id, url, img })
    drawBg()
  }
  const BG_PART = 60_000
  function sendBg(board: string, id: string, url: string, to?: string) {
    const n = Math.max(1, Math.ceil(url.length / BG_PART))
    for (let i = 0; i < n; i++) {
      const msg: DataMsg = { t: 'wb-bg', b: board, id, i, n, part: url.slice(i * BG_PART, (i + 1) * BG_PART) }
      if (to) rtc.current?.sendTo(to, msg); else rtc.current?.broadcast(msg)
    }
  }
  // A picture as the board's background: the board is cleared first (a new
  // background is a new page), then the picture is shrunk to what a board can
  // show and sent to everyone in the call.
  async function pickBoardBg(f: File | undefined) {
    if (!f) return
    const bmp = await decodeImage(f)
    if (!bmp) { setToast(await whyUnreadable(f, locale)); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(''), 4000); return }
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height))
    const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k)
    cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height); bmp.close()
    const url = cv.toDataURL('image/jpeg', 0.82), board = boardKeyRef.current, id = oid()
    clearBoard()
    setBg(board, id, url); sendBg(board, id, url)
  }
  // Drop an editable text box on the board (commit any open one first).
  function placeText(u: number, v: number) { finishDraft(); setTool('text'); setDraft({ u, v, size: textSize, rot: 0, w: DEFAULT_TW, text: '' }) }
  // A stroke aborted mid-draw (a second finger landed → pinch-zoom): remove the
  // partial stroke locally + for peers, and release any capture so the browser zooms.
  function cancelStroke() {
    for (const pid of pointers.current) { try { wbRef.current?.releasePointerCapture(pid) } catch { /* not captured */ } }
    const d = drawing.current; if (!d) return
    const arr = boardOf(d.board); const i = arr.findIndex((o) => o.id === d.obj.id); if (i >= 0) arr.splice(i, 1)
    const st = stackOf(d.board); const si = st.lastIndexOf(d.obj.id); if (si >= 0) st.splice(si, 1)
    rtc.current?.broadcast({ t: 'wb', op: 'remove', id: d.obj.id, b: d.board })
    drawing.current = null; redraw()
  }
  function wbDown(e: React.PointerEvent) {
    if (e.pointerType === 'touch') {
      pointers.current.add(e.pointerId)
      // Pinch-zoom beats multi-finger drawing: a 2nd finger cancels the stroke and
      // hands the gesture to the browser (canvas has touch-action: pinch-zoom).
      if (pointers.current.size > 1) { cancelStroke(); return }
    }
    // Text tool: a tap on placed text opens it again; anywhere else starts new text.
    if (tool === 'text') { const hit = textAt(e); if (hit) { editText(hit); return } const p = wbPt(e); placeText(p.x, p.y); return }
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    const board = boardKeyRef.current
    const p = wbPt(e); const id = oid(); const erase = tool === 'eraser'
    const o: Extract<WbObj, { kind: 'stroke' }> = { id, kind: 'stroke', pts: [p.x, p.y], color: erase ? '#000' : penColor, width: penW, erase, wds: [penW] }
    boardOf(board).push(o); stackOf(board).push(id); drawing.current = { board, obj: o }
    lastPt.current = { x: e.clientX, y: e.clientY, t: e.timeStamp }
    rtc.current?.broadcast({ t: 'wb', op: 'start', id, pt: [p.x, p.y], color: o.color, width: penW, erase, w: penW, b: board })
  }
  // Taper the brush with pointer speed (px/ms): slow = thick (up to 1.25× base),
  // fast = thin (down to 0.4× base) — the "living pen" feel from the signature pad.
  function speedWidth(e: React.PointerEvent, base: number) {
    const prev = lastPt.current; if (!prev) return base
    const speed = Math.hypot(e.clientX - prev.x, e.clientY - prev.y) / Math.max(1, e.timeStamp - prev.t)
    const mul = Math.max(0.4, Math.min(1.25, 1.25 - speed * 0.55))
    return base * mul
  }
  function wbMove(e: React.PointerEvent) {
    if (e.pointerType === 'touch' && pointers.current.size > 1) return // pinch in progress
    const d = drawing.current; if (!d) return; const o = d.obj
    const p = wbPt(e); const w = speedWidth(e, o.width)
    o.pts.push(p.x, p.y); (o.wds ||= []).push(w); lastPt.current = { x: e.clientX, y: e.clientY, t: e.timeStamp }
    drawLastSeg(o); rtc.current?.broadcast({ t: 'wb', op: 'point', id: o.id, pt: [p.x, p.y], w, b: d.board })
  }
  function wbUp(e?: React.PointerEvent) { if (e) pointers.current.delete(e.pointerId); drawing.current = null }
  function commitDraft(d: TextDraft) {
    const t = d.text.trim()
    const board = boardKeyRef.current
    // An edit replaces the text it reopened, in its place in the stacking
    // order; emptied, the text is gone. Peers hear remove-then-text, in order.
    let at = -1
    if (d.id) {
      const arr = boardOf(board); at = arr.findIndex((o) => o.id === d.id)
      if (at >= 0) arr.splice(at, 1)
      const st = stackOf(board); const si = st.lastIndexOf(d.id); if (si >= 0) st.splice(si, 1)
      rtc.current?.broadcast({ t: 'wb', op: 'remove', id: d.id, b: board })
    }
    if (!t) { redraw(); return }
    const o: WbObj = { id: oid(), kind: 'text', u: d.u, v: d.v, text: t, color: penColor, size: d.size, rot: d.rot, w: d.w }
    if (at >= 0) boardOf(board).splice(at, 0, o); else boardOf(board).push(o)
    stackOf(board).push(o.id); rtc.current?.broadcast({ t: 'wb', op: 'text', obj: o, b: board }); redraw()
  }
  // Commit the current draft (if it has text) and close it. Called on blur / new box.
  function finishDraft() { const d = draftRef.current; draftRef.current = null; if (d) { commitDraft(d); setDraft(null) } }
  // Escape: new text is dropped; reopened text goes back as it was.
  function cancelDraft() { const reopened = !!draftRef.current?.id; draftRef.current = null; setDraft(null); if (reopened) redraw() }
  const upd = (patch: Partial<TextDraft>) => setDraft((d) => { if (!d) return d; const n = { ...d, ...patch }; draftRef.current = n; return n })
  // Board→screen (client px, relative to the canvas box) for positioning the text editor.
  function b2s(u: number, v: number) {
    const c = wbRef.current; if (!c) return { x: 0, y: 0, sc: 1 }
    const w = c.clientWidth, h = c.clientHeight; const [hx, hy] = halfExtents(w / h)
    return { x: (u / (2 * hx) + 0.5) * w, y: (v / (2 * hy) + 0.5) * h, sc: Math.min(w, h) }
  }
  // Drag a text handle: move the anchor, rotate (snapped to 45°), or set the wrap width.
  function dragText(e: React.PointerEvent, mode: 'move' | 'rotate' | 'width') {
    e.preventDefault(); e.stopPropagation()
    const c = wbRef.current, d0 = draftRef.current; if (!c || !d0) return
    const sc = Math.min(c.clientWidth, c.clientHeight)
    const sx = e.clientX, sy = e.clientY
    const r = c.getBoundingClientRect(); const a = b2s(d0.u, d0.v); const cx = r.left + a.x, cy = r.top + a.y
    const rad = (d0.rot * Math.PI) / 180
    const move = (ev: PointerEvent) => {
      if (mode === 'move') upd({ u: d0.u + (ev.clientX - sx) / sc, v: d0.v + (ev.clientY - sy) / sc })
      else if (mode === 'rotate') { const raw = (Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180) / Math.PI + 90; const near = Math.round(raw / 45) * 45; upd({ rot: Math.abs(raw - near) <= 5 ? near : raw }) } // snap only within 5° of a 45° angle
      else { const localDx = (ev.clientX - sx) * Math.cos(rad) + (ev.clientY - sy) * Math.sin(rad); upd({ w: Math.max(0.08, Math.min(1.6, d0.w + localDx / sc)) }) }
    }
    const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up) }
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', up)
  }
  function bumpTextSize(delta: number) {
    const d = draftRef.current; if (!d) return
    const size = Math.min(0.14, Math.max(0.014, d.size + delta)); setTextSize(size); upd({ size })
  }
  function undo() { const board = boardKeyRef.current; const id = stackOf(board).pop(); if (!id) return; objects.current.set(board, boardOf(board).filter((o) => o.id !== id)); redraw(); rtc.current?.broadcast({ t: 'wb', op: 'remove', id, b: board }) }
  function clearBoard(broadcast = true) { const board = boardKeyRef.current; objects.current.set(board, []); myStack.current.set(board, []); bgs.current.delete(board); redraw(); if (broadcast) rtc.current?.broadcast({ t: 'wb', op: 'clear', b: board }) }
  // Size the whiteboard to its container in the live layout, and on resize.
  useEffect(() => {
    if (phase !== 'live') return
    const fit = () => { const c = wbRef.current; if (!c) return; if (c.width !== c.clientWidth || c.height !== c.clientHeight) { c.width = c.clientWidth; c.height = c.clientHeight }; const a = c.clientWidth / (c.clientHeight || 1); setSelfAspect(a); rtc.current?.setAspect(a); redraw() }
    // Observed, not just on window resize: a banner appearing above the board
    // shrinks it without resizing the window, and the drawing was then stretched
    // into the smaller box at the old pixel size.
    const t = window.setTimeout(fit, 30); window.addEventListener('resize', fit)
    const c = wbRef.current
    const ro = c && typeof ResizeObserver === 'function' ? new ResizeObserver(() => fit()) : null
    if (c) ro?.observe(c)
    return () => { window.clearTimeout(t); window.removeEventListener('resize', fit); ro?.disconnect() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, view, selected, sharing, roster, dockMode, files.length])

  useEffect(() => { draftRef.current = draft }, [draft])
  // Auto-grow the text box to fit its wrapped content (on text/width/size change).
  useEffect(() => { const el = textInputRef.current; if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px` } }, [draft?.text, draft?.w, draft?.size])
  // Focus the text box a tick after it opens (autoFocus gets blurred by the click
  // that placed it, since the canvas isn't focusable). Ignore that first blur —
  // for every box, including one that replaces another: the tap that reopens
  // placed text blurs the box before it, and must not commit the reopened one.
  useEffect(() => {
    textReady.current = false
    if (!draft) return
    const t = window.setTimeout(() => { textReady.current = true; textInputRef.current?.focus() }, 60)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.u, draft?.v])

  // A screen-share gets a fresh annotation whiteboard on top (and back to a clean
  // board when it ends). Everyone observes the same share state, so all clear.
  // (Per-board whiteboards mean a screen-share gets its own 'screen' board; no need
  // to wipe the pure board when sharing starts.)

  async function shareInvite(code = room) {
    const url = `${callsHost().site}${joinPath(code)}`
    try {
      const { makeInvite } = await import('./invite')
      const blob = await makeInvite(url, code, locale === 'ar')
      const file = new File([blob], `call-${code}.png`, { type: 'image/png' })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nav = navigator as any
      if (nav.canShare && nav.canShare({ files: [file] })) await nav.share({ files: [file], text: url })
      else { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click() }
    } catch { /* share cancelled */ }
  }
  // Open the share modal (QR + link + native share). Works before a call too: if
  // there's no room yet we quietly become the host (sharing without joining).
  async function openShareModal(existing?: string) {
    sharedRef.current = true
    let code = existing || room
    if (!code) { code = code6(); setRoom(code); rememberHost(code); ensureRoom(code).enterLobby(name || s.you, true); setPhase('hosting') }
    const url = `${callsHost().site}${joinPath(code)}`
    setShareUrl(url); setShareQr(''); setCopiedShare(false); setShareOpen(true)
    try { const QR = (await import('qrcode')).default; setShareQr(await QR.toDataURL(url, { margin: 1, width: 320, color: { dark: callsHost().brand.qr, light: '#ffffff' } })) } catch { /* offline */ }
  }
  async function copyShareUrl() { try { await navigator.clipboard.writeText(shareUrl); setCopiedShare(true); setTimeout(() => setCopiedShare(false), 1500) } catch { /* */ } }
  const invite = () => openShareModal()

  const shareModal = shareOpen ? createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-4 max-[520px]:p-0" onClick={() => setShareOpen(false)} data-testid="call-share-modal">
      <div className="relative w-full max-w-[23rem] max-[520px]:max-w-none max-[520px]:h-full max-[520px]:rounded-none rounded-2xl bg-green-700 text-sand-100 shadow-[var(--shadow-lg)] p-6 flex flex-col gap-4 items-center" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={() => setShareOpen(false)} aria-label={s.leave} data-testid="call-share-close" className="absolute top-3 end-3 w-9 h-9 grid place-items-center rounded-md bg-transparent border-0 text-sand-100/70 hover:text-sand-100 hover:bg-white/10 cursor-pointer text-[1.25rem] leading-none">✕</button>
        <h3 className="w-full font-display text-[1.15rem] text-sand-100 pe-8">{s.shareInvite}</h3>
        {/* On mobile fullscreen, centre the QR + actions below the top-pinned header. */}
        <div className="w-full flex flex-col items-center gap-4 max-[520px]:flex-1 max-[520px]:justify-center">
          <div className="w-56 h-56 grid place-items-center rounded-xl bg-white p-2.5 shadow-inner">
            {shareQr ? <img src={shareQr} alt="QR" className="w-full h-full" data-testid="call-share-qr" /> : <span className="text-ink-faint text-[0.85rem]">…</span>}
          </div>
          <button type="button" onClick={copyShareUrl} data-testid="call-share-copy"
            className="w-full h-11 rounded-md bg-white/10 text-sand-100 font-medium text-[0.9rem] flex items-center justify-center gap-2 hover:bg-white/20 border border-sand-100/25 cursor-pointer [&_svg]:w-4 [&_svg]:h-4">
            {copiedShare ? <span className="text-green-400 font-bold" aria-hidden="true">✓</span> : <CopyIcon />} {copiedShare ? s.copyDone : s.copy}
          </button>
          <button type="button" onClick={() => shareInvite()} data-testid="call-share-do"
            className="w-full h-11 rounded-md bg-sand-100 text-green-700 font-semibold flex items-center justify-center gap-2 hover:bg-white border-0 cursor-pointer [&_svg]:w-4 [&_svg]:h-4"><ShareIcon /> {s.shareQrUrl}</button>
        </div>
      </div>
    </div>, document.body) : null

  // The setup/ended "front door" — a green panel that now lives INSIDE the site
  // chrome (global header + footer via Layout), not a full-screen portal. It fills
  // at least the viewport minus the sticky header (68px desktop / 60px mobile).
  // Full-bleed: break out of ToolPage's centred `.wrap` (horizontal) and cancel its
  // vertical padding, so the green panel reaches every edge between header + footer.
  const greenWrap = 'bg-[var(--sp-bg)] text-[color:var(--sp-fg)] flex flex-col items-center justify-center px-6 py-14 w-screen mx-[calc(50%-50vw)] my-[calc(clamp(1.5rem,4vw,2.5rem)*-1)] min-h-[calc(100dvh-68px)] max-[560px]:min-h-[calc(100dvh-60px)]'
  const cream = 'w-full h-12 rounded-md bg-[var(--sp-cta)] text-[color:var(--sp-cta-fg)] font-semibold text-[0.95rem] flex items-center justify-center gap-2 hover:bg-[var(--sp-cta-hover)] disabled:opacity-60 disabled:hover:bg-[var(--sp-cta)] border-0 cursor-pointer transition-colors'
  // The name, asked once the person is waiting or in the call (askNameFirst: false).
  // 'dark' sits on the waiting panel; 'bar' is docked under the call's toolbar.
  const nameForm = (tone: 'dark' | 'bar') => (
    <form data-testid="call-name-ask" onSubmit={(e) => { e.preventDefault(); answerName() }}
      className={tone === 'dark' ? 'w-full max-w-[22rem] flex flex-col gap-2' : 'flex flex-wrap items-center gap-2 px-3 py-2 border-b border-[color:var(--line)] bg-[color-mix(in_srgb,var(--color-green-400)_14%,var(--surface))]'}>
      <label htmlFor="call-name-ask-input" className={tone === 'dark' ? 'text-[0.85rem] text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)] text-center' : 'text-[0.9rem] font-medium text-ink'}>{s.askName}</label>
      <div className={`flex gap-2 ${tone === 'dark' ? 'w-full' : 'flex-1 min-w-[14rem]'}`}>
        <input id="call-name-ask-input" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} placeholder={s.yourName} autoComplete="name" maxLength={60} data-testid="call-name-ask-input"
          className="flex-1 min-w-0 h-10 px-3 rounded-md border border-[color:var(--line)] bg-[var(--surface)] text-ink text-[0.95rem]" />
        <button type="submit" disabled={!nameDraft.trim()} data-testid="call-name-ask-save"
          className={`h-10 px-4 rounded-md border-0 font-semibold text-[0.9rem] cursor-pointer disabled:opacity-50 ${tone === 'dark' ? 'bg-[var(--sp-cta)] text-[color:var(--sp-cta-fg)]' : 'bg-green-600 text-sand-50'}`}>{s.saveName}</button>
        <button type="button" onClick={() => setNameAsk(false)} data-testid="call-name-ask-dismiss"
          className={`h-10 px-3 rounded-md bg-transparent border-0 text-[0.85rem] cursor-pointer ${tone === 'dark' ? 'text-[color:color-mix(in_srgb,var(--sp-fg)_70%,transparent)] hover:text-[color:var(--sp-fg)]' : 'text-ink-soft hover:text-ink'}`}>{s.notNow}</button>
      </div>
    </form>
  )
  const ghost = 'w-full h-11 rounded-md bg-[color-mix(in_srgb,var(--sp-fg)_10%,transparent)] text-[color:var(--sp-fg)] font-medium text-[0.9rem] flex items-center justify-center gap-2 hover:bg-[color-mix(in_srgb,var(--sp-fg)_20%,transparent)] border border-[color:color-mix(in_srgb,var(--sp-fg)_25%,transparent)] cursor-pointer transition-colors'
  const ringing = !!incomingLink && !answered
  // Incoming screen: the phone bounces instead of pulsing (#189). Other green
  // screens (ended/waiting) keep it still — `ringing` is only true while an
  // unanswered ring is on screen.
  // A meeting's screen says what the meeting is and nothing else (host.ts).
  const splash = callsHost().meetingSplash && !!initialRoom
  const splashLogo = callsHost().splashLogo
  const phoneLogo = splashLogo
    ? <img src={splashLogo} alt="" width={96} height={96} data-testid="call-splash-logo" className={`w-24 h-24 shrink-0 ${ringing ? '[animation:bis-bounce-y_1s_ease-in-out_infinite]' : ''}`} />
    : <EndCallIcon className={`w-24 h-24 text-[color:var(--sp-fg)] shrink-0 ${ringing ? '[animation:bis-bounce-y_1s_ease-in-out_infinite]' : ''}`} />
  const declineComposerEl = declineTarget ? (
    <DeclineComposer title={s.declineMsgTitle} canned={s.cannedDecline} placeholder={s.customMsgPh} sendLabel={s.sendAndDecline} justLabel={s.justDecline} cancelLabel={s.cancel} onSend={sendDecline} onCancel={() => setDeclineTarget(null)} />
  ) : null
  // A peer asked to be saved as a contact but publishes no link — get explicit
  // consent before claiming a link + push on their behalf (#229).
  const contactReqEl = contactReq ? (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/50" onClick={declineContact} data-testid="call-contact-req">
      <div className="w-full sm:max-w-[26rem] bg-paper text-ink border-t sm:border border-[color:var(--line-soft)] sm:rounded-lg p-4 flex flex-col gap-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-[0.98rem] font-semibold leading-snug">{s.contactReqTitle(contactReq.name || '•')}</p>
        <p className="text-[0.85rem] text-ink-soft leading-relaxed">{s.contactReqBody}</p>
        <div className="flex items-center gap-2">
          <Button variant="primary" onClick={approveContact} data-testid="call-contact-approve">{s.contactApprove}</Button>
          <button type="button" onClick={declineContact} data-testid="call-contact-decline" className="ms-auto text-[0.82rem] text-ink-faint hover:text-ink bg-transparent border-0 cursor-pointer">{s.contactDeclineBtn}</button>
        </div>
      </div>
    </div>
  ) : null
  // A call-link caller retries by CALLING the owner again (named, if known) — a plain
  // "Rejoin/Call again" for anyone else (#199, #193).
  const callAgainLabel = ringCode && linkOwnerName ? s.callNameAgain(linkOwnerName) : s.callAgain

  // Starting by itself: the conference view's frame, with a spinner, until the
  // call is live. Should starting fail (no microphone), the start screen below
  // takes over with its message, as it would after a press.
  if (autoStarting && phase !== 'live' && phase !== 'ended') {
    return createPortal(
      <div className="fixed inset-0 z-[80] flex flex-col items-center justify-center gap-4 bg-[var(--bg)] text-ink" data-testid="call-connecting">
        <span className="w-9 h-9 rounded-full border-[3px] border-[color:var(--line)] border-t-[color:var(--green-600)] animate-spin" aria-hidden="true" />
        <p className="text-[1rem] text-ink-soft" role="status">{s.connectingCall}</p>
      </div>,
      document.body,
    )
  }

  if (phase === 'ended') {
    return (
      <div className={greenWrap} data-testid="calls">
        <div className="w-full max-w-[22rem] flex flex-col items-center gap-5 text-center" data-testid="call-ended">
          {phoneLogo}
          {recFinishing && <p className="text-[0.9rem]" data-testid="call-rec-finishing">{s.recFinishing}</p>}
          {recSaveBar('ended')}
          {ended.reason === 'left' ? (
            <>
              <p className="text-[1.2rem] font-display">{s.youEnded}</p>
              {ended.count > 0 && <p className="text-[0.9rem] text-[color:color-mix(in_srgb,var(--sp-fg)_75%,transparent)]">{s.stillThere(ended.count)}</p>}
              <div className="w-full flex flex-col gap-3">
                <button className={cream} onClick={rejoin} data-testid="call-rejoin">{ringCode ? callAgainLabel : s.rejoin}</button>
                <button className={ghost} onClick={newCall}>{s.createAnother}</button>
              </div>
            </>
          ) : ended.reason === 'declined' ? (
            // The link owner declined this caller — show their note as the reason.
            <>
              <p className="text-[1.2rem] font-display" data-testid="call-declined">{s.declinedTitle}</p>
              <p className="text-[0.95rem] text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)] leading-relaxed" data-testid="call-declined-msg">{ended.message?.trim() ? `“${ended.message.trim()}”` : s.declinedGeneric}</p>
              <button className={cream} onClick={newCall}>{s.createNew}</button>
            </>
          ) : ended.reason === 'notadmitted' ? (
            // Hung up while still waiting to be admitted (#191): there was no call to
            // "leave", so offer "Call again" rather than "you left / Rejoin". For a
            // call-link call the owner simply didn't pick up → joke that they ghosted
            // it, naming them if the link carried a name (#193).
            <>
              <p className="text-[1.2rem] font-display" data-testid="call-notadmitted">{ringCode ? s.ghosted(linkOwnerName) : s.callEnded}</p>
              <div className="w-full flex flex-col gap-3">
                <button className={cream} onClick={rejoin} data-testid="call-again">{callAgainLabel}</button>
                {/* Ghosted → ask to be called back instead of chasing them (#211). */}
                {ringCode && (callBackState === 'done' ? (
                  <p className="text-[0.85rem] text-[color:color-mix(in_srgb,var(--sp-fg)_80%,transparent)] text-center leading-relaxed" data-testid="call-back-asked">{s.askedCallBack}</p>
                ) : (
                  <>
                    <button className={`${ghost} disabled:opacity-60 [&_svg]:w-4 [&_svg]:h-4`} onClick={askCallBack} disabled={callBackState === 'busy'} data-testid="call-back-ask">
                      <PhoneIcon /> {callBackState === 'busy' ? s.askingCallBack : s.askCallBack(linkOwnerName)}
                    </button>
                    {callBackState === 'err' && <p className="text-[0.8rem] text-[var(--gold-400)] text-center" data-testid="call-back-err">{s.askCallBackErr}</p>}
                  </>
                ))}
              </div>
            </>
          ) : (
            <>
              <p className="text-[1.15rem] font-display leading-relaxed" data-testid="call-ended-why" data-reason={ended.reason}>{ended.reason === 'ended' ? s.youEndedMeeting : ended.reason === 'hostEnded' ? s.hostEndedMeeting : ended.reason === 'closed' ? s.meetingEnded : s.ended}</p>
              <button className={cream} onClick={newCall} data-testid="call-ended-new">{s.createNew}</button>
            </>
          )}
        </div>
      </div>
    )
  }

  if (phase !== 'live') {
    return (
      <div className={`${greenWrap} ${ringing ? '[animation:bis-call-flash_2.2s_ease-in-out_infinite]' : ''}`} data-testid="calls">
        <div className="w-full max-w-[22rem] flex flex-col items-center gap-5">
          {phoneLogo}
          {splash && !checking && !(incomingLink && !answered) && (
            <h1 className="m-0 text-center text-[1.6rem] leading-tight text-[color:var(--sp-fg)] [overflow-wrap:anywhere]" data-testid="call-meeting-title">{meetingName(locale === 'ar', details.by, details.title, details.with)}</h1>
          )}
          {(startsAt || (splash && details.minutes)) && !checking && !(incomingLink && !answered) && (
            <p className="text-center text-[0.95rem] text-[color:color-mix(in_srgb,var(--sp-fg)_90%,transparent)]" data-testid="call-starts-at">
              {startsAt ? s.startsAt(splash ? formatWhen(startsAt, locale, details.minutes) : formatAt(startsAt, locale)) : formatMinutes(details.minutes!, locale)}
            </p>
          )}
          {splash && !checking && !(incomingLink && !answered) && callsHost().splashExtra?.({ holdJoin: setJoinHeld })}
          {checking ? (
            <div className="flex flex-col items-center gap-3" data-testid="call-checking">
              <span className="w-7 h-7 rounded-full border-2 border-[color:color-mix(in_srgb,var(--sp-fg)_25%,transparent)] border-t-[color:var(--sp-fg)] animate-spin" />
              <p className="text-[color:color-mix(in_srgb,var(--sp-fg)_80%,transparent)] text-[0.95rem]">{s.checkingMeeting}</p>
            </div>
          ) : phase === 'waiting' ? (
            <>
              {connFail ? (
                <ConnFailPanel dark title={connFail.title} f={connFail.f} reasons={s.failReason}
                  labels={{ tryAgain: s.tryAgain, copyDetails: s.copyDetails, copiedDetails: s.copiedDetails, dismiss: s.dismiss }}
                  retry={() => { setConnFail(null); setHostLink('none'); rtc.current?.retryKnock() }} />
              ) : (
                <>
                  {/* Which step the link to the host is on. "Waiting to be let in" is
                      only true once we are actually connected to the host's device —
                      the knock itself travels over that connection. */}
                  <p className="text-center text-[1rem] leading-relaxed text-[color:color-mix(in_srgb,var(--sp-fg)_90%,transparent)] flex items-center gap-2" data-testid="call-waiting" data-stage={hostLink}>
                    <span className="inline-block w-2 h-2 rounded-full bg-[var(--gold-500)] animate-pulse" /> {hostLink === 'connected' ? s.waitingHost : hostLink === 'connecting' ? s.connectingHost : s.reachingHost}
                  </p>
                  {/* Halfway through each poll wait, show we're checking the relay again. */}
                  <span className={`w-5 h-5 rounded-full border-2 border-[color:color-mix(in_srgb,var(--sp-fg)_25%,transparent)] border-t-[color:var(--sp-fg)] transition-opacity duration-200 ${recheck ? 'opacity-100 animate-spin' : 'opacity-0'}`} data-testid="call-recheck" aria-hidden={!recheck} />
                  {waitSlow && hostLink === 'none' && <p className="max-w-[22rem] text-center text-[0.9rem] leading-relaxed text-[var(--gold-400)]" data-testid="call-wait-slow">{s.hostNotAnswering}</p>}
                </>
              )}
              {nameAsk && nameForm('dark')}
              <button className={ghost} onClick={() => hangup()} data-testid="call-cancel">{s.cancel}</button>
            </>
          ) : incomingLink && !answered ? (
            // Incoming ring — a prominent, phone-style "someone is calling" screen that
            // names the caller. No sharing UI (someone is already calling). Answer hosts
            // + lets the caller in.
            <>
              <div className="flex flex-col items-center gap-2">
                <p className="text-[0.72rem] uppercase tracking-[0.22em] text-[color:color-mix(in_srgb,var(--sp-fg)_60%,transparent)]">{s.incomingCall}</p>
                <p className="text-center text-[1.5rem] font-display leading-tight" data-testid="call-incoming-title">{incomingName ? s.isCalling(incomingName) : s.someoneCalling}</p>
              </div>
              <div className="w-full flex flex-col gap-3">
                <button className={cream} onClick={answerCall} data-testid="call-answer"><PhoneIcon /> {s.answer}</button>
                <button className={ghost} onClick={declineCall} data-testid="call-decline"><EndCallIcon className="w-4 h-4" /> {s.decline}</button>
              </div>
              <IncomingCallNote locale={locale} linkCode={incomingLink} />
            </>
          ) : (
            <>
              {!splash && <p className="text-center text-[0.95rem] leading-relaxed text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)]">{s.lead}</p>}
              <div className="w-full flex flex-col gap-3">
                {nameFirst && <label className="flex flex-col gap-1">
                  <span className="text-[0.8rem] font-medium text-[color:color-mix(in_srgb,var(--sp-fg)_80%,transparent)] ps-0.5">{s.yourName}:</span>
                  <div className="relative">
                    <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={s.yourName} aria-label={s.yourName} data-testid="call-name" className={`${!savedName && !nameCustom ? 'pe-[4.75rem]' : 'pe-11'} h-12`} />
                    {savedName ? (
                      // Name loaded from this browser's storage → a checkmark (not the
                      // shuffle icon); tap it to forget the saved name + go random.
                      <button type="button" onClick={clearSavedName} title={s.savedNameHint} aria-label={s.savedNameHint} data-testid="call-name-saved"
                        className="absolute inset-y-0 end-1.5 my-auto h-8 w-8 grid place-items-center rounded-md bg-transparent border-0 text-green-600 hover:text-green-700 hover:bg-black/5 cursor-pointer">
                        <CheckIcon className="w-[18px] h-[18px]" />
                      </button>
                    ) : nameCustom ? (
                      // Typed your own name → offer to remember it (with a nudge bubble).
                      <>
                        {!remember && (
                          <div className="absolute bottom-full end-1 mb-2 z-10 w-max max-w-[13rem] rounded-lg bg-sand-100 text-green-900 text-[0.72rem] font-medium px-2.5 py-1.5 shadow-lg pointer-events-none after:content-[''] after:absolute after:top-full after:end-4 after:border-[6px] after:border-transparent after:border-t-sand-100" data-testid="call-remember-hint">{s.rememberName}</div>
                        )}
                        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} data-testid="call-remember" title={s.rememberName} aria-label={s.rememberName}
                          className="absolute inset-y-0 end-3 my-auto w-5 h-5 accent-green-600 cursor-pointer" />
                      </>
                    ) : (
                      // Random name → a single female-name toggle (hijabi icon, lit when
                      // on / dimmed when off) next to shuffle. Off = a male name.
                      <div className="absolute inset-y-0 end-1.5 my-auto h-8 flex items-center gap-1">
                        <button type="button" onClick={toggleGender} aria-pressed={gender === 'f'} title={gender === 'f' ? s.femaleOn : s.femaleOff} aria-label={gender === 'f' ? s.femaleOn : s.femaleOff} data-testid="call-gender"
                          className={`h-8 w-8 grid place-items-center rounded-md border-0 cursor-pointer transition-colors ${gender === 'f' ? 'text-green-600 bg-green-600/12' : 'text-ink-faint/40 bg-transparent hover:text-ink-faint hover:bg-black/5'}`}>
                          <HijabiIcon className="w-[19px] h-[19px]" />
                        </button>
                        <button type="button" onClick={() => setName(randName(locale === 'ar', gender === 'f'))} title={s.shuffle} aria-label={s.shuffle} data-testid="call-shuffle"
                          className="h-8 w-8 grid place-items-center rounded-md bg-transparent border-0 text-ink-faint hover:text-ink hover:bg-black/5 cursor-pointer">
                          <RefreshIcon className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>
                </label>}
                {noRtc ? (
                  <div role="alert" data-testid="call-no-webrtc" className="rounded-md border border-[color:var(--gold-400)] bg-[color-mix(in_srgb,var(--gold-400)_12%,transparent)] px-4 py-3 text-[0.9rem] leading-relaxed">
                    <p className="font-semibold mb-1">{s.noWebrtcTitle}</p>
                    <p>{lockdown ? s.noWebrtcApple : s.noWebrtc}</p>
                    {lockdown && <button type="button" onClick={() => setLockdownOpen(true)} data-testid="call-lockdown-how"
                      className={`${cream} mt-3`}>{s.lockdownHow}</button>}
                    {lockdownOpen && <LockdownHelp locale={locale} onClose={() => setLockdownOpen(false)} />}
                  </div>
                ) : isGuest ? (joinHeld ? null :
                  <>
                    <button className={cream} disabled={busy} onClick={askToJoin} data-testid="call-join">{busy ? s.joining : s.askJoin}</button>
                    {callsHost().startOwn && <button type="button" onClick={startOwnCall} data-testid="call-start-own"
                      className="text-[0.82rem] text-[color:color-mix(in_srgb,var(--sp-fg)_70%,transparent)] hover:text-[color:var(--sp-fg)] bg-transparent border-0 cursor-pointer underline underline-offset-2">{s.startOwn}</button>}
                  </>
                ) : (
                  // Always available — even with a personal call link published, you can
                  // still start a fresh meeting and invite people to it (#194).
                  <div className="flex gap-3">
                    {!joinHeld && <button className={`${cream} flex-1`} disabled={busy} onClick={startHost} data-testid="call-start">{busy ? s.joining : s.start}</button>}
                    {!splash && <button type="button" onClick={() => openShareModal()} data-testid="call-share"
                      className="flex-1 h-12 rounded-md bg-[color-mix(in_srgb,var(--sp-fg)_10%,transparent)] text-[color:var(--sp-fg)] font-semibold text-[0.95rem] flex items-center justify-center gap-2 hover:bg-[color-mix(in_srgb,var(--sp-fg)_20%,transparent)] border border-[color:color-mix(in_srgb,var(--sp-fg)_25%,transparent)] cursor-pointer transition-colors [&_svg]:w-4 [&_svg]:h-4"><UserPlusIcon /> {s.invite}</button>}
                  </div>
                )}
              </div>
              {/* Recent calls — a conversation entry per call, alongside DM threads (#231). */}
              {!initialRoom && !incomingLink && <CallHistory locale={locale} s={s} />}
              {callsHost().callMe && !isGuest && !initialRoom && !incomingLink && (
                <div className="w-full flex flex-col gap-1.5">
                  {/* "receive calls" separator above the Call Me box (#196). */}
                  <div className="flex items-center gap-2.5 my-0.5 text-[color:color-mix(in_srgb,var(--sp-fg)_45%,transparent)]" data-testid="call-receive-sep">
                    <span className="h-px flex-1 bg-[color-mix(in_srgb,var(--sp-fg)_20%,transparent)]" />
                    <span className="text-[0.68rem] font-semibold uppercase tracking-[0.18em]">{s.receiveCalls}</span>
                    <span className="h-px flex-1 bg-[color-mix(in_srgb,var(--sp-fg)_20%,transparent)]" />
                  </div>
                  {/* Who called while you didn't pick up — plus a Call back button
                      for anyone who asked to be rung back (#210/#211). */}
                  <Contacts s={s} contacts={contacts} onRemove={removeContact} myName={name} />
                  <MissedCalls locale={locale} s={s} />
                  {hasCallLink && <p className="text-[0.82rem] font-semibold text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)] ps-0.5" data-testid="call-link-set-note">{s.callLinkSet}</p>}
                  <CallLinkPanel locale={locale} name={name} site={callsHost().site} onLinkChange={setHasCallLink} />
                </div>
              )}
              {/* Hidden once a personal call link is published — that panel is the focus. */}
              {!hasCallLink && !splash && <p className="text-[0.78rem] text-[color:color-mix(in_srgb,var(--sp-fg)_70%,transparent)] flex items-start gap-1.5" data-testid="call-privacy"><LockIcon className="w-3.5 h-3.5 mt-0.5 shrink-0" /> <span>{s.privacy}</span></p>}
            </>
          )}

          {/* Somebody knocked and their connection is still forming: their name
              arrives over that connection, so until then they are "someone". */}
          {!isGuest && phase === 'hosting' && [...connectingIds].some((id) => !roster.has(id)) && (
            <p className="text-center text-[0.95rem] text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)] flex items-center gap-2" data-testid="call-someone-connecting">
              <span className="inline-block w-2 h-2 rounded-full bg-[var(--gold-500)] animate-pulse" /> {s.someoneConnecting}
            </p>
          )}
          {!isGuest && phase === 'hosting' && connFail && (
            <ConnFailPanel dark title={connFail.title} f={connFail.f} reasons={s.failReason}
              labels={{ tryAgain: s.tryAgain, copyDetails: s.copyDetails, copiedDetails: s.copiedDetails, dismiss: s.dismiss }}
              dismiss={() => setConnFail(null)} />
          )}
          {/* Host waiting list (people knocking). */}
          {!isGuest && phase === 'hosting' && waiting.length > 0 && !willAutoAdmit() && (
            <div className="w-full"><LobbyList waiting={waiting} admit={admit} hint="" title={s.lobbyList} admitLabel={s.admit} leftLabel={s.leftLobby} leftAt={s.leftAt} locale={locale} left={leftWaiters} staleIds={staleIds} live /></div>
          )}

          {/* Diagnostics on the connecting/waiting screen too — a guest whose data
              channel never opens can't reach the in-call panel. No button here: it's
              driven purely by ?debug=1 in the URL, which the host's invite carries, so
              a non-technical guest lands with it on and nothing to tap. */}
          {debug && (phase === 'waiting' || phase === 'hosting') && (
            <div className="w-full [&_[data-testid=call-debug]]:bg-black/20 [&_[data-testid=call-debug]]:border-[color:color-mix(in_srgb,var(--sp-fg)_15%,transparent)] [&_*]:!text-[color:color-mix(in_srgb,var(--sp-fg)_85%,transparent)]" data-testid="call-debug-wait">
              <DebugPanel diag={diag} mic={mic} cam={cam} />
            </div>
          )}
        </div>

        {toast && <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] bg-green-600 text-sand-100 px-4 py-2 rounded-md shadow-[var(--shadow-md)] text-[0.9rem]">{toast}</div>}
        {shareModal}
        {declineComposerEl}
        {contactReqEl}
      </div>
    )
  }

  // We answered a personal-link ring and nobody has actually arrived yet: the caller
  // is still handshaking (or knocking, about to be auto-admitted).
  const awaitingCaller = !!incomingLink && answered && inCallPeers.length === 0
  const selectedFile = files.find((f) => f.id === selected)
  const participantCount = 1 + inCallPeers.length
  // Elastic participant grid (P2P → assume ≤6). 1: full. 2: side-by-side, or stacked
  // 50/50 when the dock is maximised. 3–4: 2×2. 5–6: 2×3. Tiles fill their cells.
  const gridN = Math.min(participantCount, 6)
  const gridCols = gridN <= 1 ? 1 : gridN === 2 && maximized ? 1 : 2
  const gridRows = gridN <= 1 ? 1 : gridN === 2 ? (maximized ? 2 : 1) : Math.ceil(gridN / 2)
  // Fed to the grid as CSS vars consumed only at max-[640px] — desktop keeps its
  // square 2-col sidebar grid; mobile uses the elastic fill layout.
  const tilesStyle = { ['--gc' as string]: `repeat(${gridCols},minmax(0,1fr))`, ['--gr' as string]: `repeat(${gridRows},minmax(0,1fr))` } as React.CSSProperties
  // Whoever is screen-sharing becomes the main stage for everyone.
  const presenterPeer = inCallPeers.find(([, i]) => i.sharing)
  const presenterStream = sharing ? screenStream : (presenterPeer ? peers.get(presenterPeer[0]) : null)
  const presenting = !!presenterStream
  // The active whiteboard follows the stage: a screen-share, a file, or the pure board.
  boardKeyRef.current = presenting ? 'screen' : view === 'file' && selected ? `f:${selected}` : 'board'
  // Whiteboard: fade the part of our canvas that isn't in everyone's common view.
  const selfHx = 0.5 * Math.max(selfAspect, 1), selfHy = 0.5 * Math.max(1 / selfAspect, 1)
  const asp = [selfAspect, ...inCallPeers.map(([, i]) => i.aspect || 1)]
  const cx = Math.min(...asp.map((a) => 0.5 * Math.max(a, 1))), cy = Math.min(...asp.map((a) => 0.5 * Math.max(1 / a, 1)))
  const fadeX = (0.5 - cx / (2 * selfHx)) * 100, fadeY = (0.5 - cy / (2 * selfHy)) * 100
  const showFade = view === 'board' && !presenting && (fadeX > 0.5 || fadeY > 0.5)
  const graceLeft = graceEndsAt ? Math.max(0, graceEndsAt - Date.now()) : 0
  const graceMMSS = `${Math.floor(graceLeft / 60000)}:${String(Math.floor((graceLeft % 60000) / 1000)).padStart(2, '0')}`

  const cams = mediaDevices.filter((d) => d.kind === 'videoinput')
  const mics = mediaDevices.filter((d) => d.kind === 'audioinput')
  const spks = mediaDevices.filter((d) => d.kind === 'audiooutput')
  // Camera / mic / speaker picker. `up` opens it upward (mobile bottom bar).
  const deviceMenu = (up?: boolean) => (
    <Menu testid={up ? 'call-devices-m' : 'call-devices'} align="end" up={up} triggerClass="grid place-items-center h-9 min-w-9 px-2 rounded-md border-0 bg-transparent text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] hover:text-ink cursor-pointer [&_svg]:w-[18px] [&_svg]:h-[18px]" trigger={<CogIcon />}>
      <div className="min-w-[13rem] max-w-[80vw]">
        <DeviceGroup label={s.camera} items={cams} value={camId} onPick={(id) => { setCamId(id); rtc.current?.switchCamera(id) }} />
        {/* Phones (Android Chrome, iOS Safari) list no outputs at all: the headset,
                speakerphone and Bluetooth routes come as inputs, and picking one moves
                the sound there too. So with no outputs listed, say so on the inputs. */}
            <DeviceGroup testid="call-devices-mic" label={spks.length ? s.microphone : s.micSpeaker} note={spks.length ? undefined : s.micSpeakerNote}
              items={mics} value={micId} onPick={(id) => { setMicId(id); rtc.current?.switchMic(id) }} />
        {spks.length > 0 && <DeviceGroup label={s.speaker} items={spks} value={spkId} onPick={setSpkId} />}
      </div>
    </Menu>
  )
  // Drag the mobile dock header to resize it — up to the toolbar (maximise) or down
  // to a sliver. The dock's bottom is anchored (above the footer), so height = the
  // anchored bottom minus the pointer's Y.
  function dockDown(e: React.PointerEvent) {
    const aside = (e.currentTarget as HTMLElement).parentElement
    if (!aside) return
    const r = aside.getBoundingClientRect()
    // Delta-based: remember where the grab started + the height then, so the dock
    // resizes by how far you move — no jump from snapping its top to the cursor.
    dockDrag.current = { startY: e.clientY, startH: r.height, max: r.bottom - 52 }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  function dockMove(e: React.PointerEvent) {
    const d = dockDrag.current; if (!d) return
    setMaximized(false) // a manual drag overrides "maximised"
    setDockH(Math.max(120, Math.min(d.max, d.startH + (d.startY - e.clientY))))
  }
  function dockUp(e: React.PointerEvent) {
    dockDrag.current = null
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* */ }
  }
  // Mobile-only dock header: drag to resize; the title says which panel it is
  // (the bottom bar's icons switch it); buttons to maximise and to close. The whole bar is the drag
  // handle — interactive children stopPropagation their pointerdown so a tap on them
  // doesn't start a resize.
  const stopDrag = (e: React.PointerEvent) => e.stopPropagation()
  const dockHeader = (
    <div className="hidden max-[640px]:flex items-center justify-between shrink-0 relative border-b border-[color:var(--line)] bg-[var(--surface)] ps-1.5 pe-1.5 h-11 touch-none select-none cursor-row-resize"
      data-testid="call-dock-header" onPointerDown={dockDown} onPointerMove={dockMove} onPointerUp={dockUp} onPointerCancel={dockUp}>
      <div onPointerDown={stopDrag}>
        <span data-testid="call-dock-title" className="flex items-center gap-1.5 h-8 px-2 text-[0.82rem] font-semibold text-ink-soft [&_svg]:w-[16px] [&_svg]:h-[16px]">
          {showReactions ? <SmileIcon /> : showChat ? <ChatIcon /> : <UsersIcon />}<span>{showReactions ? s.reactions : showChat ? s.chat : `${s.participants} · ${participantCount}`}</span>
        </span>
      </div>
      {/* Grab handle centred across the whole header (not tucked beside the title). */}
      <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex flex-col gap-[3px] pointer-events-none" aria-hidden="true"><span className="w-8 h-[2px] rounded-full bg-ink-faint/45" /><span className="w-8 h-[2px] rounded-full bg-ink-faint/45" /></span>
      <div className="flex items-center" onPointerDown={stopDrag}>
        <button type="button" onClick={() => setMaximized((m) => !m)} data-testid="call-dock-max" aria-label={maximized ? s.restore : s.maximize} title={maximized ? s.restore : s.maximize}
          className="grid place-items-center w-8 h-8 rounded-md text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] bg-transparent border-0 cursor-pointer [&_svg]:w-[16px] [&_svg]:h-[16px]">{maximized ? <ShrinkIcon /> : <ExpandIcon />}</button>
        <button type="button" onClick={() => { setDockMode(null); setMaximized(false) }} data-testid="call-dock-close" aria-label={s.dock} title={s.dock}
          className="grid place-items-center w-8 h-8 rounded-md text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] bg-transparent border-0 cursor-pointer [&_svg]:w-[18px] [&_svg]:h-[18px]"><DockIcon className="-scale-y-100" /></button>
      </div>
    </div>
  )
  // Height style for the mobile dock (a CSS var the max-[640px] class consumes; on
  // desktop the class doesn't apply, so the var is harmlessly ignored).
  const dockStyle = { ['--dock-h' as string]: dockH != null ? `${dockH}px` : undefined, ['--dock-w' as string]: `${dockW}px` } as React.CSSProperties
  const canShareScreen = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia
  // Shared reaction picker: emojis + word tags (+ a custom-tag composer). Used as the
  // dock body when `showReactions` AND inside each message's react menu. Every
  // control stopsPropagation so, inside a Menu, picking doesn't close it (you can
  // toggle several); the Menu closes on outside click. A reaction is any string.
  const reactionPicker = (onPick: (r: string) => void, cls = 'w-[17rem] max-w-[calc(100vw-2rem)]') => {
    const tagCls = 'h-8 px-2.5 rounded-md text-[0.82rem] font-medium border border-[color:var(--line)] bg-[var(--surface)] text-ink cursor-pointer hover:border-green-500 whitespace-nowrap'
    return (
      <div className={cls}>
        <div className="grid [grid-template-columns:repeat(auto-fill,minmax(2.4rem,1fr))] gap-0.5">
          {EMOJI.map((e) => (
            <button key={e} type="button" data-testid="call-react-pick" onClick={(ev) => { ev.stopPropagation(); onPick(e) }}
              className="grid place-items-center h-10 rounded-md text-[1.5rem] leading-none bg-transparent border-0 cursor-pointer hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)]">{e}</button>
          ))}
        </div>
        <p className="text-[0.66rem] font-semibold uppercase tracking-wide text-ink-faint px-1 pt-2 pb-1 mt-1 border-t border-[color:var(--line-soft)]">{s.tags}</p>
        <div className="flex flex-wrap gap-1">
          {[...TAGS_EN, ...TAGS_AR, ...customTags].map((t) => (
            <button key={t} type="button" data-testid="call-react-tag" onClick={(ev) => { ev.stopPropagation(); onPick(t) }} className={tagCls}>{t}</button>
          ))}
        </div>
        <div className="flex gap-1 mt-1.5">
          <input value={tagDraft} onClick={(ev) => ev.stopPropagation()} onChange={(e) => setTagDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); addCustomTag() } }} placeholder={s.addTag} data-testid="call-tag-input"
            className="flex-1 min-w-0 h-8 px-2 rounded-md border border-[color:var(--line)] bg-[var(--bg)] text-[0.85rem] text-ink focus:outline-none focus:border-green-500" />
          <button type="button" onClick={(ev) => { ev.stopPropagation(); addCustomTag() }} aria-label={s.addTag} data-testid="call-tag-add" className="grid place-items-center w-8 h-8 shrink-0 rounded-md bg-green-600 text-sand-100 border-0 cursor-pointer text-[1.15rem] leading-none">+</button>
        </div>
      </div>
    )
  }

  // Portal to <body> so `fixed inset-0` truly covers the viewport (an animated/
  // transformed ancestor would otherwise become its containing block).
  return createPortal(
    <div className="fixed inset-0 z-[80] flex flex-col bg-[var(--bg)]" data-testid="calls-live" data-relayed={relayed.ids.length}
      onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragOver(true) } }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false) }}
      onDrop={(e) => { e.preventDefault(); dragDepth.current = 0; setDragOver(false); pickFiles(e.dataTransfer.files) }}>
      {/* Who is waiting to be let in floats over the top of the whole call, the
          same whatever the dock shows (it used to live inside the participants
          dock, then also in a bar when the dock was closed, #217). Somebody who
          gave up stays on it, struck through with the time, until dismissed. */}
      {!isGuest && (waiting.length > 0 || bannerLeft.length > 0) && !willAutoAdmit() && (
        <div className="absolute inset-x-0 top-0 z-40 flex justify-center px-2 pt-2 pointer-events-none" data-testid="call-lobby-float">
          <div className="relative w-full max-w-[30rem] pointer-events-auto shadow-[0_6px_24px_rgba(0,0,0,0.18)] rounded-lg">
            <LobbyList waiting={waiting} admit={admit} hint="" title={s.lobbyList} admitLabel={s.admit} leftLabel={s.leftLobby} leftAt={s.leftAt} locale={locale} left={bannerLeft} live staleIds={staleIds}
              dismiss={waiting.length === 0 ? () => setLeftSeen((x) => new Set([...x, ...bannerLeft.map((w) => w.id)])) : undefined} dismissLabel={s.dismiss} />
          </div>
        </div>
      )}
      {shareModal}
      {declineComposerEl}
      {contactReqEl}
      {/* Busy: a personal-link ring arrived while we're in a call — a docked banner
          (not a takeover). Add pulls them into THIS room; Decline sends a note. */}
      {/* Someone is knocking and the participants dock isn't showing them — the ONLY
          admit control used to live inside that dock, so a host on the chat tab (or
          with the dock closed) could neither see nor let anyone in (#217). This bar
          docks to the top edge and admits directly, whatever the dock is doing. */}
      {gov.paused && autoOff.current && !govOverride.current && (
        <div className="w-full bg-gold-500 text-ink px-3 py-2 flex items-center gap-3 flex-wrap shrink-0" data-testid="call-video-paused" data-reason={gov.reason ?? ''}>
          <CamOffIcon className="w-5 h-5 shrink-0" />
          <p className="min-w-0 flex-1 text-[0.85rem] font-semibold leading-snug">
            {gov.reason === 'crowd' ? s.videoPausedCrowd : s.videoPausedQuality(Math.max(0, Math.ceil((gov.until - Date.now()) / 1000)))}
          </p>
          <button type="button" onClick={() => void videoAnyway()} data-testid="call-video-anyway"
            className="shrink-0 h-8 px-3 rounded-md bg-ink text-sand-100 border border-ink text-[0.8rem] font-semibold cursor-pointer">{s.videoAnyway}</button>
        </div>
      )}
      {connFail && (
        <div className="w-full px-3 py-2 shrink-0 bg-[var(--surface)] border-b border-[color:var(--line)]">
          <ConnFailPanel title={connFail.title} f={connFail.f} reasons={s.failReason}
            labels={{ tryAgain: s.tryAgain, copyDetails: s.copyDetails, copiedDetails: s.copiedDetails, dismiss: s.dismiss }}
            dismiss={() => setConnFail(null)} />
        </div>
      )}
      {/* We lost someone who publishes a call-me link — ring them back in rather
          than leaving the call a person short (#222). */}
      {lostPeer && (
        <div className="w-full bg-[var(--ink)] text-sand-100 px-3 py-2 flex items-center gap-3 flex-wrap shrink-0" data-testid="call-lost-banner">
          <span className="shrink-0" aria-hidden="true"><EndCallIcon className="w-5 h-5 text-[var(--gold-400)]" /></span>
          <div className="min-w-0 flex-1">
            <p className="text-[0.92rem] font-semibold leading-tight truncate" data-testid="call-lost-who">{s.lostPeer(lostPeer.name)}</p>
            <p className="text-[0.75rem] text-sand-100/70">{s.lostPeerHint}</p>
          </div>
          <button onClick={reinvite} data-testid="call-lost-reinvite"
            className="h-9 px-3 rounded-md bg-sand-100 text-green-800 text-[0.85rem] font-semibold cursor-pointer hover:bg-white flex items-center gap-1.5 [&_svg]:w-4 [&_svg]:h-4"><UserPlusIcon /> {s.addToCall}</button>
          <button onClick={callLost} data-testid="call-lost-call"
            className="h-9 px-3 rounded-md bg-white/10 text-sand-100 text-[0.85rem] font-medium border border-sand-100/25 cursor-pointer hover:bg-white/20">{s.callThem}</button>
          <button onClick={() => setLostPeer(null)} aria-label={s.dismiss} title={s.dismiss} data-testid="call-lost-dismiss"
            className="h-9 w-8 grid place-items-center rounded-md bg-transparent border-0 text-sand-100/60 hover:text-sand-100 cursor-pointer">✕</button>
        </div>
      )}
      {incomingRing && (
        <div className="w-full bg-green-700 text-sand-100 px-3 py-2 flex items-center gap-3 flex-wrap shrink-0 [animation:bis-call-flash_2.2s_ease-in-out_infinite]" data-testid="call-busy-banner">
          {/* A phone bouncing horizontally toward a couple of motion arrows (#192). */}
          <span className="shrink-0 flex items-center gap-0.5 [animation:bis-bounce-x_0.9s_ease-in-out_infinite]" aria-hidden="true" data-testid="call-busy-phone">
            <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round"><path d="M5 6l5 6-5 6M12 6l5 6-5 6" opacity={0.85} /></svg>
            <PhoneIcon className="w-5 h-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[0.92rem] font-semibold leading-tight truncate">{s.busyRinging(incomingRing.caller)}</p>
            <p className="text-[0.75rem] text-sand-100/70">{s.inACall}</p>
          </div>
          <button onClick={addToCall} data-testid="call-busy-add" className="h-9 px-3 rounded-md bg-sand-100 text-green-800 text-[0.85rem] font-semibold cursor-pointer hover:bg-white flex items-center gap-1.5 [&_svg]:w-4 [&_svg]:h-4"><UserPlusIcon /> {s.addToCall}</button>
          <button onClick={() => { setDeclineTarget({ room: incomingRing.room, mode: 'banner' }); setIncomingRing(null) }} data-testid="call-busy-decline" className="h-9 px-3 rounded-md bg-white/10 text-sand-100 text-[0.85rem] font-medium border border-sand-100/25 cursor-pointer hover:bg-white/20">{s.decline}</button>
        </div>
      )}
      <AudioSinks streams={[...peers.entries()]} sinkId={spkId} />
      {/* ---- sticky toolbar (replaces the site navbar during a call) ---- */}
      <header className="flex items-center gap-1.5 px-2 sm:px-3 py-2 border-b border-[color:var(--line)] bg-[var(--surface)] flex-wrap">
        {editingName
          ? <div className="relative">
              <input value={name} autoFocus onChange={(e) => setName(e.target.value)} onBlur={() => setEditingName(false)} onKeyDown={(e) => { if (e.key === 'Enter') setEditingName(false) }} aria-label={s.yourName} data-testid="call-name"
                className="h-9 w-[8.5rem] sm:w-44 ps-2.5 pe-8 rounded-md border border-green-500 bg-[var(--bg)] text-[0.9rem] text-ink focus:outline-none" />
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setName(randName(locale === 'ar'))} title={s.shuffle} aria-label={s.shuffle} data-testid="call-shuffle"
                className="absolute inset-y-0 end-1 my-auto h-7 w-7 grid place-items-center rounded bg-transparent border-0 text-ink-faint hover:text-ink hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] cursor-pointer [&_svg]:w-4 [&_svg]:h-4"><RefreshIcon /></button>
            </div>
          : <button type="button" onClick={() => setEditingName(true)} title={s.editName} data-testid="call-name-display"
              className="h-9 max-w-[12rem] px-2.5 rounded-md bg-transparent border-0 text-[0.9rem] font-medium text-ink hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] cursor-text text-start flex items-center gap-1">
              <span className="truncate">{name || '—'}</span>{inCallPeers.length > 0 && <span className="text-ink-faint shrink-0">+{inCallPeers.length}</span>}</button>}
        <IconBtn onClick={invite} title={s.shareInvite} testid="call-invite"><ShareIcon /></IconBtn>

        <div className="flex-1" />

        {/* main-view dropdown: whiteboard / share screen / drop files (upload lives here) */}
        <Menu testid="call-view" triggerClass={dropTrigger} align="end"
          trigger={<>{presenting ? <ScreenShareIcon /> : view === 'file' ? <FileIcon /> : view === 'loc' ? <CompassIcon /> : <WhiteboardIcon />}<span className="max-[420px]:hidden max-w-[9rem] truncate">{presenting ? s.screen : view === 'file' ? (selectedFile?.name || s.filesTitle) : view === 'loc' ? s.location : s.board}</span><ChevronDownIcon className="w-3.5 h-3.5 opacity-60 shrink-0" /></>}>
          <MenuItem icon={<WhiteboardIcon />} label={s.board} onClick={() => syncView('')} active={view === 'board' && !presenting} testid="view-board" />
          {/* getDisplayMedia is desktop-only — hide the option where it can't work
              (mobile browsers, incl. Chrome for Android) rather than offer a dead button. */}
          {canShareScreen && <MenuItem icon={<ScreenShareIcon />} label={sharing ? s.stopScreen : s.screen} onClick={toggleScreen} active={sharing} />}
          <MenuItem icon={<UploadIcon />} label={s.sendFiles} onClick={() => fileRef.current?.click()} testid="call-upload" />
          <MenuItem icon={<CompassIcon />} label={s.location} onClick={openLocation} active={view === 'loc'} testid="view-location" />
          {/* The host records; everybody in the call is shown that it is happening. */}
          {!isGuest && canRecord() && <MenuItem icon={<span className="block w-3 h-3 m-0.5 rounded-full bg-[#d33]" />} label={recording ? s.stopRecording : s.record} onClick={() => void (recording ? stopRecording() : startRecording())} active={recording} testid="call-record" />}
          {callsHost().docs && (['word', 'excel', 'slides'] as const).map((k) => (
            <MenuItem key={k} icon={<FileIcon />} label={s.shareDoc[k]} onClick={() => openDoc(k)} testid={`call-doc-${k}`} />
          ))}
        </Menu>

        {/* participants / chat / call controls — top on desktop, bottom bar on mobile */}
        <span className="w-px h-6 bg-[color:var(--line)] mx-0.5 max-[640px]:hidden" />
        <span className="max-[640px]:hidden flex items-center gap-1.5">
          <IconBtn onClick={() => toggleMode('p')} active={showParticipants} title={s.participants} testid="call-participants" badge={unseen.p || undefined}><UsersIcon /></IconBtn>
          <IconBtn onClick={() => toggleMode('c')} active={showChat} title={s.chat} testid="call-chat" badge={unseen.c || undefined}><ChatIcon /></IconBtn>
          <IconBtn onClick={toggleCam} active={cam} title={cam ? s.camOff : s.camOn} testid="call-cam">{cam ? <CameraIcon /> : <CamOffIcon />}</IconBtn>
          <IconBtn onClick={toggleMic} active={mic} danger={!mic} flash={speaking} title={mic ? s.muteMe : s.unmuteMe} testid="call-mic">{mic ? <MicIcon /> : <MicOffIcon />}</IconBtn>
          <IconBtn onClick={() => toggleMode('r')} active={showReactions} title={s.reactions} testid="call-react"><SmileIcon /></IconBtn>
          {/* Ending the call sits apart, with only the settings beside it: a
              mis-tap aimed at the mic must not hang up. */}
          <span className="w-px h-6 bg-[color:var(--line)] ms-3 me-1.5" />
          {deviceMenu()}
          <IconBtn onClick={() => hangup()} title={isGuest ? s.hangUp : s.endMeeting} danger big testid="call-hangup">{isGuest ? <PhoneIcon /> : <EndCallIcon />}</IconBtn>
        </span>
        <input ref={fileRef} type="file" multiple className="hidden" onChange={(e) => { pickFiles(e.target.files); e.target.value = '' }} />
      </header>
      {nameAsk && nameForm('bar')}
      {/* The lasting record of the relay: video stopping with no reason on screen
          reads as a broken call. Only the relayed legs go without video, so the
          bar names who they are; video still goes directly to everybody else. */}
      {relayed.ids.length > 0 && relayDismissed !== relayKey && (
        <div className="flex items-center gap-2.5 ps-3 pe-1 py-1 border-b border-[color:var(--line)] bg-[color-mix(in_srgb,var(--gold-500)_14%,var(--surface))] text-[0.82rem] text-ink leading-snug" data-testid="call-relay-bar">
          <span className="w-2 h-2 rounded-full bg-[var(--gold-500)] shrink-0" aria-hidden="true" />
          <span className="flex-1">{relayed.all ? s.relayOn : `${s.relayWith} ${relayed.ids.map((id) => roster.get(id)?.name || '•').join(locale === 'ar' ? '، ' : ', ')}${s.relayWhy}`}</span>
          <button type="button" onClick={() => setRelayDismissed(relayKey)} aria-label={s.close} title={s.close} data-testid="call-relay-dismiss"
            className="flex-none grid place-items-center w-8 h-8 rounded-md bg-transparent border-0 cursor-pointer text-[1.05rem] leading-none opacity-70 hover:opacity-100">✕</button>
        </div>
      )}
      {(recording || recFinishing || recBy.size > 0) && (
        <div className="flex items-center gap-2.5 px-3 py-2 border-b border-[color:var(--line)] bg-[color-mix(in_srgb,#d33_10%,var(--surface))]" data-testid="call-rec-bar">
          <span className="w-2.5 h-2.5 rounded-full bg-[#d33] shrink-0 animate-pulse" aria-hidden="true" />
          <span className="text-[0.85rem] text-ink leading-snug flex-1" data-testid="call-rec-who">{recFinishing ? s.recFinishing : recording ? s.recordingYou : s.recordingBy([...recBy.values()][0]?.name || '')}</span>
          {recording && <button type="button" onClick={() => void stopRecording()} data-testid="call-rec-stop"
            className="flex-none inline-flex items-center h-8 px-3 rounded-md bg-[var(--surface)] text-ink text-[0.82rem] font-semibold border border-[color:var(--line)] cursor-pointer hover:bg-[color-mix(in_srgb,var(--ink)_6%,var(--surface))]">{s.stopRecording}</button>}
        </div>
      )}
      {recPkg && recSaveBar('bar')}

      {/* Explain-first notifications: rationale + Enable (which is the ONLY place we
          call requestPermission). Edge-docked bar under the toolbar; dismissible. */}
      {notifyBar && (
        <div className="flex items-center gap-2.5 flex-wrap px-3 py-2 border-b border-[color:var(--line)] bg-[color-mix(in_srgb,var(--color-green-400)_12%,var(--surface))]" data-testid="call-notify-bar">
          <BellIcon className="w-4 h-4 text-green-700 shrink-0" />
          <span className="text-[0.85rem] text-ink leading-snug flex-1 min-w-[12rem]">{s.notifyWhy}</span>
          <button type="button" onClick={enableNotify} data-testid="call-notify-enable"
            className="flex-none inline-flex items-center h-8 px-3 rounded-md bg-green-600 text-sand-100 text-[0.82rem] font-semibold border-0 cursor-pointer hover:bg-green-700">{s.notifyEnable}</button>
          <button type="button" onClick={dismissNotify} aria-label={s.close} data-testid="call-notify-dismiss"
            className="flex-none grid place-items-center w-8 h-8 rounded-md text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] bg-transparent border-0 cursor-pointer text-[1.05rem] leading-none">✕</button>
        </div>
      )}

      {/* MOBILE file picker: a full-width dropdown docked under the toolbar (the
          desktop equivalent is the docked side panel). */}
      {files.length > 0 && (
        <div className="hidden max-[640px]:block border-b border-[color:var(--line)] bg-[var(--surface)] px-2 py-1.5" data-testid="call-filebar">
          <Menu full testid="call-filebar-menu"
            triggerClass="flex items-center justify-between gap-1.5 w-full h-9 px-2.5 rounded-md border border-[color:var(--line)] bg-[var(--bg)] text-[0.9rem] text-ink cursor-pointer [&_svg]:w-[18px] [&_svg]:h-[18px]"
            trigger={<><span className="flex items-center gap-1.5 min-w-0"><FileIcon />{unseen.f > 0 && <span className="w-1.5 h-1.5 rounded-full bg-gold-500 shrink-0" />}<span className="truncate">{view === 'file' && selectedFile ? selectedFile.name : `${s.filesTitle} · ${files.length}`}</span></span><ChevronDownIcon className="opacity-60 shrink-0" /></>}>
            {files.map((f) => (
              <div key={f.id} className={`group flex items-center rounded-md ${selected === f.id && view === 'file' ? 'bg-[color-mix(in_srgb,var(--ink)_12%,transparent)]' : 'hover:bg-[color-mix(in_srgb,var(--ink)_6%,transparent)]'}`}>
                <button type="button" onClick={() => syncView(f.id)} data-testid="call-file-open" className="flex-1 min-w-0 text-start px-2 py-2 text-[0.85rem] bg-transparent border-0 cursor-pointer text-ink truncate">
                  {f.name}<span className="block text-[0.66rem] text-ink-faint truncate">{f.from}</span>
                </button>
                <a href={f.url} download={f.name} title={s.download} aria-label={s.download} data-testid="call-file-dl"
                  className="grid place-items-center w-8 h-8 rounded bg-transparent text-ink-faint hover:text-green-700 cursor-pointer shrink-0"><DownloadIcon className="w-4 h-4" /></a>
                <button type="button" onClick={() => deleteFile(f.id)} title={s.clear} aria-label={s.clear} data-testid="call-file-del"
                  className="grid place-items-center w-8 h-8 me-1 rounded bg-transparent border-0 text-ink-faint hover:text-[var(--danger)] cursor-pointer shrink-0"><TrashIcon className="w-4 h-4" /></button>
              </div>
            ))}
          </Menu>
        </div>
      )}

      {graceEndsAt && (
        <div className="flex items-center justify-center gap-2 px-3 py-1.5 text-[0.85rem] font-medium text-white bg-[var(--danger)] border-b border-black/10" data-testid="call-grace">
          <span className="inline-block w-2 h-2 rounded-full bg-white animate-pulse" /> {s.hostGone} — {s.endsIn} <span className="font-mono tabular-nums">{graceMMSS}</span>
        </div>
      )}

      {/* ---- body ---- */}
      {/* Desktop: whiteboard + side dock in a row. Mobile: a vertical split —
          whiteboard on top, the participants/chat dock docked to the bottom half. */}
      <div className="flex-1 flex min-h-0 relative max-[640px]:flex-col">
        {/* docked file list — DESKTOP only (mobile uses the Files dropdown) */}
        {files.length > 0 && (
          <aside className="flex max-[640px]:hidden w-48 sm:w-56 shrink-0 flex-col border-e border-[color:var(--line)] bg-[var(--surface)] overflow-y-auto p-2 gap-0.5" data-testid="call-filelist">
            <p className="text-[0.72rem] font-semibold uppercase tracking-wide text-ink-faint px-1 py-1">{s.filesTitle} · {files.length}</p>
            {files.map((f) => (
              <div key={f.id} className={`group flex items-center rounded-md ${selected === f.id && view === 'file' ? 'bg-[color-mix(in_srgb,var(--ink)_12%,transparent)]' : 'hover:bg-[color-mix(in_srgb,var(--ink)_6%,transparent)]'}`}>
                <button type="button" onClick={() => syncView(f.id)} data-testid="call-file-open" className="flex-1 min-w-0 text-start px-2 py-1.5 text-[0.82rem] bg-transparent border-0 cursor-pointer text-ink truncate">
                  {f.name}<span className="block text-[0.68rem] text-ink-faint truncate">{f.from}</span>
                </button>
                <a href={f.url} download={f.name} title={s.download} aria-label={s.download} data-testid="call-file-dl"
                  className="opacity-0 group-hover:opacity-100 grid place-items-center w-7 h-7 rounded bg-transparent text-ink-faint hover:text-green-700 cursor-pointer shrink-0"><DownloadIcon className="w-4 h-4" /></a>
                <button type="button" onClick={() => deleteFile(f.id)} title={s.clear} aria-label={s.clear} data-testid="call-file-del"
                  className="opacity-0 group-hover:opacity-100 grid place-items-center w-7 h-7 me-1 rounded bg-transparent border-0 text-ink-faint hover:text-[var(--danger)] cursor-pointer shrink-0"><TrashIcon className="w-4 h-4" /></button>
              </div>
            ))}
          </aside>
        )}

        {/* main stage: screen-share or file preview (behind) + whiteboard on top */}
        <main className={`flex-1 relative min-w-0 overflow-hidden max-[640px]:min-h-0 ${maximized ? 'max-[640px]:hidden' : ''} ${presenting || view === 'file' ? 'bg-[color-mix(in_srgb,var(--ink)_90%,black)]' : 'bg-white'}`}>
          {/* Answering a ring puts you in the room BEFORE the caller's connection is
              up, so without this you'd stare at an empty meeting. Hold a clear
              "waiting for them" state until someone is actually in the call. */}
          {awaitingCaller && (
            <div className="absolute inset-0 z-40 grid place-items-center p-6 bg-[color-mix(in_srgb,var(--ink)_10%,transparent)]" data-testid="call-awaiting">
              <div className="flex flex-col items-center gap-3 text-center rounded-lg border border-[color:var(--line)] bg-[var(--surface)] px-6 py-5 shadow-[var(--shadow-md)] max-w-[22rem]">
                <Spinner className="size-7" />
                <p className="text-[1rem] font-display text-ink leading-snug" data-testid="call-awaiting-who">
                  {/* <bdi> so a Latin name inside the Arabic sentence doesn't scramble it. */}
                  {incomingName ? <>{s.connectingPre}<bdi>{incomingName}</bdi>{s.connectingPost}</> : s.connectingCaller}
                </p>
                <p className="text-[0.82rem] text-ink-faint leading-relaxed">{s.connectingHint}</p>
              </div>
            </div>
          )}
          {/* Live reactions drifting up the stage. */}
          <div className="absolute inset-0 z-30 overflow-hidden pointer-events-none" data-testid="call-reactions" aria-hidden="true">
            {floats.map((f) => (
              <span key={f.id} className="absolute bottom-[12%] -translate-x-1/2 flex flex-col items-center gap-1.5 will-change-transform [animation:reactFloat_2.5s_ease-out_forwards]" style={{ left: `${f.x}%` }}>
                <span className="text-[0.68rem] font-semibold text-ink-soft whitespace-nowrap leading-none [text-shadow:0_1px_3px_var(--bg)]">{f.who}</span>
                {isTag(f.emoji)
                  ? <span className="inline-block px-3 py-1 rounded-full bg-green-700 text-sand-100 text-[0.95rem] font-semibold whitespace-nowrap shadow-[var(--shadow-md)]">{f.emoji}</span>
                  : <span className="text-[2.4rem] drop-shadow leading-none">{f.emoji}</span>}
              </span>
            ))}
          </div>
          {/* Who's talking (#239): a floating badge naming the current speaker(s).
              The video tiles live in the dock, so this is the only on-stage cue when
              the dock is closed or showing chat. Self is excluded — you know when
              you're the one talking; the mic button already pulses. */}
          {/* And who is typing in the chat, so a message on its way is seen
              without opening the chat. Both are small see-through pills over the
              corner of whatever is on the stage, never in the way of it. */}
          {(speakingPill.length > 0 || typingBy.size > 0) && (
            <div className="absolute bottom-3 start-3 z-30 flex flex-col items-start gap-1.5 max-w-[70%] pointer-events-none">
              {speakingPill.length > 0 && (
                <div className="flex items-center gap-1.5 max-w-full px-3 h-7 rounded-full bg-black/40 backdrop-blur-sm text-white text-[0.78rem]" data-testid="call-speaking">
                  <MicIcon className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate font-medium">{s.speakingNow(speakingPill)}</span>
                </div>
              )}
              {typingBy.size > 0 && (
                <div className="flex items-center gap-1.5 max-w-full px-3 h-7 rounded-full bg-black/40 backdrop-blur-sm text-white text-[0.78rem]" data-testid="call-typing">
                  <KeyboardIcon className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate font-medium">{s.typingNow([...typingBy.values()].map((v) => v.name || '•'))}</span>
                </div>
              )}
            </div>
          )}
          {dragOver && (
            <div className="absolute inset-0 z-40 p-4 pointer-events-none" data-testid="call-dropzone">
              <div className="w-full h-full grid place-items-center rounded-xl border-2 border-dashed border-green-500 bg-[color-mix(in_srgb,var(--green-400)_18%,transparent)]">
                <div className="flex flex-col items-center gap-2 text-green-700"><UploadIcon className="w-9 h-9" /><span className="font-semibold text-[1rem]">{s.dropHere}</span></div>
              </div>
            </div>
          )}
          {presenting && presenterStream && (
            <StreamVideo stream={presenterStream} muted className="absolute inset-0 w-full h-full object-contain"
              onSize={presenterPeer ? (px) => reportSize(presenterPeer[0], 'stage', px) : undefined} />
          )}
          {!presenting && view === 'file' && selectedFile && (
            <div className="absolute inset-0 grid place-items-center p-4 overflow-auto">
              {selectedFile.mime.startsWith('image/')
                ? <img src={selectedFile.url} alt={selectedFile.name} className="max-w-full max-h-full object-contain" />
                : <a href={selectedFile.url} download={selectedFile.name} className="flex flex-col items-center gap-2 text-sand-100/80">
                    <DownloadIcon className="w-8 h-8" /><span className="text-[0.9rem]">{selectedFile.name}</span><span className="text-[0.78rem] opacity-70">{s.noPreview}</span>
                  </a>}
              {/* z-30 lifts the download button above the annotation canvas so it's
                  clickable, while the canvas stays drawable everywhere else. */}
              <a href={selectedFile.url} download={selectedFile.name} title={s.download} aria-label={s.download} data-testid="call-file-dl-main"
                className="absolute top-3 end-3 z-30 flex items-center gap-1.5 px-3 h-9 rounded-md bg-black/45 hover:bg-black/60 text-sand-100 text-[0.82rem] no-underline"><DownloadIcon className="w-4 h-4" /> {s.download}</a>
            </div>
          )}
          {/* Location share (#235): its own stage overlay; the whiteboard is hidden
              behind it (kept mounted so its ref survives), so annotation can't fight
              with tap-to-pin. */}
          {view === 'loc' && !presenting && (
            <LocationMap locale={locale} s={s} sharing={sharingLoc} onToggleShare={toggleLocation} onDropPin={dropPin} onRemovePin={removePin}
              pins={pins}
              points={[
                ...(myGeo ? [{ id: 'me', lat: myGeo.lat, lng: myGeo.lng, acc: myGeo.acc, label: name || s.you, self: true }] : []),
                ...[...geos].map(([id, g]) => ({ id, lat: g.lat, lng: g.lng, acc: g.acc, label: nameOf(id) })),
              ]} />
          )}
          <canvas ref={wbBgRef} aria-hidden="true" data-testid="wb-bg-layer" className={`absolute inset-0 w-full h-full pointer-events-none ${view === 'loc' ? 'hidden' : ''}`} />
          <canvas ref={wbRef} data-testid="wb-canvas" className={`absolute inset-0 w-full h-full touch-pinch-zoom ${view === 'loc' ? 'hidden' : ''} ${tool === 'text' ? 'cursor-text' : 'cursor-crosshair'}`} onPointerDown={wbDown} onPointerMove={wbMove} onPointerUp={wbUp} onPointerLeave={wbUp} onPointerCancel={wbUp} />
          {showFade && <div className="absolute pointer-events-none" style={{ left: `${fadeX}%`, right: `${fadeX}%`, top: `${fadeY}%`, bottom: `${fadeY}%`, boxShadow: '0 0 0 9999px color-mix(in srgb, var(--ink) 38%, transparent)' }} data-testid="call-fade" />}
          {draft && (() => {
            const pos = b2s(draft.u, draft.v); const fontPx = draft.size * pos.sc
            const boxW = draft.w * pos.sc // content width; wrapping matches the canvas render
            const stop = (e: React.SyntheticEvent) => e.preventDefault() // keep the box focused (don't blur→commit)
            return (
              // Anchored at the text's top-left (border-box corner) so the glyphs sit
              // exactly where they render on commit. The whole rig rotates as one.
              <div className="absolute z-20" style={{ left: pos.x, top: pos.y, transform: `rotate(${draft.rot}deg)`, transformOrigin: 'top left' }}>
                {/* rotate handle: centred above, with a line down to the box */}
                <div className="absolute left-1/2 -translate-x-1/2 -top-4 w-px h-4 bg-[color-mix(in_srgb,var(--ink)_45%,transparent)]" />
                <button type="button" onPointerDown={(e) => dragText(e, 'rotate')} onMouseDown={stop} title={s.rotate} data-testid="wb-text-rotate"
                  className="absolute left-1/2 -translate-x-1/2 -top-[2.6rem] w-7 h-7 grid place-items-center rounded-full bg-green-600 text-white border-0 cursor-grab shadow touch-none [&_svg]:w-3.5 [&_svg]:h-3.5"><RefreshIcon /></button>
                {/* move handle: left of the box */}
                <span onPointerDown={(e) => dragText(e, 'move')} onMouseDown={stop} title={s.moveText} data-testid="wb-text-move"
                  className="absolute top-1/2 -translate-y-1/2 -left-9 w-7 h-7 grid place-items-center rounded-full bg-[var(--surface)] border border-[color:var(--line)] shadow cursor-move touch-none text-ink-soft hover:text-ink [&_svg]:w-3.5 [&_svg]:h-3.5"><GripIcon /></span>
                {/* width handle: right of the box (sets wrapping) */}
                <span onPointerDown={(e) => dragText(e, 'width')} onMouseDown={stop} title={s.widthText} data-testid="wb-text-width"
                  className="absolute top-1/2 -translate-y-1/2 -right-3 w-2.5 h-8 rounded-full bg-green-600 border-2 border-[var(--surface)] shadow cursor-ew-resize touch-none" />
                <textarea ref={textInputRef} value={draft.text} rows={1}
                  onChange={(e) => upd({ text: e.target.value })} onBlur={() => { if (textReady.current) finishDraft() }}
                  onKeyDown={(e) => { if (e.key === 'Escape') cancelDraft() }} data-testid="wb-textinput"
                  style={{ width: boxW + 2 * TXT_PAD, fontSize: fontPx, color: penColor, lineHeight: 1.3, fontFamily: WB_FONT }}
                  className="block box-border resize-none overflow-hidden bg-[color-mix(in_srgb,var(--surface)_60%,transparent)] rounded-[2px] outline-none font-semibold p-1 border border-dashed border-[color-mix(in_srgb,var(--ink)_45%,transparent)]" />
                {/* font size, kept upright */}
                <div className="absolute top-full mt-3 left-0 flex items-center gap-0.5 bg-[var(--surface)] border border-[color:var(--line)] rounded-full px-1 py-0.5 shadow-sm" style={{ transform: `rotate(${-draft.rot}deg)`, transformOrigin: 'top left' }} data-testid="wb-text-size">
                  <button type="button" onMouseDown={stop} onClick={() => bumpTextSize(-0.008)} title={s.smaller} className="w-6 h-6 grid place-items-center rounded-full bg-transparent border-0 text-ink cursor-pointer text-[1.05rem] leading-none">−</button>
                  <span className="text-[0.7rem] text-ink-faint tabular-nums w-6 text-center">{Math.round(fontPx)}</span>
                  <button type="button" onMouseDown={stop} onClick={() => bumpTextSize(0.008)} title={s.bigger} className="w-6 h-6 grid place-items-center rounded-full bg-transparent border-0 text-ink cursor-pointer text-[1.05rem] leading-none">+</button>
                </div>
              </div>
            )
          })()}

          {/* whiteboard tools (hidden while the location map owns the stage) */}
          {/* A tool chosen within 60ms of opening a text box gets no blur commit (textReady), so commit here too. */}
          <div className={`absolute top-2 left-1/2 -translate-x-1/2 z-20 ${view === 'loc' ? 'hidden' : 'flex'} items-center gap-0.5 bg-[var(--surface)] border border-[color:var(--line)] rounded-full shadow-[var(--shadow-md)] px-1.5 py-1`} data-testid="wb-tools">
            {[0.005, 0.011, 0.022].map((w, i) => (
              <button key={w} type="button" onClick={() => { finishDraft(); setTool('pen'); setPenW(w) }} title={`Pen ${['S', 'M', 'L'][i]}`} aria-label={`Pen ${i}`}
                className={`grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 ${tool === 'pen' && penW === w ? 'bg-[color-mix(in_srgb,var(--ink)_14%,transparent)]' : 'bg-transparent hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)]'}`}>
                <span className="rounded-full border-2 border-[color:var(--ink)]" style={{ width: `${6 + i * 4}px`, height: `${6 + i * 4}px` }} />
              </button>
            ))}
            <span className="w-px h-5 bg-[color:var(--line)] mx-0.5 shrink-0" />
            <Menu align="start" testid="wb-color" triggerClass="flex items-center gap-1 h-8 px-1.5 rounded-full border-0 bg-transparent hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)] cursor-pointer shrink-0"
              trigger={<><span className="w-5 h-5 rounded-full border border-[color:var(--line)]" style={{ background: penColor }} /><ChevronDownIcon className="w-3 h-3 text-ink-faint" /></>}>
              <div className="grid grid-cols-5 gap-1">
                {WB_COLORS.map((col) => (
                  <button key={col} type="button" onClick={() => setPenColor(col)} aria-label={col} title={col}
                    className={`w-7 h-7 rounded-full cursor-pointer border-2 ${penColor === col ? 'border-[color:var(--ink)]' : 'border-transparent'}`} style={{ background: col }} />
                ))}
              </div>
            </Menu>
            {/* A picture behind the board: beside the colour, as another thing
                that sets what the board looks like. Not on a file or a shared
                screen, which are their own background. */}
            {boardKeyRef.current === 'board' && <>
              <button type="button" onClick={() => bgFileRef.current?.click()} title={s.boardPicture} aria-label={s.boardPicture} data-testid="wb-bg"
                className="grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)] [&_svg]:w-[18px] [&_svg]:h-[18px]"><ImageIcon /></button>
              {/* No accept: on Android it opens the gallery, which cannot see Downloads. */}
              <input ref={bgFileRef} type="file" className="hidden" data-testid="wb-bg-input" onChange={(e) => { void pickBoardBg(e.target.files?.[0]); e.target.value = '' }} />
            </>}
            <span className="w-px h-5 bg-[color:var(--line)] mx-0.5 shrink-0" />
            <button type="button" onClick={() => { finishDraft(); setTool('eraser') }} title="Eraser" aria-label="Eraser" data-testid="wb-eraser"
              className={`grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 [&_svg]:w-[18px] [&_svg]:h-[18px] ${tool === 'eraser' ? 'bg-[color-mix(in_srgb,var(--ink)_14%,transparent)] text-ink' : 'text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)]'}`}><EraserIcon /></button>
            <button type="button" onClick={() => placeText(-0.15, -0.06)} title="Text" aria-label="Text" data-testid="wb-text"
              className={`grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 font-display font-bold text-[1.05rem] ${tool === 'text' ? 'bg-[color-mix(in_srgb,var(--ink)_14%,transparent)] text-ink' : 'text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)]'}`}>T</button>
            <button type="button" onClick={undo} title="Undo" aria-label="Undo" data-testid="wb-undo"
              className="grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)] [&_svg]:w-[18px] [&_svg]:h-[18px]"><UndoIcon /></button>
            <button type="button" onClick={() => clearBoard()} title={s.clear} aria-label={s.clear} data-testid="wb-clear"
              className="grid place-items-center w-8 h-8 rounded-full border-0 cursor-pointer shrink-0 text-ink-soft hover:text-[var(--danger)] hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)] [&_svg]:w-[17px] [&_svg]:h-[17px]"><TrashIcon /></button>
          </div>
        </main>

        {/* right dock: participants or chat (fullscreen overlay on mobile) */}
        {showParticipants && (
          <aside style={dockStyle} className={`relative w-full sm:w-[var(--dock-w)] shrink-0 border-s border-[color:var(--line)] bg-[var(--surface)] overflow-y-auto overflow-x-hidden flex flex-col max-[640px]:w-full max-[640px]:border-s-0 max-[640px]:border-t ${maximized ? 'max-[640px]:flex-1' : 'max-[640px]:[height:var(--dock-h,46vh)]'}`} data-testid="call-participants-panel">
            <DockResizer width={dockW} onWidth={setDockW} />
            {dockHeader}
            {/* Full-bleed elastic video grid: tiles fill their cells (no gaps/margins),
                the layout (cols×rows) adapts to the participant count + maximise. */}
            <div className="grid grid-cols-2 gap-0 max-[640px]:flex-1 max-[640px]:min-h-0 max-[640px]:[grid-template-columns:var(--gc)] max-[640px]:[grid-template-rows:var(--gr)]" style={tilesStyle} data-testid="call-tiles">
              <ParticipantTile name={name || s.you} stream={local} camOn={cam} muted={!mic} self muteLabel={s.muteThem} speaking={speaking && mic} />
              {inCallPeers.map(([id, info]) => (
                <ParticipantTile key={id} name={info.name || '•'} stream={peers.get(id)} camOn={info.cam} muted={info.muted} self={false} onMute={() => forceMute(id)} muteLabel={s.muteThem} onVerify={() => void openVerify(id)} verifyLabel={s.verify} idle={staleIds.has(id)} idleLabel={s.reconnecting} reconnecting={reconnectingIds.has(id)} reconnectingLabel={s.reconnectingTo(info.name || '•')} onSize={(px) => reportSize(id, 'tile', px)} speaking={speakingIds.has(id) && !info.muted}
                  onAdd={() => addOrAskContact(id, info)} added={!!info.link && contactCodes.has(info.link)}
                  pending={!info.link && requestedIds.has(id)} pendingLabel={s.contactAsked}
                  addLabel={info.link ? s.addContact : s.askToSave} addedLabel={s.savedContact} />
              ))}
            </div>
            {debug && <div className="shrink-0 p-2.5"><DebugPanel diag={diag} mic={mic} cam={cam} /></div>}
          </aside>
        )}
        {verify && (
          <Sheet onClose={() => setVerify(null)} data-testid="call-verify-sheet">
            <SheetTitle>{s.verifyTitle(verify.name)}</SheetTitle>
            <p className="text-[0.92rem] text-ink-soft">{s.verifyBody(verify.name)}</p>
            <p dir="ltr" className="my-4 text-center font-mono text-[1.6rem] tracking-[0.12em] text-ink" data-testid="call-safety-code">
              {verify.code === null ? <Spinner /> : verify.code || s.verifyNotYet}
            </p>
            <p className="text-[0.82rem] text-ink-faint">{s.verifyNote}</p>
          </Sheet>
        )}
        {confirmEnd && (
          <Sheet onClose={() => setConfirmEnd(false)} data-testid="call-end-confirm">
            <SheetTitle>{s.endForAllTitle}</SheetTitle>
            <p className="text-[0.92rem] text-ink-soft leading-relaxed">{s.endForAllBody(Math.max(1, inCallPeers.length + waiting.length))}</p>
            <SheetActions>
              <button type="button" onClick={() => setConfirmEnd(false)} data-testid="call-end-cancel" className="h-11 rounded-md border border-[color:var(--line)] bg-transparent text-ink font-semibold cursor-pointer">{s.keepMeeting}</button>
              <button type="button" onClick={() => hangup(true)} data-testid="call-end-all" className="h-11 rounded-md border-0 bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer">{s.endForAll}</button>
            </SheetActions>
          </Sheet>
        )}
        {showChat && (
          <aside style={dockStyle} className={`relative w-full sm:w-[var(--dock-w)] shrink-0 border-s border-[color:var(--line)] bg-[var(--surface)] flex flex-col max-[640px]:w-full max-[640px]:border-s-0 max-[640px]:border-t ${maximized ? 'max-[640px]:flex-1' : 'max-[640px]:[height:var(--dock-h,46vh)]'}`} data-testid="call-chat-panel">
            <DockResizer width={dockW} onWidth={setDockW} />
            {dockHeader}
            <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2 text-[0.9rem]">
              {chat.length === 0 && <p className="m-auto text-ink-faint/60 text-[0.85rem]" data-testid="call-chat-empty">{s.noMessages}</p>}
              {chat.map((m, i) => {
                const mine = m.from === 'me'
                const reacts = m.reactions ? Object.entries(m.reactions) : []
                return (
                  <div key={i} className={`group/msg flex flex-col max-w-[85%] ${mine ? 'self-end items-end' : 'self-start items-start'}`}>
                    {!mine && <span className="text-[0.68rem] text-ink-faint px-1.5 pb-0.5">{m.name}</span>}
                    <div className={`flex items-center gap-1 ${mine ? 'flex-row-reverse' : ''}`}>
                      {/* Speech bubble: tail corner squared toward the sender's side. */}
                      <div className={`px-3 py-1.5 rounded-2xl leading-snug break-words ${mine ? 'bg-green-600 text-sand-100 rounded-ee-sm' : 'bg-[color-mix(in_srgb,var(--ink)_8%,var(--surface))] text-ink rounded-es-sm'}`}>
                        {m.doc ? <a href={m.doc.url} target="_blank" rel="noopener" data-testid="call-doc-link" className={`underline inline-flex items-center gap-1 ${mine ? 'text-sand-100' : 'text-green-700'}`}><FileIcon className="w-3.5 h-3.5" />{s.liveDoc(m.doc.title)}</a>
                          : m.url ? <a href={m.url} download={m.fileName} className={`underline inline-flex items-center gap-1 ${mine ? 'text-sand-100' : 'text-green-700'}`}><DownloadIcon className="w-3.5 h-3.5" />{m.fileName}</a>
                          : m.fileName ? <span className="opacity-80 inline-flex items-center gap-1"><UploadIcon className="w-3.5 h-3.5" />{m.fileName}</span>
                            : m.text}
                      </div>
                      {/* React to this message — a "more" affordance (not a default
                          emoji). Reveal on hover (desktop), always on touch. The menu
                          holds the full picker (emojis + tags), toggling on each pick. */}
                      <Menu align={mine ? 'end' : 'start'} testid="call-msg-react"
                        triggerClass="grid place-items-center w-7 h-7 shrink-0 rounded-full bg-transparent border-0 cursor-pointer text-ink-faint hover:text-ink opacity-0 group-hover/msg:opacity-100 max-[640px]:opacity-100 hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] [&_svg]:w-4 [&_svg]:h-4" trigger={<MoreVIcon />}>
                        {reactionPicker((r) => reactToMsg(m.id, r))}
                      </Menu>
                    </div>
                    {reacts.length > 0 && (() => {
                      const latest3 = reacts.slice(-3)
                      const total = reacts.reduce((n, [, names]) => n + names.length, 0)
                      const mineReacted = reacts.some(([, names]) => names.includes(name || s.you))
                      const breakdown = reacts.map(([r, names]) => `${r} · ${names.join(', ')}`).join('\n')
                      // A single "pill": the 3 latest reactions stacked + the total.
                      // Hover shows the breakdown; click/tap opens the who-reacted list.
                      return (
                        <div className={`mt-0.5 ${mine ? 'self-end' : 'self-start'}`} data-testid="call-msg-reacts">
                          <Menu align={mine ? 'end' : 'start'} testid="call-msg-reacts-pill"
                            triggerClass={`inline-flex items-center gap-1 h-6 ps-1 pe-1.5 rounded-full border cursor-pointer ${mineReacted ? 'border-green-500 bg-[color-mix(in_srgb,var(--color-green-400)_16%,transparent)]' : 'border-[color:var(--line)] bg-[var(--surface)] hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]'}`}
                            trigger={<span className="inline-flex items-center gap-1" title={breakdown}>
                              <span className="flex -space-x-2">
                                {latest3.map(([r], k) => (
                                  <span key={r} style={{ zIndex: latest3.length - k }} className={`relative inline-grid place-items-center h-[1.3rem] rounded-full bg-[var(--surface)] border border-[color:var(--line)] text-[0.72rem] leading-none overflow-hidden ${isTag(r) ? 'px-1.5 max-w-[3.75rem] whitespace-nowrap' : 'w-[1.3rem]'}`}>{r}</span>
                                ))}
                              </span>
                              <span className="text-[0.72rem] font-medium text-ink-soft ps-0.5">{total}</span>
                            </span>}>
                            <div className="min-w-[11rem] max-w-[16rem] flex flex-col gap-0.5">
                              {reacts.map(([r, names]) => (
                                <button key={r} type="button" onClick={() => reactToMsg(m.id, r)}
                                  className={`flex items-start gap-2 px-2 py-1.5 rounded-md text-start hover:bg-[color-mix(in_srgb,var(--ink)_6%,transparent)] ${names.includes(name || s.you) ? 'bg-[color-mix(in_srgb,var(--color-green-400)_12%,transparent)]' : ''}`}>
                                  <span className="text-[0.95rem] leading-tight shrink-0">{r}</span>
                                  <span className="text-[0.78rem] text-ink-soft leading-snug">{names.join(', ')}</span>
                                </button>
                              ))}
                            </div>
                          </Menu>
                        </div>
                      )
                    })()}
                  </div>
                )
              })}
            </div>
            {/* The field and the button ARE the bar: no frame, no gaps. */}
            <div className="flex items-stretch shrink-0 h-12 border-t border-[color:var(--line)]" data-testid="call-chat-compose">
              <input value={msg} onChange={(e) => { setMsg(e.target.value); sayTyping(e.target.value) }} onKeyDown={(e) => { if (e.key === 'Enter') { typingSent.current = 0; sendChat() } }} placeholder={s.typeMsg} aria-label={s.typeMsg} data-testid="call-chat-input"
                className="flex-1 min-w-0 h-full px-3.5 border-0 rounded-none bg-transparent text-ink text-[0.95rem] outline-none placeholder:text-ink-faint" />
              <button type="button" onClick={sendChat} data-testid="call-chat-send"
                className="shrink-0 h-full px-5 border-0 rounded-none bg-green-600 text-sand-50 font-semibold text-[0.92rem] cursor-pointer hover:bg-green-700">{s.send}</button>
            </div>
          </aside>
        )}
        {showReactions && (
          <aside style={dockStyle} className={`relative w-full sm:w-[var(--dock-w)] shrink-0 border-s border-[color:var(--line)] bg-[var(--surface)] flex flex-col max-[640px]:w-full max-[640px]:border-s-0 max-[640px]:border-t ${maximized ? 'max-[640px]:flex-1' : 'max-[640px]:[height:var(--dock-h,46vh)]'}`} data-testid="call-reactions-panel">
            <DockResizer width={dockW} onWidth={setDockW} />
            {dockHeader}
            <div className="flex-1 overflow-y-auto p-3">{reactionPicker(sendReaction, 'w-full')}</div>
          </aside>
        )}
      </div>

      {/* ---- mobile bottom bar ---- */}
      <footer className="hidden max-[640px]:flex items-center gap-1.5 px-2 py-2 border-t border-[color:var(--line)] bg-[var(--surface)]">
        <IconBtn onClick={toggleCam} active={cam} title={cam ? s.camOff : s.camOn}>{cam ? <CameraIcon /> : <CamOffIcon />}</IconBtn>
        <IconBtn onClick={toggleMic} active={mic} danger={!mic} flash={speaking} title={mic ? s.muteMe : s.unmuteMe}>{mic ? <MicIcon /> : <MicOffIcon />}</IconBtn>
        {/* Each panel of the dock is its own icon here, as on desktop: the dock's
            title used to be a dropdown, and a put-away dock left a bar of its own
            above this one — a second people icon a tap away from the first. */}
        <IconBtn onClick={() => toggleMode('p')} active={showParticipants} title={s.participants} testid="call-participants-open" badge={unseen.p || undefined}><UsersIcon /></IconBtn>
        <IconBtn onClick={() => toggleMode('c')} active={showChat} title={s.chat} testid="call-chat-open" badge={unseen.c || undefined}><ChatIcon /></IconBtn>
        <IconBtn onClick={() => toggleMode('r')} active={showReactions} title={s.reactions} testid="call-react-open"><SmileIcon /></IconBtn>
        {/* Ending the call sits apart, across the bar from the mic, settings beside it. */}
        <div className="flex-1" />
        {deviceMenu(true)}
        <IconBtn onClick={() => hangup()} title={isGuest ? s.hangUp : s.endMeeting} danger big>{isGuest ? <PhoneIcon /> : <EndCallIcon />}</IconBtn>
      </footer>

      {mutedTalking && !mic && (
        <div role="status" data-testid="call-muted-talking"
          className="fixed bottom-16 max-[640px]:bottom-20 left-1/2 -translate-x-1/2 z-[91] flex items-center gap-2 ps-4 pe-1 py-1 bg-[var(--surface)] text-ink border border-[color:var(--line)] rounded-md shadow-[var(--shadow-md)] text-[0.9rem] whitespace-nowrap">
          <MicOffIcon />
          <span>{s.mutedTalking}</span>
          <button type="button" onClick={() => { setMutedTalking(false); void toggleMic() }} data-testid="call-muted-talking-unmute"
            className="h-8 px-3 rounded-md border-0 bg-green-600 text-sand-100 font-semibold cursor-pointer">{s.unmuteMe}</button>
          <button type="button" onClick={() => { setMutedTalking(false); setMutedQuiet(true) }} aria-label={s.close} title={s.close} data-testid="call-muted-talking-dismiss"
            className="w-8 h-8 grid place-items-center rounded-md bg-transparent border-0 cursor-pointer text-[1.05rem] leading-none opacity-70 hover:opacity-100">✕</button>
        </div>
      )}
      {toast && <div className="fixed bottom-16 max-[640px]:bottom-20 left-1/2 -translate-x-1/2 z-[90] bg-green-700 text-sand-100 px-4 py-2 rounded-md shadow-[var(--shadow-md)] text-[0.9rem]">{toast}</div>}
    </div>,
    document.body,
  )
}
