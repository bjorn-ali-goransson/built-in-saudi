// Presentational pieces for the Calls tool — stateless-ish building blocks the
// orchestrator (CallsTool) composes. Kept here so the main file stays about flow.
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button } from '../../components/ui'
import { UsersIcon, MicIcon, MicOffIcon, UserPlusIcon, CheckIcon, ClockIcon, ShieldIcon } from '../../components/icons'
import { failReason, type ConnectFailure, type DiagSnapshot, type PeerInfo } from './rtc'
import { initials } from './helpers'

/** One line a person can paste into a message to us: what this side tried and
 *  what came back. Candidate types only (host / srflx / relay), never addresses. */
export function failSummary(f: ConnectFailure): string {
  const l = (a: string[]) => a.length ? a.join('/') : 'none'
  return `${failReason(f)} · ${f.why} after ${Math.round(f.ms / 1000)}s · ours ${l(f.local)} · theirs ${l(f.remote)} · relay ${f.relayConfigured ? 'yes' : 'no'}${f.turnErrors.length ? ` (${f.turnErrors.join(', ')})` : ''}`
}

// A connection that did not come up, said out loud: the cause in words, the
// technical line under it (so a screenshot is enough to diagnose it), and what to
// do. Never a toast — a toast is gone before anybody reads it.
export function ConnFailPanel({ title, f, reasons, retry, dismiss, labels, dark }: {
  title: string; f: ConnectFailure; reasons: Record<string, string>
  retry?: () => void; dismiss?: () => void; dark?: boolean
  labels: { tryAgain: string; copyDetails: string; copiedDetails: string; dismiss: string }
}) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    const text = JSON.stringify({ ...f, reason: failReason(f), at: new Date().toISOString(), ua: navigator.userAgent }, null, 1)
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 2500) } catch { /* no clipboard: the line on screen still says it */ }
  }
  const btn = 'h-9 px-3 rounded-md text-[0.85rem] font-semibold cursor-pointer border'
  return (
    <div role="alert" data-testid="call-conn-fail" data-reason={failReason(f)}
      className={`w-full rounded-lg border-2 px-3.5 py-3 flex flex-col gap-2 text-start ${dark ? 'border-[#ff8a7a] bg-[color-mix(in_srgb,#d33_28%,transparent)] text-[color:var(--sp-fg,#fff)]' : 'border-[#d33] bg-[color-mix(in_srgb,#d33_10%,var(--surface))] text-ink'}`}>
      <p className="m-0 text-[1rem] font-semibold leading-snug flex items-center gap-2"><span aria-hidden="true">⚠</span> {title}</p>
      <p className="m-0 text-[0.9rem] leading-relaxed" data-testid="call-conn-fail-why">{reasons[failReason(f)]}</p>
      <p className="m-0 font-mono text-[0.68rem] leading-snug opacity-75 break-all" data-testid="call-conn-fail-detail" dir="ltr">{failSummary(f)}</p>
      <div className="flex flex-wrap gap-2 pt-0.5">
        {retry && <button type="button" onClick={retry} data-testid="call-conn-retry" className={`${btn} ${dark ? 'bg-sand-100 text-green-800 border-sand-100' : 'bg-green-700 text-sand-100 border-green-700'}`}>{labels.tryAgain}</button>}
        <button type="button" onClick={() => void copy()} data-testid="call-conn-copy" className={`${btn} bg-transparent ${dark ? 'border-sand-100/40' : 'border-[color:var(--line)]'}`}>{copied ? labels.copiedDetails : labels.copyDetails}</button>
        {dismiss && <button type="button" onClick={dismiss} data-testid="call-conn-dismiss" className={`${btn} bg-transparent border-transparent opacity-80`}>{labels.dismiss}</button>}
      </div>
    </div>
  )
}

export function StreamVideo({ stream, className, muted, mirror, onSize }: { stream: MediaStream; className?: string; muted?: boolean; mirror?: boolean; onSize?: (cssPx: number) => void }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => { if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream }, [stream])
  // Same receiver-driven sizing as the tiles: tell the sender how big we're showing
  // them, and 0 on unmount so they stop sending once we're not showing them at all.
  useEffect(() => {
    const el = ref.current
    if (!el || !onSize) return
    const ro = new ResizeObserver(() => onSize(el.clientWidth))
    ro.observe(el)
    onSize(el.clientWidth)
    return () => { ro.disconnect(); onSize(0) }
  }, [onSize])
  return <video ref={ref} autoPlay playsInline muted={muted} className={`${mirror ? '-scale-x-100 ' : ''}${className || ''}`} />
}

