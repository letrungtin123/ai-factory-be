import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { env } from '../config/env.js';
import { AppError, errorMessage } from '../shared/errors.js';

const execFileAsync = promisify(execFile);

const wavFromPcm = (pcm: Buffer, sampleRate = 24_000, channels = 1, bitsPerSample = 16): Buffer => {
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
};

export const normalizeSpeechAudio = (
  bytes: Buffer,
  mimeType: string,
): { bytes: Buffer; extension: string } => {
  if (mimeType.toLowerCase().includes('l16') || mimeType.toLowerCase().includes('pcm')) {
    const rateMatch = mimeType.match(/rate=(\d+)/i);
    return {
      bytes: wavFromPcm(bytes, rateMatch ? Number(rateMatch[1]) : 24_000),
      extension: 'wav',
    };
  }
  if (mimeType.includes('wav')) return { bytes, extension: 'wav' };
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return { bytes, extension: 'mp3' };
  if (mimeType.includes('ogg')) return { bytes, extension: 'ogg' };
  return { bytes, extension: 'audio' };
};

const probeDuration = async (path: string): Promise<number> => {
  const { stdout } = await execFileAsync(
    env.FFPROBE_PATH,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      path,
    ],
    { timeout: 30_000 },
  );
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new AppError(422, 'INVALID_MEDIA_DURATION', 'Could not determine media duration');
  }
  return duration;
};

export const finalizeTenSecondClip = async (input: {
  video: Buffer;
  audio: Buffer;
  audioMimeType: string;
}): Promise<{ bytes: Buffer; durationSeconds: number }> => {
  const root = resolve(env.TEMP_DIR || join(tmpdir(), 'ai-factory'));
  const workDir = join(root, randomUUID());
  await mkdir(workDir, { recursive: true });
  const normalizedAudio = normalizeSpeechAudio(input.audio, input.audioMimeType);
  const videoPath = join(workDir, 'input.mp4');
  const audioPath = join(workDir, `voiceover.${normalizedAudio.extension}`);
  const outputPath = join(workDir, 'final.mp4');
  try {
    await Promise.all([
      writeFile(videoPath, input.video, { flag: 'wx' }),
      writeFile(audioPath, normalizedAudio.bytes, { flag: 'wx' }),
    ]);
    const audioDuration = await probeDuration(audioPath);
    const speed =
      audioDuration > env.MEDIA_TARGET_DURATION_SECONDS
        ? Math.min(2, audioDuration / env.MEDIA_TARGET_DURATION_SECONDS)
        : 1;
    if (audioDuration / env.MEDIA_TARGET_DURATION_SECONDS > 2) {
      throw new AppError(
        422,
        'VOICEOVER_TOO_LONG',
        'Voiceover cannot fit into ten seconds without distortion',
      );
    }
    const videoFilter = [
      `fps=${env.MEDIA_VIDEO_FPS}`,
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      `tpad=stop_mode=clone:stop_duration=${env.MEDIA_TARGET_DURATION_SECONDS}`,
      `trim=duration=${env.MEDIA_TARGET_DURATION_SECONDS}`,
      'setpts=PTS-STARTPTS',
    ].join(',');
    const audioFilter = [
      `atempo=${speed.toFixed(5)}`,
      'apad',
      `atrim=duration=${env.MEDIA_TARGET_DURATION_SECONDS}`,
      `loudnorm=I=${env.MEDIA_AUDIO_LOUDNESS_LUFS}:TP=-1.5:LRA=11`,
    ].join(',');
    await execFileAsync(
      env.FFMPEG_PATH,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        videoPath,
        '-i',
        audioPath,
        '-filter_complex',
        `[0:v]${videoFilter}[v];[1:a]${audioFilter}[a]`,
        '-map',
        '[v]',
        '-map',
        '[a]',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-t',
        String(env.MEDIA_TARGET_DURATION_SECONDS),
        outputPath,
      ],
      { timeout: env.PROVIDER_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    const durationSeconds = await probeDuration(outputPath);
    if (Math.abs(durationSeconds - env.MEDIA_TARGET_DURATION_SECONDS) > 0.05) {
      throw new AppError(422, 'FINAL_DURATION_INVALID', 'Final clip duration is outside tolerance');
    }
    return { bytes: await readFile(outputPath), durationSeconds };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'MEDIA_PROCESSING_FAILED', errorMessage(error));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};

export const checkMediaTools = async (): Promise<void> => {
  try {
    await Promise.all([
      execFileAsync(env.FFMPEG_PATH, ['-version'], { timeout: 10_000 }),
      execFileAsync(env.FFPROBE_PATH, ['-version'], { timeout: 10_000 }),
    ]);
  } catch {
    throw new AppError(
      503,
      'MEDIA_TOOLS_UNAVAILABLE',
      'FFmpeg and FFprobe are required by the worker',
    );
  }
};
