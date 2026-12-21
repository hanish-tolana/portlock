// Lock schedule: inside the chosen hours the channels follow their own settings;
// outside them everything is locked.
//
// The hours are read in the time zone that was in effect when the schedule was saved. On Windows
// any user may change the computer's time zone without administrator rights; a schedule that
// followed it could be shifted into its open hours that way.
'use strict';

function systemZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function validZone(zone) {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Day of the week and minutes since midnight of `date` in a time zone.
function clockIn(zone, date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { day: WEEKDAYS[get('weekday')], minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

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
    zone: validZone(s.zone) ? s.zone : systemZone(),
  };
}

// True when `date` falls inside the open hours. An end before the start
// (22:00 to 06:00) means the window crosses midnight.
function isOpen(schedule, date = new Date()) {
  const s = normalize(schedule);
  if (!s.enabled) return true;
  const start = parseTime(s.start);
  const end = parseTime(s.end);
  const { day, minutes: now } = clockIn(s.zone, date);
  if (start === end) return false; // a zero-length window is never open
  if (start < end) return s.days.includes(day) && now >= start && now < end;
  // overnight: the part before midnight belongs to today, the part after to yesterday's day
  if (now >= start) return s.days.includes(day);
  const yesterday = (day + 6) % 7;
  return now < end && s.days.includes(yesterday);
}

module.exports = { DEFAULT, normalize, isOpen, parseTime, systemZone, validZone, clockIn };