// The host's "Waiting in the lobby" list — a card of guests with a Let-in button.
export function LobbyList({ waiting, admit, hint, title, admitLabel, leftLabel, leftAt, locale, left, live, staleIds, dismiss, dismissLabel }: { waiting: [string, PeerInfo][]; admit: (id: string) => void; hint: string; title: string; admitLabel: string; leftLabel: string; leftAt?: (at: number, locale: string) => string; locale?: string; left?: { id: string; name: string; at?: number }[]; live?: boolean; staleIds?: Set<string>; dismiss?: () => void; dismissLabel?: string }) {
  const gone = left || []
  if (waiting.length === 0 && gone.length === 0) return live ? null : <p className="max-w-[30rem] text-[0.85rem] text-ink-faint">{hint}</p>
  return (
    <div className="max-w-[30rem] rounded-lg border border-[color:var(--line)] bg-[var(--surface)] p-4 flex flex-col gap-2.5" data-testid={live ? 'call-lobby-live' : 'call-lobby'}>
      <p className="text-[0.82rem] font-semibold text-ink-soft flex items-center justify-between gap-2">
        <span className="flex-1">{title}</span>
        <span className="font-mono text-ink-faint">{waiting.length}</span>
        {dismiss && <button type="button" onClick={dismiss} aria-label={dismissLabel} title={dismissLabel} data-testid="call-lobby-dismiss"
          className="-my-1 -me-2 h-7 w-7 grid place-items-center rounded-md bg-transparent border-0 text-ink-faint hover:text-ink hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] cursor-pointer text-[1rem] leading-none">✕</button>}
      </p>
      {waiting.map(([id, info]) => (
        <div key={id} className={`flex items-center gap-3 transition-opacity duration-500 ${staleIds?.has(id) ? 'opacity-40' : ''}`}>
          <span className="w-8 h-8 rounded-full bg-[color-mix(in_srgb,var(--color-green-400)_22%,transparent)] text-green-700 grid place-items-center text-[0.78rem] font-semibold shrink-0" aria-hidden="true">{initials(info.name)}</span>
          <span className="flex-1 text-[0.92rem] text-ink truncate">{info.name || '•'}</span>
          <Button variant="primary" onClick={() => admit(id)} data-testid="call-admit" className="!py-1 !px-3 text-[0.8rem] shrink-0">{admitLabel}</Button>
        </div>
      ))}
      {gone.map((w) => (
        <div key={w.id} className="flex items-center gap-3 opacity-55" data-testid="call-lobby-left">
          <span className="w-8 h-8 rounded-full bg-[color-mix(in_srgb,var(--ink)_10%,transparent)] text-ink-faint grid place-items-center text-[0.78rem] font-semibold shrink-0" aria-hidden="true">{initials(w.name)}</span>
          <span className="flex-1 text-[0.92rem] text-ink-soft truncate line-through decoration-1">{w.name || '•'}</span>
          <span className="text-[0.78rem] text-ink-faint italic shrink-0" data-testid="call-lobby-left-when">{w.at && leftAt ? leftAt(w.at, locale || 'en') : leftLabel}</span>
          {/* The same button as for somebody waiting, greyed: they cannot be let in now. */}
          <Button variant="primary" disabled data-testid="call-lobby-left-admit" className="!py-1 !px-3 text-[0.8rem] shrink-0 opacity-50 cursor-not-allowed">{admitLabel}</Button>
        </div>
      ))}
    </div>
  )
}

