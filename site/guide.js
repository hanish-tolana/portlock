// The how-to pages: the shared look and the quick-actions menu.
import { initFx } from './fx.js';
import { initSuite } from './suite.js';

initFx({ aurora: false });
initSuite({ id: 'drawgate', commands: [{ label: 'Open Drawgate', hint: "USB Port Blocker & Data Leak Prevention", run: () => location.assign('../') }] });
