// RFC 5545 标准 .ics 日历文件生成与导出模块

import { WEEK_DAYS } from './config.js';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function escapeIcsText(str = '') {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function formatLocalDateTime(isoDate, minutesFromMidnight) {
  const [y, m, d] = isoDate.split('-');
  const hh = Math.floor(minutesFromMidnight / 60);
  const mm = minutesFromMidnight % 60;
  return `${y}${m}${d}T${pad2(hh)}${pad2(mm)}00`;
}

function formatUtcStamp(date = new Date()) {
  return (
    date.getUTCFullYear() +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    'T' +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z'
  );
}

export function generateIcsContent(events, calendarName = '澄时智能日程') {
  const dtstamp = formatUtcStamp(new Date());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ChengShi//Smart Schedule Assistant//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    'X-WR-TIMEZONE:Asia/Shanghai',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Shanghai',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'TZNAME:CST',
    'DTSTART:19700101T000000',
    'END:STANDARD',
    'END:VTIMEZONE'
  ];

  const sorted = [...events].sort((a, b) => (a.dayIndex - b.dayIndex) || (a.startMin - b.startMin));

  for (const ev of sorted) {
    const dayObj = WEEK_DAYS[ev.dayIndex] || WEEK_DAYS[0];
    const uid = `${ev.id || 'evt'}-${dayObj.isoDate}@chengshi.agent`;
    const dtStart = formatLocalDateTime(dayObj.isoDate, ev.startMin);
    const dtEnd = formatLocalDateTime(dayObj.isoDate, ev.endMin);
    const descParts = [
      ev.fixed ? '来源：已有固定日程' : '来源：澄时确认写入日程',
      ev.txnId ? `确认编号：${ev.txnId}` : null,
      ev.isDeepWork ? '属性：上午专注保护时段' : null,
      ev.ruleNote ? `排期说明：${ev.ruleNote}` : null
    ].filter(Boolean);

    const alarmTrigger = ev.locationType === 'intercity' ? '-PT120M' : '-PT30M';
    const alarmDesc = ev.locationType === 'intercity'
      ? `跨城出行缓冲提醒：${ev.title}`
      : `澄时日程提前提醒：${ev.title}`;

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART;TZID=Asia/Shanghai:${dtStart}`);
    lines.push(`DTEND;TZID=Asia/Shanghai:${dtEnd}`);
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.location) {
      lines.push(`LOCATION:${escapeIcsText(ev.location)}`);
    }
    lines.push(`DESCRIPTION:${escapeIcsText(descParts.join(' | '))}`);
    lines.push('STATUS:CONFIRMED');
    lines.push('BEGIN:VALARM');
    lines.push('ACTION:DISPLAY');
    lines.push(`DESCRIPTION:${escapeIcsText(alarmDesc)}`);
    lines.push(`TRIGGER:${alarmTrigger}`);
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

export function triggerIcsDownload(events, filename = 'chengshi-schedule.ics') {
  const icsText = generateIcsContent(events);
  const blob = new Blob([icsText], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { filename, byteSize: blob.size, eventCount: events.length, content: icsText };
}