// A borderless toolbar icon button: shaded on hover, extra-shaded when active.
export function IconBtn({ onClick, title, active, danger, children, testid, badge, big, flash }: { onClick: () => void; title: string; active?: boolean; danger?: boolean; children: ReactNode; testid?: string; badge?: number; big?: boolean; flash?: boolean }) {
  return (
    <button type="button" onClick={onClick} title={title} aria-label={title} aria-pressed={active} data-testid={testid}
      className={`relative grid place-items-center h-9 min-w-9 px-2 rounded-md border-0 cursor-pointer transition-colors ${big ? '[&_svg]:w-[23px] [&_svg]:h-[23px]' : '[&_svg]:w-[18px] [&_svg]:h-[18px]'} ${
        flash ? 'bg-[color-mix(in_srgb,var(--color-green-500)_28%,transparent)] text-green-700 ring-2 ring-green-500 [animation:mic-pulse_0.9s_ease-in-out_infinite]'
          : danger ? 'bg-transparent text-[var(--danger)] hover:bg-[color-mix(in_srgb,var(--danger)_15%,transparent)]'
            : active ? 'bg-[color-mix(in_srgb,var(--ink)_15%,transparent)] text-ink'
              : 'bg-transparent text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] hover:text-ink'}`}>
      {children}
      {badge ? <span className="absolute -top-1 -end-1 min-w-[15px] h-[15px] px-1 rounded-full bg-gold-500 text-white text-[0.6rem] font-bold grid place-items-center">{badge}</span> : null}
    </button>
  )
}

// "Send them a quick note" composer, shown when the link owner declines a caller.
// Canned choices fill the box; the note (canned or custom, possibly empty) is what
// the caller sees as the reason. Rendered as an edge-docked bottom sheet.
export function DeclineComposer({ title, canned, placeholder, sendLabel, justLabel, cancelLabel, onSend, onCancel }: { title: string; canned: string[]; placeholder: string; sendLabel: string; justLabel: string; cancelLabel: string; onSend: (msg: string) => void; onCancel: () => void }) {
  const [text, setText] = useState('')
  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/50" onClick={onCancel} data-testid="call-decline-composer">
      <div className="w-full sm:max-w-[26rem] bg-paper text-ink border-t sm:border border-[color:var(--line-soft)] sm:rounded-lg p-4 flex flex-col gap-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-[0.95rem] font-semibold">{title}</p>
        <div className="flex flex-wrap gap-2">
          {canned.map((c) => (
            <button key={c} type="button" onClick={() => setText(c)} data-testid="call-decline-canned"
              className={`text-[0.8rem] px-2.5 h-8 rounded-md border cursor-pointer transition-colors ${text === c ? 'border-green-600 bg-green-600/10 text-green-800' : 'border-[color:var(--line-soft)] bg-transparent text-ink-soft hover:bg-black/5'}`}>{c}</button>
          ))}
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value.slice(0, 200))} placeholder={placeholder} rows={2} data-testid="call-decline-text"
          className="w-full resize-none rounded-md border border-[color:var(--line-soft)] bg-paper px-3 py-2 text-[0.9rem] outline-none focus:border-green-600" />
        <div className="flex items-center gap-2 flex-wrap">
          <Button variant="primary" onClick={() => onSend(text.trim())} data-testid="call-decline-send">{sendLabel}</Button>
          <button type="button" onClick={() => onSend('')} data-testid="call-decline-just" className="text-[0.82rem] text-ink-faint hover:text-ink bg-transparent border-0 cursor-pointer underline underline-offset-2">{justLabel}</button>
          <button type="button" onClick={onCancel} data-testid="call-decline-cancel" className="ms-auto text-[0.82rem] text-ink-faint hover:text-ink bg-transparent border-0 cursor-pointer">{cancelLabel}</button>
        </div>
      </div>
    </div>
  )
}

