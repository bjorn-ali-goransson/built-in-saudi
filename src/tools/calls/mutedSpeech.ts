// "You're muted — unmute?": while muted, the microphone is listened to HERE
// ONLY. The stream is opened apart from the call's, never added to a
// connection, and only its loudness is read. It is opened only once the
// browser already allows the microphone, so listening never asks for it.

/** Loudness, in dBFS of the RMS, above which a frame counts as talking. */
export const SPEECH_DB = -42
const FRAME_MS = 100
/** Out of the last WINDOW frames, HITS must be talking: about a second of speech. */
const WINDOW = 15, HITS = 8

/** Whether the browser already lets this page use a microphone, asking nobody. */
export async function micAllowed(): Promise<boolean> {
  try { return (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state === 'granted' }
  catch { return false }
}

/** Calls `onSpeech` once when somebody talks for about a second; returns stop(). */
export function listenForSpeech(deviceId: string | undefined, onSpeech: () => void): () => void {
  let stopped = false, stream: MediaStream | null = null, ctx: AudioContext | null = null, timer = 0
  void (async () => {
    if (!(await micAllowed()) || stopped) return
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // Echo cancellation keeps the others' voices from the speaker out of it.
        audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      })
    } catch { return }
    if (stopped) { stream.getTracks().forEach((t) => t.stop()); return }
    ctx = new AudioContext()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 2048
    ctx.createMediaStreamSource(stream).connect(analyser)
    const buf = new Float32Array(analyser.fftSize), recent: boolean[] = []
    // For the specs: a quiet room asks nothing only if it was listened to.
    ;(window as unknown as { __mutedListening?: boolean }).__mutedListening = true
    timer = window.setInterval(() => {
      if (ctx?.state === 'suspended') void ctx.resume()
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (const v of buf) sum += v * v
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-9)
      recent.push(db > SPEECH_DB)
      if (recent.length > WINDOW) recent.shift()
      if (recent.filter(Boolean).length >= HITS) { recent.length = 0; onSpeech() }
    }, FRAME_MS)
  })()
  return () => {
    stopped = true
    ;(window as unknown as { __mutedListening?: boolean }).__mutedListening = false
    window.clearInterval(timer)
    stream?.getTracks().forEach((t) => t.stop())
    void ctx?.close()
  }
}
