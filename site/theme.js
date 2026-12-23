// Light, dark or automatic. Loaded in <head> right after the style sheets, before the first paint, so
// the page never flashes in the wrong colours. The styles are written for the system setting; a manual
// choice switches those same rules on or off, so there is no second set of colours to keep in step.
(() => {
  const KEY = 'theme';
  const root = document.documentElement;
  const LIGHT = /\(\s*prefers-color-scheme:\s*light\s*\)/g;
  const DARK = /\(\s*prefers-color-scheme:\s*dark\s*\)/g;
  const YES = '(min-width: 0px)';
  const NO = '(max-width: 0px)';
  const original = new Map();

  function* mediaRules(rules) {
    for (const rule of rules) {
      if (rule.media && rule.cssRules) yield rule;
      if (rule.cssRules) yield* mediaRules(rule.cssRules);
    }
  }

  function apply(choice) {
    const forced = choice === 'light' || choice === 'dark';
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of mediaRules(rules)) {
        const text = original.get(rule) ?? rule.media.mediaText;
        if (!text.includes('prefers-color-scheme')) continue;
        original.set(rule, text);
        const next = forced
          ? text.replace(LIGHT, choice === 'light' ? YES : NO).replace(DARK, choice === 'dark' ? YES : NO)
          : text;
        if (rule.media.mediaText !== next) rule.media.mediaText = next;
      }
    }
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      const text = original.get(meta) ?? meta.media;
      if (!text) continue;
      original.set(meta, text);
      meta.media = forced ? (text.includes(choice) ? 'all' : 'not all') : text;
    }
    root.style.colorScheme = forced ? choice : '';
    root.dataset.theme = forced ? choice : 'auto';
  }

  let choice = 'auto';
  try {
    choice = localStorage.getItem(KEY) || 'auto';
  } catch {
    /* storage is blocked: stay automatic */
  }
  apply(choice);

  window.appTheme = {
    get: () => choice,
    set(next) {
      choice = next === 'light' || next === 'dark' ? next : 'auto';
      try {
        if (choice === 'auto') localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, choice);
      } catch {
        /* it still applies until the page is closed */
      }
      apply(choice);
    },
  };
  // Keep other open windows of the app in step.
  addEventListener('storage', (e) => {
    if (e.key !== KEY && e.key !== null) return;
    choice = e.key === null ? 'auto' : e.newValue || 'auto';
    apply(choice);
  });
})();