// A dropdown: a trigger button + a floating panel that closes on outside click.
export function Menu({ trigger, triggerClass, children, align = 'start', up, testid, full }: { trigger: ReactNode; triggerClass?: string; children: ReactNode; align?: 'start' | 'end'; up?: boolean; testid?: string; full?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (!open) return; const h = (e: Event) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }; document.addEventListener('pointerdown', h); return () => document.removeEventListener('pointerdown', h) }, [open])
  return (
    <div ref={ref} className={`relative ${full ? 'w-full' : ''}`}>
      <button type="button" onClick={() => setOpen((v) => !v)} data-testid={testid} className={triggerClass}>{trigger}</button>
      {open && (
        // max-w keeps it on-screen; `full` makes it span the trigger width (mobile bars).
        <div onClick={() => setOpen(false)} className={`absolute z-40 ${full ? 'w-full' : 'min-w-[11rem]'} max-w-[calc(100vw-1rem)] bg-[var(--surface)] border border-[color:var(--line)] rounded-lg shadow-[var(--shadow-md)] p-1 ${up ? 'bottom-full mb-1' : 'top-full mt-1'} ${align === 'end' ? 'end-0' : 'start-0'}`}>{children}</div>
      )}
    </div>
  )
}
export function MenuItem({ icon, label, onClick, active, testid }: { icon?: ReactNode; label: string; onClick: () => void; active?: boolean; testid?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid={testid}
      className={`flex items-center gap-2.5 w-full px-3 py-2 rounded-md text-start text-[0.88rem] bg-transparent border-0 cursor-pointer whitespace-nowrap hover:bg-[color-mix(in_srgb,var(--ink)_7%,transparent)] [&_svg]:w-[18px] [&_svg]:h-[18px] ${active ? 'text-green-700 font-semibold' : 'text-ink'}`}>
      {icon}{label}
    </button>
  )
}
export const dropTrigger = 'flex items-center gap-1.5 h-9 px-2.5 rounded-md border-0 bg-transparent text-ink-soft hover:bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] hover:text-ink cursor-pointer text-[0.9rem] font-medium [&_svg]:w-[18px] [&_svg]:h-[18px]'

// Remote audio plays through dedicated, always-mounted <audio> sinks rather than
// the tile's <video>: a cam-off tile hides its video (`invisible`), and some
// browsers (iOS Safari especially) won't play audio from a hidden video. The
// late-arriving audio track can also be autoplay-blocked, so retry play() on the
// next user gesture. One sink per remote peer stream.
function PeerAudio({ stream, sinkId }: { stream: MediaStream; sinkId?: string }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (el.srcObject !== stream) el.srcObject = stream
    const play = () => { el.play?.().catch(() => {}) }
    play()
    document.addEventListener('pointerdown', play)
    document.addEventListener('keydown', play)
    return () => { document.removeEventListener('pointerdown', play); document.removeEventListener('keydown', play) }
  }, [stream])
  // Route playback to the chosen speaker (output device). setSinkId isn't in the
  // lib DOM types and is unsupported on some browsers, so guard + cast.
  useEffect(() => {
    const el = ref.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null
    if (el && sinkId && el.setSinkId) el.setSinkId(sinkId).catch(() => {})
  }, [sinkId, stream])
  return <audio ref={ref} autoPlay className="hidden" />
}
export function AudioSinks({ streams, sinkId }: { streams: [string, MediaStream][]; sinkId?: string }) {
  return <>{streams.map(([id, s]) => <PeerAudio key={id} stream={s} sinkId={sinkId} />)}</>
}

// One labelled section of the device picker (Camera / Microphone / Speaker). With
// no explicit choice yet, the first device is shown as active (the browser default).
export function DeviceGroup({ label, items, value, onPick, note, testid }: { label: string; items: MediaDeviceInfo[]; value: string; onPick: (id: string) => void; note?: string; testid?: string }) {
  return (
    <div data-testid={testid} className="py-1 border-t border-[color:var(--line-soft)] first:border-t-0">
      <p className="px-3 pt-1 pb-0.5 text-[0.66rem] font-semibold uppercase tracking-wide text-ink-faint">{label}</p>
      {note && <p className="px-3 pb-1 text-[0.72rem] text-ink-faint">{note}</p>}
      {items.length === 0
        ? <p className="px-3 py-1 text-[0.82rem] text-ink-faint/70">—</p>
        : items.map((d, i) => (
          <MenuItem key={d.deviceId || i} label={d.label || `${label} ${i + 1}`}
            active={value ? value === d.deviceId : i === 0} onClick={() => onPick(d.deviceId)} />
        ))}
    </div>
  )
}

