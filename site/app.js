// Portlock website: glass effects and the "download for your system" button.
import { initFx } from './fx.js';

document.documentElement.classList.remove('no-js');
initFx({ aurora: true });

const mac = /Mac|iPhone|iPad/.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
if (mac) {
  const a = document.getElementById('dl-main');
  a.href = a.href.replace('Portlock-Windows-Setup.exe', 'Portlock-Mac.dmg');
  document.getElementById('dl-main-label').textContent = 'Download for Mac';
}
