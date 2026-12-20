// Lock schedule: inside the chosen hours the channels follow their own settings;
// outside them everything is locked.
'use strict';

const DEFAULT = { enabled: false, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

function parseTime(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function normalize(input) {
  const s = { ...DEFAULT, ...(input || {}) };
  const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort() : DEFAULT.days;
  return {
    enabled: Boolean(s.enabled),
    days,
    start: parseTime(s.start) === null ? DEFAULT.start : s.start,
    end: parseTime(s.end) === null ? DEFAULT.end : s.end,
  };
}

// True when `date` falls inside the open hours. An end before the start
// (22:00 to 06:00) means the window crosses midnight.
function isOpen(schedule, date = new Date()) {
  const s = normalize(schedule);
  if (!s.enabled) return true;
  const start = parseTime(s.start);
  const end = parseTime(s.end);
  const now = date.getHours() * 60 + date.getMinutes();
  const day = date.getDay();
  if (start === end) return false; // a zero-length window is never open
  if (start < end) return s.days.includes(day) && now >= start && now < end;
  // overnight: the part before midnight belongs to today, the part after to yesterday's day
  if (now >= start) return s.days.includes(day);
  const yesterday = (day + 6) % 7;
  return now < end && s.days.includes(yesterday);
}

module.exports = { DEFAULT, normalize, isOpen, parseTime };