// Voice-activity detection: true while the stream's audio is above a speaking
// threshold (with a short linger so it doesn't strobe). Taps the mic via a Web
// Audio analyser — never connected to output, so it can't cause echo. `active`
// gates it to when the mic is actually on.
export function useSpeaking(stream: MediaStream | null, active: boolean): boolean {
  const [speaking, setSpeaking] = useState(false)
  useEffect(() => {
    const track = active ? stream?.getAudioTracks()[0] : null
    if (!track) { setSpeaking(false); return }
    let ctx: AudioContext | null = null
    let iv = 0
    let lastAbove = 0
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AC) return
      ctx = new AC()
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser)
      const data = new Uint8Array(analyser.frequencyBinCount)
      iv = window.setInterval(() => {
        analyser.getByteTimeDomainData(data)
        let sum = 0
        for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v }
        const rms = Math.sqrt(sum / data.length)
        const now = ctx!.currentTime * 1000
        if (rms > 0.035) lastAbove = now
        const on = now - lastAbove < 350
        setSpeaking((prev) => (prev === on ? prev : on))
      }, 100)
    } catch { /* audio unavailable */ }
    return () => { window.clearInterval(iv); ctx?.close().catch(() => {}) }
  }, [stream, active])
  return speaking
}

// Multi-stream voice-activity detection (#239). Returns the set of ids whose audio
// is currently above the speaking threshold, so the caller can highlight whoever is
// talking. Keeps one analyser per id and rebuilds only when the set of ids or their
// audio tracks changes — a roster re-render doesn't tear every AudioContext down.
// Same tap-only approach as useSpeaking: never connected to output, so no echo.
/** The names last said to be speaking, kept for `holdMs` after they fall silent.
 *  The speaking detector lets go after 350 ms (right for a tile's highlight), but a
 *  pill that comes and goes with every breath is unreadable; it stays put across a
 *  pause and changes at once when somebody else speaks. */
export function useLingering(names: string[], holdMs: number): string[] {
  const [shown, setShown] = useState<string[]>(names)
  const key = names.join('\u0000')
  useEffect(() => {
    if (names.length) { setShown(names); return }
    const t = window.setTimeout(() => setShown([]), holdMs)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, holdMs])
  return shown
}

