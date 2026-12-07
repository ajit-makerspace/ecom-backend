import { spawn } from 'child_process';
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

export const createHlsStream = async ({
  inputBuffer,
  inputExtension,
  filenamePrefix,
  ffmpegPath = FFMPEG,
}) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(filenamePrefix) || !/^\.[a-z0-9]+$/i.test(inputExtension)) {
    throw new Error('Invalid HLS input filename.');
  }

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ecom-video-'));
  const inputPath = path.join(tempDir, `input${inputExtension}`);
  const playlistPath = path.join(tempDir, `${filenamePrefix}.m3u8`);
  const segmentPattern = path.join(tempDir, `${filenamePrefix}-segment%03d.ts`);

  try {
    await fs.promises.writeFile(inputPath, inputBuffer);

    await new Promise((resolve, reject) => {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', inputPath,
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-vf', "scale='min(1280,iw)':-2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
        '-force_key_frames', 'expr:gte(t,n_forced*4)',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k',
        '-f', 'hls',
        '-hls_time', '4',
        '-hls_playlist_type', 'vod',
        '-hls_flags', 'independent_segments',
        '-hls_segment_filename', segmentPattern,
        playlistPath,
      ];

      const ff = spawn(ffmpegPath, args);
      let stderr = '';
      ff.stderr.on('data', (data) => {
        stderr = `${stderr}${data}`.slice(-8192);
      });
      ff.on('error', reject);
      ff.on('close', (code) => {
        if (code === 0) return resolve();
        reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`));
      });
    });

    const outputNames = (await fs.promises.readdir(tempDir))
      .filter((name) => name.startsWith(`${filenamePrefix}-segment`) && name.endsWith('.ts'))
      .sort();
    if (outputNames.length === 0) {
      throw new Error('ffmpeg completed without generating HLS segments.');
    }

    const [playlistBuffer, segments] = await Promise.all([
      fs.promises.readFile(playlistPath),
      Promise.all(
        outputNames.map(async (filename) => ({
          filename,
          buffer: await fs.promises.readFile(path.join(tempDir, filename)),
        }))
      ),
    ]);

    return { playlistBuffer, segments };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
};

export const optimizeMp4 = (inputPath) =>
  new Promise((resolve, reject) => {
    const tmpPath = `${inputPath}.opt.mp4`;

    const args = [
      '-y', '-i', inputPath,
      '-vf', "scale='min(1920,iw)':-2",
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '27',
      '-profile:v', 'main', '-pix_fmt', 'yuv420p',
      '-an', '-movflags', '+faststart',
      '-f', 'mp4',
      tmpPath,
    ];

    const ff = spawn(FFMPEG, args);
    let stderr = '';
    ff.stderr.on('data', (d) => (stderr += d));
    ff.on('error', (err) => {
      fs.rmSync(tmpPath, { force: true });
      reject(err);
    });
    ff.on('close', (code) => {
      if (code !== 0) {
        fs.rmSync(tmpPath, { force: true });
        return reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`));
      }
      fs.renameSync(tmpPath, inputPath); // replace original, same filename
      resolve(inputPath);
    });
  });