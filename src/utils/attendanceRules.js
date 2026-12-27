import Timetable from '../models/Timetable.js';

export const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const LEGACY_TERMS = ['semester1', 'semester2', 'annual'];

/** Today's date (YYYY-MM-DD) where the school is, not where the server runs. */
export const schoolToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: process.env.SCHOOL_TIMEZONE || 'Asia/Karachi' }).format(new Date());

/** Strict YYYY-MM-DD -> UTC midnight. "2026-02-30" is rejected, not rolled over. */
export const parseDay = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value) ? d : null;
};

export const isFutureDay = (day) => day.toISOString().slice(0, 10) > schoolToday();

/** Teachers may only record timetabled lectures unless the school opts in to manual sessions. */
export const teacherManualAllowed = () => process.env.ATTENDANCE_TEACHER_MANUAL === 'true';

/** "2026", "2026-27" and "2026-2027" all mean the academic year starting in 2026. */
export const yearStart = (value) => /\d{4}/.exec(String(value || ''))?.[0] || '';

/** Records of one academic year, including older records that stored it in `semester`. */
export const yearFilter = (academicYear, currentClassId) => {
  const start = yearStart(academicYear);
  if (!start) return {};
  const rx = new RegExp(`^\\s*${start}`);
  const blank = { $in: ['', null] };
  return {
    $or: [
      { academicYear: rx },
      { academicYear: blank, semester: rx },
      ...(currentClassId ? [{ academicYear: blank, semester: { $in: LEGACY_TERMS }, class: currentClassId }] : []),
    ],
  };
};

export const recordYear = (r) => (yearStart(r.academicYear) ? r.academicYear : yearStart(r.semester) ? r.semester : '');

/** Timetabled lectures of a class + subject on the weekday of `day` (optionally one teacher's). */
export const timetableLectures = async ({ classId, subjectId, day, teacherId, academicYear }) => {
  const all = await Timetable.find({ class: classId, day: DAYS[day.getUTCDay()], isActive: true })
    .select('periods academicYear')
    .lean();
  const sameYear = all.filter((t) => yearStart(t.academicYear) === yearStart(academicYear));
  const byNumber = new Map();
  (sameYear.length ? sameYear : all).forEach((t) =>
    (t.periods || []).forEach((p) => {
      if (subjectId && String(p.subject) !== String(subjectId)) return;
      if (teacherId && String(p.teacher) !== String(teacherId)) return;
      byNumber.set(p.periodNumber, {
        number: p.periodNumber,
        startTime: p.startTime,
        endTime: p.endTime,
        room: p.room || '',
      });
    })
  );
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
};