export function useSpeakingSet(streams: [string, MediaStream][]): Set<string> {
  const [speaking, setSpeaking] = useState<Set<string>>(() => new Set())
  // A cheap signature so the effect only re-runs when a stream/track actually changes.
  const key = streams.map(([id, st]) => `${id}:${st.getAudioTracks()[0]?.id || ''}`).join('|')
  useEffect(() => {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return
    let ctx: AudioContext
    try { ctx = new AC() } catch { return }
    ctx.resume?.().catch(() => {}) // may start suspended before a gesture
    const nodes: { id: string; analyser: AnalyserNode; data: Uint8Array<ArrayBuffer>; lastAbove: number }[] = []
    for (const [id, st] of streams) {
      const track = st.getAudioTracks()[0]
      if (!track) continue
      try {
        const analyser = ctx.createAnalyser(); analyser.fftSize = 512
        ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser)
        nodes.push({ id, analyser, data: new Uint8Array(analyser.frequencyBinCount), lastAbove: 0 })
      } catch { /* a stream with no live audio */ }
    }
    if (nodes.length === 0) { setSpeaking((prev) => (prev.size ? new Set() : prev)); return () => { ctx.close().catch(() => {}) } }
    const iv = window.setInterval(() => {
      const now = ctx.currentTime * 1000
      const next = new Set<string>()
      for (const n of nodes) {
        n.analyser.getByteTimeDomainData(n.data)
        let sum = 0
        for (let i = 0; i < n.data.length; i++) { const v = (n.data[i] - 128) / 128; sum += v * v }
        if (Math.sqrt(sum / n.data.length) > 0.035) n.lastAbove = now
        if (now - n.lastAbove < 350) next.add(n.id) // short linger so it doesn't strobe
      }
      setSpeaking((prev) => (prev.size === next.size && [...next].every((x) => prev.has(x)) ? prev : next))
    }, 100)
    return () => { window.clearInterval(iv); ctx.close().catch(() => {}) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return speaking
}

// A live read-out of the call's connection + media state, so a tester can screenshot
// exactly what's happening (is the mic acquired? is audio being sent/received? did
// the peer connection actually connect?). Toggled from the participants panel.
export function DebugPanel({ diag, mic, cam }: { diag: DiagSnapshot | null; mic: boolean; cam: boolean }) {
  const line = 'font-mono text-[0.62rem] leading-[1.35] break-all'
  return (
    <div className="rounded-md border border-[color:var(--line)] bg-[color-mix(in_srgb,var(--ink)_4%,var(--surface))] p-2 flex flex-col gap-1" data-testid="call-debug">
      <p className="text-[0.62rem] font-semibold uppercase tracking-wide text-ink-faint">Diagnostics · UI mic {mic ? 'on' : 'off'} / cam {cam ? 'on' : 'off'}</p>
      {!diag ? <p className={line}>connecting…</p> : (
        <>
          <p className={line}>me {diag.me} · {diag.role} · inCall {String(diag.inCall)} · muted {String(diag.muted)}</p>
          <p className={line}>myMic [{diag.mic}] · myCam [{diag.cam}]</p>
          <p className={line}>relay configured {String(diag.relay)} · path <b>{diag.path}</b></p>
          {diag.peers.length === 0 && <p className={line}>no peers connected</p>}
          {diag.peers.map((p) => (
            <div key={p.id} className={`${line} border-t border-[color:var(--line-soft)] pt-1`}>
              <div>▸ {p.name} ({p.id}) theirInCall {String(p.theirInCall)}</div>
              <div>conn <b>{p.conn}</b> · ice {p.ice} · dc {p.dc} · path {p.path}</div>
              <div>cands ours [{p.local}] · theirs [{p.remote}]</div>
              <div>sendMic [{p.sendMic}] · sendCam [{p.sendCam}]</div>
              <div>recvAudio [{p.recvAudio}] · recvVideo [{p.recvVideo}]</div>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

// A participant square. The <video> stays mounted whenever there's a stream; it's
// always muted (audio is handled by the AudioSinks above), the avatar overlays it.
export function ParticipantTile({ name, stream, camOn, muted, self, onMute, muteLabel, idle, idleLabel, reconnecting, reconnectingLabel, onSize, onAdd, added, addLabel, addedLabel, speaking, pending, pendingLabel, onVerify, verifyLabel }: { name: string; stream?: MediaStream | null; camOn: boolean; muted: boolean; self: boolean; onMute?: () => void; muteLabel: string; idle?: boolean; idleLabel?: string; reconnecting?: boolean; reconnectingLabel?: string; onSize?: (cssPx: number) => void; onAdd?: () => void; added?: boolean; addLabel?: string; addedLabel?: string; speaking?: boolean; pending?: boolean; pendingLabel?: string; onVerify?: () => void; verifyLabel?: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { const el = ref.current; if (el && stream && el.srcObject !== stream) { el.srcObject = stream; el.play?.().catch(() => {}) } }, [stream])
  // Report how wide this tile actually is, so the SENDER can encode for it instead
  // of pushing a 960px frame into a 150px box (#214).
  useEffect(() => {
    const el = box.current
    if (!el || !onSize) return
    const ro = new ResizeObserver(() => onSize(el.clientWidth))
    ro.observe(el)
    onSize(el.clientWidth)
    // 0 on unmount (dock closed, switched to chat) → the sender stops sending.
    return () => { ro.disconnect(); onSize(0) }
  }, [onSize])
  return (
    <div ref={box} data-speaking={speaking ? '1' : undefined} className={`group relative w-full aspect-square max-[640px]:aspect-auto max-[640px]:h-full max-[640px]:min-h-0 min-w-0 overflow-hidden bg-[color-mix(in_srgb,var(--ink)_8%,var(--surface))] transition-[opacity,filter] duration-500 ${idle ? 'opacity-40 grayscale' : ''} ${speaking ? 'ring-2 ring-inset ring-green-400' : ''}`} title={idle ? idleLabel : undefined}>
      {stream && <video ref={ref} autoPlay playsInline muted className={`absolute inset-0 w-full h-full object-cover ${self ? '-scale-x-100' : ''} ${camOn ? '' : 'invisible'}`} />}
      {!camOn && <div className="absolute inset-0 grid place-items-center bg-[color-mix(in_srgb,var(--ink)_8%,var(--surface))] text-ink-faint/60"><UsersIcon className="w-9 h-9" /></div>}
      {/* The connection broke and is being rebuilt: say so over their picture. */}
      {reconnecting && (
        <div className="absolute inset-0 grid place-items-center bg-black/35" data-testid="call-tile-reconnecting">
          <span role="status" aria-label={reconnectingLabel} title={reconnectingLabel} className="inline-block size-9 rounded-full border-[3px] border-white/40 border-t-white animate-[spin_0.8s_linear_infinite]" />
        </div>
      )}
      {idle && !reconnecting && <span className="absolute top-1.5 end-1.5 w-2 h-2 rounded-full bg-amber-400 ring-2 ring-black/30 animate-pulse" aria-hidden="true" />}
      {/* A fixed height: every tile's tag lines up whatever controls it holds. */}
      <div className={`absolute inset-x-0 bottom-0 flex items-center gap-1.5 px-2 h-6 text-white text-[0.72rem] transition-colors ${speaking ? 'bg-green-700/75' : 'bg-black/45'}`} data-testid="call-tag">
        {muted ? <MicOffIcon className="w-3.5 h-3.5 text-red-300 shrink-0" /> : <MicIcon className={`w-3.5 h-3.5 shrink-0 ${speaking ? 'text-green-100' : ''}`} />}
        <span className={`truncate flex-1 ${speaking ? 'font-semibold' : ''}`}>{name}{self ? ' ·' : ''}</span>
        {/* They publish a call-me link → offer to keep them (#221). Stays visible
            once saved, so it reads as state rather than a control that vanished. */}
        {!self && onAdd && (
          <button type="button" onClick={onAdd} disabled={pending} title={pending ? pendingLabel : added ? addedLabel : addLabel} aria-label={pending ? pendingLabel : added ? addedLabel : addLabel} data-testid="call-add-contact" data-pending={pending ? '1' : undefined}
            className={`grid place-items-center w-5 h-5 rounded border-0 transition-opacity ${added ? 'bg-green-600 text-white opacity-100 cursor-pointer' : pending ? 'bg-white/15 text-white/70 opacity-100 cursor-default' : 'bg-white/15 hover:bg-white/30 text-white opacity-0 group-hover:opacity-100 cursor-pointer'}`}>
            {added ? <CheckIcon className="w-3.5 h-3.5" /> : pending ? <ClockIcon className="w-3.5 h-3.5" /> : <UserPlusIcon className="w-3.5 h-3.5" />}
          </button>
        )}
        {!self && onVerify && (
          <button type="button" onClick={onVerify} title={verifyLabel} aria-label={verifyLabel} data-testid="call-verify"
            className="opacity-70 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 hover:opacity-100 focus-visible:opacity-100 grid place-items-center shrink-0 p-0 bg-transparent text-white border-0 cursor-pointer transition-opacity">
            <ShieldIcon className="w-3.5 h-3.5" />
          </button>
        )}
        {!self && onMute && !muted && (
          <button type="button" onClick={onMute} title={muteLabel} aria-label={muteLabel}
            className="opacity-0 group-hover:opacity-100 grid place-items-center w-5 h-5 rounded bg-white/15 hover:bg-white/30 border-0 cursor-pointer transition-opacity">
            <MicOffIcon className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}

/** Desktop-only drag handle for the side dock's width (#218). Sits on the dock's
 *  inline-start edge; dragging toward the stage widens it. Hidden on mobile, where
 *  the dock is full-width and resizes vertically instead. */
export function DockResizer({ width, onWidth, min = 240, max = 720 }: { width: number; onWidth: (w: number) => void; min?: number; max?: number }) {
  const drag = useRef<{ x: number; w: number; rtl: boolean } | null>(null)
  return (
    <div
      role="separator" aria-orientation="vertical" aria-label="Resize panel" data-testid="call-dock-resize"
      className="hidden sm:block absolute inset-y-0 start-0 w-1.5 -ms-[3px] z-20 cursor-col-resize touch-none select-none
                 before:content-[''] before:absolute before:inset-y-0 before:start-[3px] before:w-px before:bg-transparent hover:before:bg-green-500"
      onPointerDown={(e) => {
        drag.current = { x: e.clientX, w: width, rtl: document.documentElement.dir === 'rtl' }
        ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        const delta = d.rtl ? e.clientX - d.x : d.x - e.clientX
        onWidth(Math.max(min, Math.min(max, Math.round(d.w + delta))))
      }}
      onPointerUp={(e) => { drag.current = null; try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* */ } }}
      onPointerCancel={() => { drag.current = null }}
    />
  )
}
