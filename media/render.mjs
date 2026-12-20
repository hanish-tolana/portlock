#!/usr/bin/env node
// Renders an explainer scene page to video, frame by frame, with headless Microsoft Edge (Playwright) and ffmpeg.
//
// The scene page must define, before load ends:
//   window.SCENE = { width: 1920, height: 1080, duration: 34, fps: 30 }
//   window.render = (t) => { ...set every element for time t (seconds)... }
// CSS animations are allowed: the renderer pauses them and seeks them to t on every frame.
// CSS transitions are switched off, so the same t always gives the same frame.
//
// usage:
//   node render.mjs scene.html --out video.mp4                 full render (H.264 + silent AAC, faststart)
//   node render.mjs scene.html --stills 0,4.2,12 --dir shots   only stills (PNG) for review
//   node render.mjs scene.html --out video.mp4 --query owner=octocat   pass values to the scene (location.search)
//   node render.mjs scene.html --out video.mp4 --poster 12 --poster-out poster.jpg --gif preview.gif --gif-from 2 --gif-to 9
import { chromium } from 'playwright-core';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const scene = args.find((a) => !a.startsWith('--') && !isFlagValue(a));
function isFlagValue(a) {
  const i = args.indexOf(a);
  return i > 0 && args[i - 1].startsWith('--');
}
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
if (!scene) {
  console.error('usage: node render.mjs <scene.html> --out <video.mp4> [--stills 0,3,9 --dir <folder>] [--poster <t> --poster-out <file.jpg>] [--gif <file.gif> --gif-from <t> --gif-to <t>]');
  process.exit(2);
}

const out = opt('out');
const stills = opt('stills');
const dir = opt('dir', 'stills');
const posterT = opt('poster');
const posterOut = opt('poster-out');
const gifOut = opt('gif');
const crf = opt('crf', '20');
const query = opt('query', ''); // e.g. --query owner=octocat  (read by the scene via location.search)

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--force-color-profile=srgb', '--hide-scrollbars', '--disable-lcd-text'],
});
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: 'dark', reducedMotion: 'no-preference' });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));
  page.on('requestfailed', (r) => errors.push(`failed to load: ${r.url()}`));

  await page.goto(pathToFileURL(resolve(scene)).href + (query ? `?${query}` : ''), { waitUntil: 'load' });
  await page.waitForFunction(() => window.SCENE && typeof window.render === 'function', null, { timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  const S = await page.evaluate(() => window.SCENE);
  const fps = Number(opt('fps', S.fps || 30));
  await page.setViewportSize({ width: S.width, height: S.height });
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;caret-color:transparent!important}' });
  failOnErrors();

  const renderAt = async (t) => {
    await page.evaluate(async (time) => {
      window.render(time);
      for (const a of document.getAnimations()) {
        a.pause();
        a.currentTime = time * 1000;
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, t);
  };

  if (stills) {
    mkdirSync(dir, { recursive: true });
    for (const s of stills.split(',').map(Number)) {
      await renderAt(s);
      const file = join(dir, `still-${String(s).replace('.', '_')}s.png`);
      await page.screenshot({ path: file });
      console.log('still', file);
    }
    failOnErrors();
  }

  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    const total = Math.round(S.duration * fps);
    const ff = spawn(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-',
        '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-map', '0:v', '-map', '1:a', '-shortest',
        '-c:v', 'libx264', '-preset', 'slow', '-crf', crf, '-pix_fmt', 'yuv420p', '-r', String(fps),
        '-c:a', 'aac', '-b:a', '48k', '-ar', '48000',
        '-movflags', '+faststart',
        out,
      ],
      { stdio: ['pipe', 'inherit', 'inherit'] },
    );
    const done = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}`)))));
    const started = Date.now();
    for (let f = 0; f < total; f++) {
      await renderAt(f / fps);
      const jpg = await page.screenshot({ type: 'jpeg', quality: 95 });
      if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once('drain', r));
      if (f % fps === 0) process.stdout.write(`\rframe ${f}/${total}  ${((Date.now() - started) / 1000).toFixed(0)}s`);
      if (errors.length) break;
    }
    ff.stdin.end();
    await done;
    process.stdout.write('\n');
    failOnErrors();
    console.log(`video ${out} (${(statSync(out).size / 1e6).toFixed(2)} MB)`);
  }

  if (posterT !== undefined && posterOut) {
    await renderAt(Number(posterT));
    await page.screenshot({ path: posterOut, type: 'jpeg', quality: 88 });
    console.log('poster', posterOut);
  }
} finally {
  await browser.close();
}

if (gifOut && out) {
  const from = Number(opt('gif-from', '0'));
  const to = Number(opt('gif-to', String(from + 6)));
  const width = opt('gif-width', '720');
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-ss', String(from), '-t', String(to - from), '-i', out,
    '-vf', `fps=15,scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
    '-loop', '0', gifOut,
  ]);
  console.log(`gif ${gifOut} (${(statSync(gifOut).size / 1e6).toFixed(2)} MB)`);
}

if (out) {
  // Checks: format, black frames, long frozen stretches.
  const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,r_frame_rate:format=duration', '-of', 'json', out], { encoding: 'utf8' });
  const info = JSON.parse(probe);
  console.log('probe', JSON.stringify(info));
  const report = spawnSyncText('ffmpeg', ['-i', out, '-vf', 'blackdetect=d=0.3:pix_th=0.03,freezedetect=n=-60dB:d=2.5', '-an', '-f', 'null', '-']);
  const black = report.match(/black_start:[\d.]+ black_end:[\d.]+/g) || [];
  const frozen = report.match(/freeze_start: [\d.]+|freeze_duration: [\d.]+/g) || [];
  console.log(black.length ? `WARNING black frames: ${black.join(', ')}` : 'no black frames');
  console.log(frozen.length ? `note: still stretches (>=2.5s): ${frozen.join(' ')}` : 'no frozen stretches');
}

function spawnSyncText(cmd, a) {
  const r = spawnSync(cmd, a, { encoding: 'utf8' });
  return `${r.stdout || ''}${r.stderr || ''}`;
}

function failOnErrors() {
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
    throw new Error('scene has errors; stopping');
  }
}
