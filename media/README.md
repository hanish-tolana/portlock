# Explainer video

`explainer.html` is the scene for the 37-second explainer. It is drawn with the app's own styles
(`../app/glass.css` and `../app/styles.css`), so the video looks like the app. The device names, times and log entries
on screen are examples; nothing is recorded from a real computer. Captions only, no sound.

`render.mjs` opens the scene in headless Microsoft Edge (or Chrome), draws it frame by frame and encodes it with ffmpeg.

## Render it again

You need Node.js 18 or newer, Microsoft Edge or Google Chrome, and `ffmpeg` and `ffprobe` on your PATH.

```sh
npm i --no-save playwright-core
node media/render.mjs media/explainer.html \
  --out site/media/explainer.mp4 \
  --poster 8.6 --poster-out site/media/explainer-poster.jpg \
  --gif docs/preview.gif --gif-from 5.6 --gif-to 12.2 \
  --query owner=<your-github-username>
```

Run it from the repository root. `--query owner=...` puts your GitHub username into the web address on the end card.
To use Chrome instead of Edge, change `channel: 'msedge'` to `channel: 'chrome'` in `render.mjs`.

To check single frames before a full render:

```sh
node media/render.mjs media/explainer.html --stills 1.2,8.5,15,22.5,27.5,32.6,36 --dir stills --query owner=<your-github-username>
```

The liquid-glass refraction uses an SVG filter on `backdrop-filter`, which only Chromium-based browsers draw.
