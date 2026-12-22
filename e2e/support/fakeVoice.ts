// WAV files for Chromium's fake microphone (`--use-file-for-fake-audio-capture`),
// which plays them on a loop: a voice-like sound (a tone swelling four times a
// second, like syllables) or silence. Written once per run into the temp dir.
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function fakeVoiceWav(kind: 'talking' | 'silent'): string {
  const rate = 48_000, seconds = 4, n = rate * seconds
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const t = i / rate
    const v = kind === 'silent' ? 0 : 0.3 * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t)) * Math.sin(2 * Math.PI * 220 * t) * (1 + 0.3 * Math.sin(2 * Math.PI * 3 * 220 * t))
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2)
  }
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  const path = join(tmpdir(), `bis-fake-voice-${kind}.wav`)
  writeFileSync(path, Buffer.concat([h, data]))
  return path
}

export function fakeVoiceArgs(kind: 'talking' | 'silent'): string[] {
  return ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', `--use-file-for-fake-audio-capture=${fakeVoiceWav(kind)}`]
}
