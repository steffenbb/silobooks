/**
 * Audio: decode the model's 24 kHz audio, stitch a chapter's chunks with
 * 0.6 s of silence between them, normalise to -16 LUFS and encode MP3 with ffmpeg.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SAMPLE_RATE = 24000;
export const GAP_SECONDS = 0.6;

/**
 * 16-bit mono PCM from one audio part. WAV (RIFF) parts are unwrapped by
 * finding the `data` chunk; headerless audio/l16 is taken as is (big-endian
 * per the L16 MIME type, so it is byte-swapped).
 */
export function toPcm(buf: Buffer, mime: string | null): { pcm: Buffer; rate: number } {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let off = 12;
    let rate = SAMPLE_RATE;
    let channels = 1;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      let size = buf.readUInt32LE(off + 4);
      if (id === 'fmt ') {
        channels = buf.readUInt16LE(off + 10);
        rate = buf.readUInt32LE(off + 12);
      } else if (id === 'data') {
        // Streamed WAVs may carry a placeholder size; take the rest of the buffer then.
        if (size === 0 || size === 0xffffffff || off + 8 + size > buf.length) size = buf.length - off - 8;
        let pcm = buf.subarray(off + 8, off + 8 + size);
        if (channels === 2) pcm = downmix(pcm);
        return { pcm, rate };
      }
      off += 8 + size + (size % 2);
    }
    throw new Error('WAV without data chunk');
  }
  const m = /rate=(\d+)/.exec(mime ?? '');
  const rate = m ? Number(m[1]) : SAMPLE_RATE;
  if (/l16/i.test(mime ?? '')) {
    const out = Buffer.from(buf);
    out.swap16();
    return { pcm: out, rate };
  }
  return { pcm: buf, rate };
}

function downmix(stereo: Buffer): Buffer {
  const out = Buffer.alloc(stereo.length / 2);
  for (let i = 0, o = 0; i + 3 < stereo.length; i += 4, o += 2) out.writeInt16LE((stereo.readInt16LE(i) + stereo.readInt16LE(i + 2)) >> 1, o);
  return out;
}

/** Join chunk audio in order with silence between, as one PCM stream. */
export function stitchPcm(parts: Buffer[], rate = SAMPLE_RATE, gap = GAP_SECONDS): Buffer {
  const silence = Buffer.alloc(Math.round(rate * gap) * 2);
  const out: Buffer[] = [];
  parts.forEach((p, i) => {
    if (i) out.push(silence);
    out.push(p.length % 2 ? p.subarray(0, p.length - 1) : p);
  });
  return Buffer.concat(out);
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.slice(-500)}`))));
  });
}

/** Save one chunk's audio compactly (Opus, transparent for speech) until its chapter is complete. */
export async function writePart(pcm: Buffer, rate: number, file: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tts-'));
  try {
    const raw = join(dir, 'in.pcm');
    writeFileSync(raw, pcm);
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', raw, '-c:a', 'libopus', '-b:a', '48k', '-f', 'ogg', file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function probeSeconds(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.on('error', reject);
    p.on('close', () => resolve(Number(out.trim()) || 0));
  });
}

/**
 * Stitch a chapter's parts in order with GAP_SECONDS of silence between them,
 * normalise to -16 LUFS and encode mono MP3. Returns the MP3 bytes and its length.
 */
export async function stitchParts(parts: string[], kbps = 64): Promise<{ mp3: Buffer; seconds: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'tts-'));
  try {
    const silence = join(dir, 'gap.ogg');
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=mono`, '-t', String(GAP_SECONDS), '-c:a', 'libopus', '-b:a', '48k', '-f', 'ogg', silence]);
    const list = join(dir, 'list.txt');
    const quote = (f: string) => `file '${f.replace(/'/g, "'\\''")}'`;
    writeFileSync(list, parts.flatMap((f, i) => (i ? [quote(silence), quote(f)] : [quote(f)])).join('\n') + '\n');
    const out = join(dir, 'out.mp3');
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', list,
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
      '-ar', '24000', '-ac', '1', '-codec:a', 'libmp3lame', '-b:a', `${kbps}k`,
      out,
    ]);
    return { mp3: readFileSync(out), seconds: await probeSeconds(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
