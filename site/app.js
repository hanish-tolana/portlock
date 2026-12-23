// Drawgate website: glass effects and the "download for your system" button.
import { initFx } from './fx.js';
import { initSuite } from './suite.js';

document.documentElement.classList.remove('no-js');
initFx({ aurora: true });

const mac = /Mac|iPhone|iPad/.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
if (mac) {
  const a = document.getElementById('dl-main');
  a.href = a.href.replace('Drawgate-Windows-Setup.exe', 'Drawgate-Mac.dmg');
  document.getElementById('dl-main-label').textContent = 'Download for Mac';
}

const jump = (id) => () => (location.hash = id);
initSuite({
  id: 'drawgate',
  offlineNote: false,
  commands: [
    { label: 'Download for Windows', hint: 'Windows 10 and 11', words: 'install exe setup', run: () => location.assign('https://github.com/hanish-tolana/usb-port-blocker/releases/latest/download/Drawgate-Windows-Setup.exe') },
    { label: 'Download for Mac', hint: 'macOS 12 or newer', words: 'install dmg', run: () => location.assign('https://github.com/hanish-tolana/usb-port-blocker/releases/latest/download/Drawgate-Mac.dmg') },
    { label: 'How it works', words: 'help', run: jump('how') },
    { label: 'What it locks', hint: 'USB, Wi-Fi, Bluetooth, AirDrop', words: 'features', run: jump('features') },
    { label: 'Guides', hint: 'Block USB drives on Windows or Mac', run: jump('guides') },
    { label: 'Questions and honest limits', words: 'faq', run: jump('faq') },
  ],
});
