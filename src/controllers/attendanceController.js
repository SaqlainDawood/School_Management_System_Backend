// controllers/attendanceController.js
import mongoose from 'mongoose';
import Attendance from '../models/Attendance.js';
import Student from '../models/Student.js';
import Class from '../models/Class.js';
import Teacher from '../models/Teacher.js';
import Timetable from '../models/Timetable.js';
import Parent from '../models/Parent.js';
import User from '../models/User.js';
import {
  parseDay,
  isFutureDay,
  schoolToday,
  teacherManualAllowed,
  yearStart,
  yearFilter,
  recordYear,
  timetableLectures,
} from '../utils/attendanceRules.js';

// ============================================
// CONSTANTS & HELPERS
// ============================================
// "Not Marked" is intentionally NOT a stored status. A missing record means
// attendance has not been taken; it is never counted as absent.
export const ATTENDANCE_STATUSES = ['present', 'absent', 'late', 'excused', 'holiday'];
const SEMESTER_KEYS = ['semester1', 'semester2', 'annual'];
const SEMESTER_LABELS = { semester1: 'Semester 1', semester2: 'Semester 2', annual: 'Annual' };
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const MAX_SESSION_RECORDS = 500;

export const PERCENTAGE_FORMULA =
  'percentage = (present + late) / (present + late + absent) x 100. ' +
  'Excused sessions are excused: they are listed but neither help nor hurt the percentage. ' +
  'Holidays are not lectures. Sessions where attendance was not marked are never counted as absent.';

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const isId = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const idOf = (v) => (v ? String(v._id || v) : '');
const fail = (res, status, message, extra = {}) =>
  res.status(status).json({ success: false, message, ...extra });
const serverError = (res, label, error) => {
  console.error(`${label}:`, error.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

/** Day-only dates are stored at UTC midnight so "2026-12-13" is the same day everywhere. */
export const toDay = (value) => {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const d = new Date(`${value}T00:00:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** A record's term. Legacy records stored the academic year in `semester`. */
const termOfRecord = (r) =>
  SEMESTER_KEYS.includes(r.semester)
    ? { academicYear: r.academicYear || '', semester: r.semester }
    : { academicYear: r.academicYear || r.semester || '', semester: 'annual' };

const termLabel = ({ academicYear, semester }) =>
  [academicYear, SEMESTER_LABELS[semester] || semester].filter(Boolean).join(' - ');

const termKey = (t) => `${t.academicYear}|${t.semester}`;

export const termFilter = (academicYear, semester) => {
  const ors = [];
  if (semester && SEMESTER_KEYS.includes(semester)) {
    ors.push({ semester, ...(academicYear ? { academicYear } : {}) });
    if (semester === 'annual' && academicYear) ors.push({ semester: academicYear });
  } else if (semester) {
    ors.push({ semester });
  } else if (academicYear) {
    ors.push({ academicYear }, { semester: academicYear });
  }
  if (ors.length === 0) return {};
  return ors.length === 1 ? ors[0] : { $or: ors };
};

/** Statistics for a list of attendance records. */
export const computeStats = (records) => {
  const c = { present: 0, absent: 0, late: 0, excused: 0, holiday: 0 };
  records.forEach((r) => {
    if (c[r.status] !== undefined) c[r.status] += 1;
  });
  const lectures = c.present + c.absent + c.late + c.excused;
  const denominator = c.present + c.late + c.absent;
  const percentage = denominator > 0 ? Math.round(((c.present + c.late) / denominator) * 100) : null;
  return { lectures, ...c, percentage };
};

const levelOf = (pct) => (pct === null ? 'none' : pct >= 85 ? 'high' : pct >= 75 ? 'medium' : 'low');

const getTeacher = (req) => Teacher.findOne({ user: req.user.id }).select('_id classes subjects');

const isAdmin = (req) => ['admin', 'superadmin'].includes(req.user.role);
const ACTIVE_CLASS = { status: { $nin: ['archived', 'inactive'] }, isActive: { $ne: false } };

/**
 * Can this user record attendance for class + subject? Returns { ok, teacher }.
 * Class.subjects[].teacher is the only source of truth: the older flat lists on
 * Teacher would combine any of their classes with any of their subjects.
 */
const canManageSubject = async (req, classId, subjectId) => {
  if (isAdmin(req)) return { ok: true, teacher: null };
  if (req.user.role !== 'teacher') return { ok: false, teacher: null };
  const teacher = await getTeacher(req);
  if (!teacher) return { ok: false, teacher: null };
  const assigned = await Class.exists({
    _id: classId,
    subjects: { $elemMatch: { subject: subjectId, teacher: teacher._id } },
  });
  return { ok: Boolean(assigned), teacher };
};

/**
 * What a teacher may read: everything in a class they are class teacher of,
 * otherwise only the class + subject pairs they teach.
 */
const teacherScope = async (teacher) => {
  const classes = await Class.find({
    $or: [{ classTeacher: teacher._id }, { 'subjects.teacher': teacher._id }],
  })
    .select('_id classTeacher subjects')
    .lean();
  const clauses = [];
  classes.forEach((c) => {
    if (idOf(c.classTeacher) === String(teacher._id)) clauses.push({ class: c._id });
    else {
      (c.subjects || [])
        .filter((e) => idOf(e.teacher) === String(teacher._id))
        .forEach((e) => clauses.push({ class: c._id, subject: e.subject }));
    }
  });
  return { classIds: classes.map((c) => String(c._id)), clauses };
};

/**
 * Who may read attendance of `studentId`?
 *  - student: only themselves
 *  - parent: only linked children
 *  - teacher: students of classes they teach (restricted to their subjects)
 *  - admin / superadmin / coordinator: everyone
 */
const resolveStudentAccess = async (req, requestedStudentId) => {
  const role = req.user.role;
  let studentId = requestedStudentId;

  if (role === 'student') {
    studentId = idOf(req.user.studentObjectId);
    if (!studentId) return { error: { status: 404, message: 'Student profile not found' } };
    if (requestedStudentId && requestedStudentId !== studentId) {
      return { error: { status: 403, message: 'You can only view your own attendance' } };
    }
  }
  if (!studentId || !isId(studentId)) {
    return { error: { status: 400, message: 'A valid student is required' } };
  }

  const student = await Student.findById(studentId).populate('user', 'name').lean();
  if (!student) return { error: { status: 404, message: 'Student not found' } };

  let allowedSubjects = null;
  if (role === 'parent') {
    const link = await Parent.exists({ user: req.user.id, children: student._id });
    if (!link) return { error: { status: 403, message: "You are not authorized to view this student's attendance" } };
  } else if (role === 'teacher') {
    const teacher = await getTeacher(req);
    if (!teacher) return { error: { status: 403, message: 'Teacher profile not found' } };
    const cls = await Class.findById(student.class).select('subjects classTeacher').lean();
    const mine = (cls?.subjects || []).filter((e) => idOf(e.teacher) === String(teacher._id)).map((e) => idOf(e.subject));
    const isClassTeacher = idOf(cls?.classTeacher) === String(teacher._id);
    if (mine.length === 0 && !isClassTeacher) {
      return { error: { status: 403, message: 'This student is not in one of your classes' } };
    }
    if (!isClassTeacher) allowedSubjects = mine;
  } else if (!['admin', 'superadmin', 'coordinator', 'student'].includes(role)) {
    return { error: { status: 403, message: 'Not authorized' } };
  }
  return { student, allowedSubjects };
};

const studentName = (s) => s?.user?.name || s?.name || 'Student';

// ============================================
// SEMESTERS
// GET /api/attendance/semesters?studentId=&classId=
// ============================================
export const getSemesters = async (req, res) => {
  try {
    const role = req.user.role;
    const match = {};
    const classScope = [];

    if (['student', 'parent'].includes(role) || req.query.studentId) {
      const access = await resolveStudentAccess(req, str(req.query.studentId));
      if (access.error) return fail(res, access.error.status, access.error.message);
      match.student = access.student._id;
      classScope.push(access.student.class);
    } else if (role === 'teacher') {
      const teacher = await getTeacher(req);
      if (!teacher) return fail(res, 403, 'Teacher profile not found');
      const { classIds: ids } = await teacherScope(teacher);
      match.class = { $in: ids.map((i) => new mongoose.Types.ObjectId(i)) };
      classScope.push(...ids);
    } else if (isId(str(req.query.classId))) {
      match.class = new mongoose.Types.ObjectId(req.query.classId);
      classScope.push(req.query.classId);
    }

    const terms = new Map();
    const add = (t) => {
      if (t.academicYear || t.semester) terms.set(termKey(t), { ...t, label: termLabel(t) });
    };

    const rows = await Attendance.aggregate([
      { $match: match },
      { $group: { _id: { semester: '$semester', academicYear: '$academicYear' } } },
    ]);
    rows.forEach((r) => add(termOfRecord(r._id)));

    const scopeIds = classScope.map((c) => new mongoose.Types.ObjectId(String(c)));
    const classes = scopeIds.length
      ? await Class.find({ _id: { $in: scopeIds } }).select('academicYear').lean()
      : await Class.find({ status: { $ne: 'archived' } }).select('academicYear').lean();
    const tts = await Timetable.aggregate([
      ...(scopeIds.length ? [{ $match: { class: { $in: scopeIds } } }] : []),
      { $group: { _id: { semester: '$semester', academicYear: '$academicYear' } } },
    ]);
    tts.forEach((r) => add({ academicYear: r._id.academicYear, semester: r._id.semester }));
    classes.forEach((c) => add({ academicYear: c.academicYear, semester: 'annual' }));

    const list = [...terms.values()].sort((a, b) =>
      (b.academicYear + b.semester).localeCompare(a.academicYear + a.semester)
    );
    res.status(200).json({ success: true, semesters: list });
  } catch (error) {
    serverError(res, 'Get semesters error', error);
  }
};

// ============================================
// SUBJECT-WISE SUMMARY
// GET /api/attendance/summary?studentId=&academicYear=
// (`semester` is still accepted for older screens.)
// ============================================
const termClause = (req, classId, classYear) => {
  const semester = str(req.query.semester);
  const academicYear = str(req.query.academicYear);
  if (semester) return termFilter(academicYear, semester);
  return yearFilter(academicYear || classYear, classId);
};

const loadStudentClass = (classId) =>
  classId
    ? Class.findById(classId)
        .select('name code academicYear subjects')
        .populate('subjects.subject', 'name code isActive')
        .populate({ path: 'subjects.teacher', select: 'teacherId', populate: { path: 'user', select: 'name' } })
        .lean()
    : null;

/** Years the user can pick: the current one plus any with saved records. */
const availableYears = (currentYear, records) => {
  const years = new Map();
  if (currentYear) years.set(yearStart(currentYear), currentYear);
  records.forEach((r) => {
    const label = recordYear(r);
    if (label && !years.has(yearStart(label))) years.set(yearStart(label), label);
  });
  return [...years.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([, label]) => label);
};

export const getSubjectSummary = async (req, res) => {
  try {
    const access = await resolveStudentAccess(req, str(req.query.studentId));
    if (access.error) return fail(res, access.error.status, access.error.message);
    const { student, allowedSubjects } = access;

    const cls = await loadStudentClass(student.class);
    const scope = allowedSubjects ? { subject: { $in: allowedSubjects } } : {};
    const [records, history] = await Promise.all([
      Attendance.find({ student: student._id, ...scope, ...termClause(req, student.class, cls?.academicYear) })
        .select('subject status')
        .populate('subject', 'name code')
        .lean(),
      Attendance.find({ student: student._id }).select('academicYear semester').lean(),
    ]);

    const bySubject = new Map();
    records.forEach((r) => {
      const key = idOf(r.subject) || 'none';
      if (!bySubject.has(key)) bySubject.set(key, []);
      bySubject.get(key).push(r);
    });

    const currentYear = cls?.academicYear || '';
    const requestedYear = str(req.query.academicYear) || currentYear;
    const isCurrentYear = yearStart(requestedYear) === yearStart(currentYear);

    const courses = [];
    const push = (subjectId, code, title, teacher, list) => {
      const stats = computeStats(list);
      courses.push({ subjectId, code, title, teacher, ...stats, level: levelOf(stats.percentage) });
    };
    (cls?.subjects || []).forEach((e) => {
      if (!e.subject) return;
      const sid = idOf(e.subject);
      if (allowedSubjects && !allowedSubjects.includes(sid)) return;
      const list = bySubject.get(sid) || [];
      // Inactive subjects, and current subjects in a past year, only appear if they have history
      if (list.length === 0 && (e.subject.isActive === false || !isCurrentYear)) return;
      push(sid, e.subject.code || '', e.subject.name, e.teacher?.user?.name || 'Not assigned', list);
      bySubject.delete(sid);
    });
    // Saved records for subjects that are no longer on the current class
    for (const [key, list] of bySubject.entries()) {
      const subject = list[0].subject;
      push(
        key === 'none' ? null : key,
        subject?.code || '-',
        key === 'none' ? 'General attendance (no subject recorded)' : subject?.name || 'Other subject',
        '-',
        list
      );
    }

    res.status(200).json({
      success: true,
      student: {
        _id: student._id,
        studentId: student.studentId,
        rollNumber: student.rollNumber || '',
        section: typeof student.section === 'string' ? student.section : '',
        name: studentName(student),
      },
      class: cls ? { _id: cls._id, name: cls.name, code: cls.code, academicYear: cls.academicYear } : null,
      academicYear: requestedYear,
      academicYears: availableYears(currentYear, history),
      overall: computeStats(records),
      courses,
      formula: PERCENTAGE_FORMULA,
    });
  } catch (error) {
    serverError(res, 'Get subject summary error', error);
  }
};

// ============================================
// SUBJECT DETAIL (summary + lecture history)
// GET /api/attendance/details?studentId=&subjectId=&academicYear=&status=&from=&to=&page=&limit=
// Without `page`, every record is returned (older screens rely on that).
// ============================================
const dateRange = (req) => {
  const from = str(req.query.from);
  const to = str(req.query.to);
  if ((from && !parseDay(from)) || (to && !parseDay(to))) return { error: 'Dates must be valid (YYYY-MM-DD)' };
  if (from && to && from > to) return { error: 'The start date is after the end date' };
  if (!from && !to) return { clause: {} };
  return { clause: { date: { ...(from ? { $gte: parseDay(from) } : {}), ...(to ? { $lte: parseDay(to) } : {}) } } };
};

export const getSubjectDetails = async (req, res) => {
  try {
    const access = await resolveStudentAccess(req, str(req.query.studentId));
    if (access.error) return fail(res, access.error.status, access.error.message);
    const { student, allowedSubjects } = access;

    const subjectId = str(req.query.subjectId);
    if (subjectId && subjectId !== 'none' && !isId(subjectId)) return fail(res, 400, 'Invalid subject');
    if (allowedSubjects && !allowedSubjects.includes(subjectId)) {
      return fail(res, 403, 'You can only view attendance for subjects you teach');
    }
    const status = str(req.query.status);
    if (status && !ATTENDANCE_STATUSES.includes(status)) return fail(res, 400, 'Invalid status filter');
    const range = dateRange(req);
    if (range.error) return fail(res, 400, range.error);

    const cls = await loadStudentClass(student.class);
    const filter = { student: student._id, ...termClause(req, student.class, cls?.academicYear), ...range.clause };
    if (subjectId === 'none') filter.subject = { $in: [null] };
    else if (subjectId) filter.subject = subjectId;
    const rowFilter = status ? { ...filter, status } : filter;

    const page = req.query.page ? Math.max(parseInt(req.query.page, 10) || 1, 1) : 0;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
    let query = Attendance.find(rowFilter)
      .populate('subject', 'name code')
      .populate('markedBy', 'name')
      .sort({ date: -1, 'period.number': 1 });
    if (page) query = query.skip((page - 1) * limit).limit(limit);

    const [records, totals, total] = await Promise.all([
      query.lean(),
      Attendance.find(filter).select('status').lean(),
      Attendance.countDocuments(rowFilter),
    ]);

    const entry = (cls?.subjects || []).find((e) => idOf(e.subject) === subjectId);
    const courseSubject = entry?.subject || records[0]?.subject;
    const offset = page ? (page - 1) * limit : 0;

    const rows = records.map((r, i) => {
      const d = new Date(r.date);
      return {
        srNo: offset + i + 1,
        _id: r._id,
        studentId: student.studentId,
        studentName: studentName(student),
        month: d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }),
        year: d.getUTCFullYear(),
        date: r.date,
        fromTime: r.period?.startTime || r.checkInTime || '',
        toTime: r.period?.endTime || r.checkOutTime || '',
        periodNumber: r.period?.number ?? null,
        subject: r.subject?.name || '',
        status: r.status,
        reason: r.reason || '',
        markedBy: r.markedBy?.name || '',
      };
    });

    res.status(200).json({
      success: true,
      student: { _id: student._id, studentId: student.studentId, name: studentName(student) },
      class: cls ? { name: cls.name, academicYear: str(req.query.academicYear) || cls.academicYear } : null,
      course: {
        subjectId: subjectId || null,
        code: courseSubject?.code || '',
        title: courseSubject?.name || '',
        teacher: entry?.teacher?.user?.name || '',
      },
      statistics: { ...computeStats(totals) },
      records: rows,
      pagination: { page: page || 1, limit: page ? limit : total, total, totalPages: page ? Math.max(Math.ceil(total / limit), 1) : 1 },
      formula: PERCENTAGE_FORMULA,
    });
  } catch (error) {
    serverError(res, 'Get subject details error', error);
  }
};

// ============================================
// CLASS + SUBJECT ASSIGNMENTS
// GET /api/attendance/my-sessions
// Teachers get their own pairs; admins get every active pair.
// ============================================
export const getMySessions = async (req, res) => {
  try {
    let teacher = null;
    if (req.user.role === 'teacher') {
      teacher = await getTeacher(req);
      if (!teacher) return fail(res, 404, 'Teacher profile not found. Please contact administrator.');
    }

    const classes = await Class.find({ ...ACTIVE_CLASS, ...(teacher ? { 'subjects.teacher': teacher._id } : {}) })
      .select('name code academicYear subjects')
      .populate('subjects.subject', 'name code isActive')
      .populate({ path: 'subjects.teacher', select: 'teacherId', populate: { path: 'user', select: 'name' } })
      .sort({ name: 1 })
      .lean();

    const assignments = [];
    classes.forEach((c) => {
      (c.subjects || [])
        .filter((e) => e.subject && e.subject.isActive !== false)
        .filter((e) => !teacher || idOf(e.teacher) === String(teacher._id))
        .forEach((e) =>
          assignments.push({
            classId: String(c._id),
            className: c.name,
            classCode: c.code,
            academicYear: c.academicYear,
            subjectId: idOf(e.subject),
            subjectName: e.subject.name,
            subjectCode: e.subject.code || '',
            teacherId: idOf(e.teacher),
            teacherName: e.teacher?.user?.name || '',
          })
        );
    });

    res.status(200).json({ success: true, assignments, today: schoolToday() });
  } catch (error) {
    serverError(res, 'Get my sessions error', error);
  }
};

// ============================================
// LECTURES AVAILABLE ON A DATE
// GET /api/attendance/lectures?classId=&subjectId=&date=
// ============================================
export const getLectures = async (req, res) => {
  try {
    const classId = str(req.query.classId);
    const subjectId = str(req.query.subjectId);
    if (!isId(classId) || !isId(subjectId)) return fail(res, 400, 'Class and subject are required');
    const day = parseDay(str(req.query.date));
    if (!day) return fail(res, 400, 'A valid date is required');
    if (isFutureDay(day)) return fail(res, 400, 'Attendance cannot be marked for a future date');

    const auth = await canManageSubject(req, classId, subjectId);
    if (!auth.ok && req.user.role !== 'coordinator') return fail(res, 403, 'You are not assigned to this class and subject');
    const cls = await Class.findById(classId).select('academicYear').lean();
    if (!cls) return fail(res, 404, 'Class not found');

    const [timetabled, saved] = await Promise.all([
      timetableLectures({ classId, subjectId, day, teacherId: auth.teacher?._id, academicYear: cls.academicYear }),
      Attendance.find({ class: classId, subject: subjectId, date: day }).select('period').lean(),
    ]);
    const manualAllowed = isAdmin(req) || (req.user.role === 'teacher' && teacherManualAllowed());

    const lectures = timetabled.map((l) => ({
      ...l,
      timetabled: true,
      recorded: saved.some((r) => r.period?.number === l.number),
    }));
    // Saved sessions stay reachable even if the timetable changed afterwards
    saved.forEach((r) => {
      const number = r.period?.number ?? null;
      if (!lectures.some((l) => l.number === number)) {
        lectures.push({ number, startTime: r.period?.startTime || '', endTime: r.period?.endTime || '', timetabled: false, recorded: true });
      }
    });

    res.status(200).json({ success: true, lectures, manualAllowed });
  } catch (error) {
    serverError(res, 'Get lectures error', error);
  }
};

// ============================================
// ROSTER (students + current status, null = Not Marked)
// GET /api/attendance/roster?classId=&subjectId=&date=&periodNumber=
// ============================================
export const getRoster = async (req, res) => {
  try {
    const classId = str(req.query.classId);
    const subjectId = str(req.query.subjectId);
    if (!isId(classId) || !isId(subjectId)) return fail(res, 400, 'Class and subject are required');

    const auth = await canManageSubject(req, classId, subjectId);
    if (!auth.ok && req.user.role !== 'coordinator') {
      return fail(res, 403, 'You are not assigned to this class and subject');
    }

    const day = parseDay(str(req.query.date) || schoolToday());
    if (!day) return fail(res, 400, 'A valid date is required');
    const periodNumber = req.query.periodNumber ? Number(req.query.periodNumber) : null;
    if (periodNumber !== null && !Number.isInteger(periodNumber)) return fail(res, 400, 'Invalid period number');

    const [cls, students, existing] = await Promise.all([
      Class.findById(classId).select('name code academicYear subjects').populate('subjects.subject', 'name code').lean(),
      Student.find({ class: classId, status: 'active' })
        .select('studentId rollNumber section user')
        .populate('user', 'name avatar')
        .sort({ rollNumber: 1 })
        .lean(),
      Attendance.find({ class: classId, subject: subjectId, date: day, 'period.number': periodNumber })
        .populate('markedBy', 'name')
        .populate('lastModifiedBy', 'name')
        .lean(),
    ]);
    if (!cls) return fail(res, 404, 'Class not found');
    if (!(cls.subjects || []).some((e) => idOf(e.subject) === subjectId)) {
      return fail(res, 400, 'This subject is not offered in the selected class');
    }

    const byStudent = new Map(existing.map((r) => [String(r.student), r]));
    const roster = students.map((s) => {
      const rec = byStudent.get(String(s._id));
      return {
        _id: s._id,
        studentId: s.studentId,
        rollNumber: s.rollNumber,
        section: s.section || '',
        name: s.user?.name || 'Student',
        avatar: s.user?.avatar || '',
        status: rec ? rec.status : null, // null === Not Marked
        recordId: rec?._id || null,
        reason: rec?.reason || '',
      };
    });

    const subj = (cls.subjects || []).find((e) => idOf(e.subject) === subjectId)?.subject;
    const last = [...existing].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))[0];
    res.status(200).json({
      success: true,
      class: { _id: cls._id, name: cls.name, code: cls.code, academicYear: cls.academicYear },
      subject: subj ? { _id: subj._id, name: subj.name, code: subj.code } : null,
      date: day,
      roster,
      saved: last ? { by: last.lastModifiedBy?.name || last.markedBy?.name || '', at: last.updatedAt } : null,
      counts: {
        total: roster.length,
        marked: roster.filter((r) => r.status).length,
        notMarked: roster.filter((r) => !r.status).length,
      },
    });
  } catch (error) {
    serverError(res, 'Get roster error', error);
  }
};

/** All or nothing where MongoDB supports transactions (replica set / Atlas). */
const writeAtomically = async (work) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => work(session));
  } catch (error) {
    const unsupported = error?.code === 20 || /Transaction numbers are only allowed/i.test(error?.message || '');
    if (!unsupported) throw error;
    await work(null);
  } finally {
    await session.endSession();
  }
};

// ============================================
// SAVE A WHOLE SESSION
// POST /api/attendance/session
// ============================================
export const markSession = async (req, res) => {
  try {
    const b = req.body || {};
    const classId = str(b.classId);
    const subjectId = str(b.subjectId);
    if (!isId(classId)) return fail(res, 400, 'Please select a class');
    if (!isId(subjectId)) return fail(res, 400, 'Please select a subject');

    const day = parseDay(str(b.date).slice(0, 10));
    if (!day) return fail(res, 400, 'A valid date is required');
    if (isFutureDay(day)) return fail(res, 400, 'Attendance cannot be marked for a future date');

    const auth = await canManageSubject(req, classId, subjectId);
    if (!auth.ok) return fail(res, 403, 'You are not authorized to mark attendance for this class and subject');

    const cls = await Class.findById(classId).select('name academicYear subjects status isActive').lean();
    if (!cls) return fail(res, 404, 'Class not found');
    if (!(cls.subjects || []).some((e) => idOf(e.subject) === subjectId)) {
      return fail(res, 400, 'This subject is not offered in the selected class');
    }
    if (b.academicYear && yearStart(b.academicYear) !== yearStart(cls.academicYear)) {
      return fail(res, 400, `Academic year mismatch: ${cls.name} belongs to ${cls.academicYear}`);
    }

    // ---- Lecture: times come from the timetable or the saved session, not the browser
    const given = b.period || {};
    const number = given.number ? Number(given.number) : undefined;
    if (number !== undefined && (!Number.isInteger(number) || number < 1 || number > 20)) {
      return fail(res, 400, 'Invalid period number');
    }
    const lectureQuery = { classId, subjectId, day, academicYear: cls.academicYear };
    const mine = await timetableLectures({ ...lectureQuery, teacherId: auth.teacher?._id });
    const slot = mine.find((l) => l.number === number);
    const sessionRecords = await Attendance.find({ class: classId, subject: subjectId, date: day, 'period.number': number ?? null })
      .select('period markedBy')
      .lean();
    const ownSaved =
      sessionRecords.length > 0 && (isAdmin(req) || sessionRecords.some((r) => idOf(r.markedBy) === String(req.user.id)));

    let period = {};
    if (slot) {
      period = { number: slot.number, startTime: slot.startTime, endTime: slot.endTime };
    } else if (ownSaved) {
      const p = sessionRecords[0].period;
      period = { number: p?.number, startTime: p?.startTime, endTime: p?.endTime };
    } else if (isAdmin(req) || teacherManualAllowed()) {
      for (const key of ['startTime', 'endTime']) {
        if (given[key] && !TIME_RE.test(given[key])) return fail(res, 400, 'Times must be in HH:MM format');
      }
      if (given.startTime && given.endTime && given.endTime <= given.startTime) {
        return fail(res, 400, 'The lecture must end after it starts');
      }
      if (!isAdmin(req) && number !== undefined) {
        const others = await timetableLectures({ classId, day, academicYear: cls.academicYear });
        if (others.some((l) => l.number === number)) return fail(res, 403, 'That period is timetabled for another lecture');
      }
      period = { number, startTime: given.startTime || undefined, endTime: given.endTime || undefined };
    } else {
      return mine.length
        ? fail(res, 400, 'Select one of your timetabled lectures')
        : fail(res, 403, 'You have no timetabled lecture for this class and subject on this date');
    }

    const records = Array.isArray(b.records) ? b.records : [];
    if (records.length === 0) return fail(res, 400, 'No attendance entries were provided');
    if (records.length > MAX_SESSION_RECORDS) return fail(res, 400, 'Too many entries in one request');

    const seen = new Set();
    for (const r of records) {
      if (!isId(str(r.studentId))) return fail(res, 400, 'Invalid student in attendance list');
      if (!ATTENDANCE_STATUSES.includes(r.status)) {
        return fail(res, 400, `Invalid status "${r.status}". Use present, absent, late, excused or holiday.`);
      }
      if (seen.has(r.studentId)) return fail(res, 400, 'A student appears more than once');
      seen.add(r.studentId);
    }

    // Enrollment
    const enrolled = await Student.find({ _id: { $in: [...seen] }, class: classId })
      .select('_id user status')
      .populate('user', 'name')
      .lean();
    if (enrolled.length !== seen.size) {
      return fail(res, 400, 'Some students are not enrolled in the selected class');
    }
    const nameOf = new Map(enrolled.map((s) => [String(s._id), s.user?.name || 'Student']));

    // `semester` is still required by the schema; school records are always annual
    const semester = 'annual';
    const academicYear = cls.academicYear || '';

    const existing = await Attendance.find({
      class: classId,
      subject: subjectId,
      date: day,
      'period.number': period.number ?? null,
      student: { $in: [...seen] },
    });
    const existingMap = new Map(existing.map((r) => [String(r.student), r]));

    const activeClass = !['archived', 'inactive'].includes(cls.status) && cls.isActive !== false;
    const newIds = records.filter((r) => !existingMap.has(r.studentId)).map((r) => r.studentId);
    if (newIds.length && !activeClass) return fail(res, 400, 'This class is no longer active');
    if (enrolled.some((s) => newIds.includes(String(s._id)) && s.status && s.status !== 'active')) {
      return fail(res, 400, 'Attendance can only be added for active students');
    }

    const changes = [];
    const toCreate = [];
    const toUpdate = [];
    let unchanged = 0;
    records.forEach((r) => {
      const prev = existingMap.get(r.studentId);
      if (!prev) {
        toCreate.push({
          student: r.studentId,
          class: classId,
          subject: subjectId,
          date: day,
          status: r.status,
          reason: str(r.reason),
          semester,
          academicYear,
          period,
          markedBy: req.user.id,
        });
      } else if (prev.status === r.status && (prev.reason || '') === str(r.reason)) {
        unchanged += 1;
      } else {
        changes.push({ studentId: r.studentId, name: nameOf.get(r.studentId), from: prev.status, to: r.status });
        toUpdate.push({ doc: prev, status: r.status, reason: str(r.reason) });
      }
    });

    // Never silently overwrite previously recorded attendance
    if (changes.length > 0 && b.overwrite !== true) {
      return res.status(409).json({
        success: false,
        code: 'CONFIRM_OVERWRITE',
        message: `${changes.length} student(s) already have attendance for this session. Confirm to change it.`,
        changes,
      });
    }

    try {
      await writeAtomically(async (session) => {
        if (toCreate.length) await Attendance.insertMany(toCreate, { ordered: true, session });
        for (const u of toUpdate) {
          u.doc.status = u.status;
          u.doc.reason = u.reason;
          u.doc.lastModifiedBy = req.user.id;
          await u.doc.save({ session });
        }
      });
    } catch (e) {
      if (e.code === 11000) {
        return fail(res, 409, 'Attendance for this session was just recorded by someone else. Reload and try again.');
      }
      throw e;
    }

    res.status(200).json({
      success: true,
      message: 'Attendance saved',
      created: toCreate.length,
      updated: toUpdate.length,
      unchanged,
    });
  } catch (error) {
    serverError(res, 'Mark session error', error);
  }
};

const SESSION_PAGE = 20;
const pageOf = (req, total) => {
  const totalPages = Math.max(Math.ceil(total / SESSION_PAGE), 1);
  return { page: Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), totalPages), totalPages };
};
const paginate = (list, req) => {
  const { page } = pageOf(req, list.length);
  return list.slice((page - 1) * SESSION_PAGE, page * SESSION_PAGE);
};

// ============================================
// ADMIN STUDENT SEARCH (name, student ID or roll number)
// GET /api/attendance/students?q=
// ============================================
export const searchStudents = async (req, res) => {
  try {
    const q = str(req.query.q);
    if (q.length < 1) return res.status(200).json({ success: true, students: [] });
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const users = await User.find({ role: 'student', name: rx }).select('_id').limit(50).lean();
    const students = await Student.find({
      $or: [{ studentId: rx }, { rollNumber: rx }, { user: { $in: users.map((u) => u._id) } }],
    })
      .select('studentId rollNumber user class')
      .populate('user', 'name')
      .populate('class', 'name')
      .limit(10)
      .lean();
    res.status(200).json({
      success: true,
      students: students.map((s) => ({
        _id: s._id,
        name: s.user?.name || 'Student',
        studentId: s.studentId,
        rollNumber: s.rollNumber,
        className: s.class?.name || '',
      })),
    });
  } catch (error) {
    serverError(res, 'Attendance student search error', error);
  }
};

// ============================================
// CLASS + SUBJECT OVERVIEW (admin / teacher)
// GET /api/attendance/class-summary?classId=&subjectId=&academicYear=&semester=
// ============================================
export const getClassSubjectSummary = async (req, res) => {
  try {
    const classId = str(req.query.classId);
    const subjectId = str(req.query.subjectId);
    if (!isId(classId) || !isId(subjectId)) return fail(res, 400, 'Class and subject are required');

    const auth = await canManageSubject(req, classId, subjectId);
    if (!auth.ok && req.user.role !== 'coordinator') {
      return fail(res, 403, 'You are not assigned to this class and subject');
    }

    const range = dateRange(req);
    if (range.error) return fail(res, 400, range.error);
    const cls = await Class.findById(classId)
      .select('academicYear subjects')
      .populate({ path: 'subjects.teacher', select: 'teacherId', populate: { path: 'user', select: 'name' } })
      .lean();
    if (!cls) return fail(res, 404, 'Class not found');

    const filter = { class: classId, subject: subjectId, ...termClause(req, classId, cls.academicYear), ...range.clause };
    const [records, students, history] = await Promise.all([
      Attendance.find(filter).select('student date period status markedBy').populate('markedBy', 'name').lean(),
      Student.find({ class: classId, status: 'active' })
        .select('studentId rollNumber user')
        .populate('user', 'name')
        .sort({ rollNumber: 1 })
        .lean(),
      Attendance.find({ class: classId, subject: subjectId }).select('academicYear semester').lean(),
    ]);
    const teacherName =
      (cls.subjects || []).find((e) => idOf(e.subject) === subjectId)?.teacher?.user?.name || 'Not assigned';

    const perStudent = new Map();
    const sessions = new Map();
    records.forEach((r) => {
      const sid = String(r.student);
      if (!perStudent.has(sid)) perStudent.set(sid, []);
      perStudent.get(sid).push(r);
      const key = `${new Date(r.date).toISOString().slice(0, 10)}|${r.period?.number ?? ''}`;
      if (!sessions.has(key)) {
        sessions.set(key, {
          date: r.date,
          periodNumber: r.period?.number ?? null,
          startTime: r.period?.startTime || '',
          endTime: r.period?.endTime || '',
          recordedBy: r.markedBy?.name || '',
          present: 0,
          absent: 0,
          late: 0,
          excused: 0,
          holiday: 0,
        });
      }
      sessions.get(key)[r.status] += 1;
    });

    res.status(200).json({
      success: true,
      students: students.map((s) => {
        const stats = computeStats(perStudent.get(String(s._id)) || []);
        return {
          _id: s._id,
          studentId: s.studentId,
          rollNumber: s.rollNumber,
          name: s.user?.name || 'Student',
          ...stats,
          level: levelOf(stats.percentage),
        };
      }),
      sessions: paginate(
        [...sessions.values()]
          .map((s) => {
            const marked = s.present + s.absent + s.late + s.excused + s.holiday;
            return { ...s, marked, notMarked: Math.max(students.length - marked, 0) };
          })
          .sort((a, b) => new Date(b.date) - new Date(a.date) || (a.periodNumber ?? 0) - (b.periodNumber ?? 0)),
        req
      ),
      sessionPagination: { total: sessions.size, ...pageOf(req, sessions.size) },
      teacher: teacherName,
      enrolled: students.length,
      academicYear: str(req.query.academicYear) || cls.academicYear,
      academicYears: availableYears(cls.academicYear, history),
      totals: computeStats(records),
      formula: PERCENTAGE_FORMULA,
    });
  } catch (error) {
    serverError(res, 'Get class subject summary error', error);
  }
};

// ============================================
// MARK ATTENDANCE (single student; kept for compatibility)
// ============================================
export const markAttendance = async (req, res) => {
  try {
    const { studentId, classId, status, date, semester, subjectId, reason, period } = req.body || {};
    if (!isId(str(studentId)) || !isId(str(classId))) return fail(res, 400, 'Student and class are required');
    if (!isId(str(subjectId))) return fail(res, 400, 'Please select a subject before marking attendance');
    if (!ATTENDANCE_STATUSES.includes(status)) {
      return fail(res, 400, 'Status must be present, absent, late, excused or holiday');
    }

    // Reuse the session endpoint's validation and persistence
    req.body = {
      classId,
      subjectId,
      date: date || new Date().toISOString().slice(0, 10),
      semester,
      period,
      overwrite: false,
      records: [{ studentId, status, reason }],
    };
    return markSession(req, res);
  } catch (error) {
    serverError(res, 'Mark attendance error', error);
  }
};

// ============================================
// GET ATTENDANCE (filtered list)
// ============================================
export const getAttendance = async (req, res) => {
  try {
    const { studentId, classId, subjectId, date, startDate, endDate } = req.query;
    const query = {};

    if (req.user.role === 'teacher') {
      const teacher = await getTeacher(req);
      if (!teacher) return fail(res, 403, 'Teacher profile not found');
      const { classIds: ids, clauses } = await teacherScope(teacher);
      if (classId) {
        if (!ids.includes(String(classId))) return fail(res, 403, 'This is not one of your classes');
        query.class = classId;
      } else if (ids.length === 0) {
        return res.status(200).json({ success: true, count: 0, attendance: [] });
      }
      query.$or = clauses;
    } else if (classId) {
      if (!isId(String(classId))) return fail(res, 400, 'Invalid class');
      query.class = classId;
    }

    if (studentId) {
      if (!isId(String(studentId))) return fail(res, 400, 'Invalid student');
      query.student = studentId;
    }
    if (subjectId && isId(String(subjectId))) query.subject = subjectId;
    const day = toDay(date);
    if (day) query.date = day;
    if (startDate && endDate) {
      query.date = { $gte: toDay(startDate), $lte: toDay(endDate) };
    }

    const attendance = await Attendance.find(query)
      .populate({ path: 'student', select: 'rollNumber studentId user', populate: { path: 'user', select: 'name' } })
      .populate('class', 'name code')
      .populate('subject', 'name code')
      .populate('markedBy', 'name')
      .sort({ date: -1 })
      .limit(1000);

    res.status(200).json({ success: true, count: attendance.length, attendance });
  } catch (error) {
    serverError(res, 'Get attendance error', error);
  }
};

// ============================================
// GET ONE RECORD
// ============================================
export const getAttendanceRecord = async (req, res) => {
  try {
    const record = await Attendance.findById(req.params.id)
      .populate('class', 'name code')
      .populate('subject', 'name code')
      .populate('markedBy', 'name');
    if (!record) return fail(res, 404, 'Attendance record not found');

    if (req.user.role === 'student') {
      if (idOf(record.student) !== idOf(req.user.studentObjectId)) return fail(res, 403, 'Not authorized');
    } else if (req.user.role === 'teacher') {
      const auth = await canManageSubject(req, idOf(record.class), idOf(record.subject));
      if (!auth.ok) return fail(res, 403, 'Not authorized');
    }
    res.status(200).json({ success: true, attendance: record });
  } catch (error) {
    serverError(res, 'Get attendance record error', error);
  }
};

// ============================================
// UPDATE ATTENDANCE (whitelisted fields only)
// ============================================
export const updateAttendance = async (req, res) => {
  try {
    const record = await Attendance.findById(req.params.id);
    if (!record) return fail(res, 404, 'Attendance record not found');

    const auth = await canManageSubject(req, idOf(record.class), idOf(record.subject));
    if (!auth.ok) return fail(res, 403, 'You are not authorized to change this attendance record');

    const { status, reason, checkInTime, checkOutTime } = req.body || {};
    if (status !== undefined) {
      if (!ATTENDANCE_STATUSES.includes(status)) return fail(res, 400, 'Invalid attendance status');
      record.status = status;
    }
    if (reason !== undefined) record.reason = str(reason).slice(0, 300);
    if (checkInTime !== undefined) record.checkInTime = str(checkInTime);
    if (checkOutTime !== undefined) record.checkOutTime = str(checkOutTime);
    record.lastModifiedBy = req.user.id;
    await record.save();

    res.status(200).json({ success: true, attendance: record });
  } catch (error) {
    serverError(res, 'Update attendance error', error);
  }
};

// ============================================
// GET CLASS ATTENDANCE (daily roster view)
// Students without a record are returned with an empty `records` array and
// `markStatus: 'not_marked'` - they are never reported as absent.
// ============================================
export const getClassAttendance = async (req, res) => {
  try {
    const { classId } = req.params;
    const { date, subjectId } = req.query;

    if (!isId(classId)) return fail(res, 400, 'Invalid class ID format.');
    const classData = await Class.findById(classId);
    if (!classData) return fail(res, 404, 'Class not found.');

    let teacherClauses = null;
    if (req.user.role === 'teacher') {
      const teacher = await getTeacher(req);
      const scope = teacher ? await teacherScope(teacher) : { classIds: [], clauses: [] };
      if (!scope.classIds.includes(classId)) return fail(res, 403, 'This is not one of your classes');
      teacherClauses = scope.clauses;
    }

    let attendanceDate = toDay(new Date());
    if (date) {
      const parsed = toDay(date);
      if (!parsed) return fail(res, 400, 'Invalid date format. Use YYYY-MM-DD.');
      attendanceDate = parsed;
    }

    const students = await Student.find({ class: classId, status: 'active' })
      .populate('user', 'name email phone')
      .lean();
    const recordFilter = { class: classId, date: attendanceDate };
    if (subjectId && isId(subjectId)) recordFilter.subject = subjectId;
    if (teacherClauses) recordFilter.$or = teacherClauses;
    const existing = await Attendance.find(recordFilter).populate('subject', 'name').lean();

    const grouped = {};
    students.forEach((s) => {
      grouped[String(s._id)] = {
        student: {
          _id: s._id,
          name: s.user?.name || 'Unknown',
          rollNumber: s.rollNumber,
          studentId: s.studentId,
          email: s.user?.email || '',
          phone: s.user?.phone || '',
        },
        records: [],
        markStatus: 'not_marked',
      };
    });
    existing.forEach((r) => {
      const entry = grouped[String(r.student)];
      if (!entry) return;
      entry.records.push({
        _id: r._id,
        status: r.status,
        date: r.date,
        subject: r.subject,
        reason: r.reason || '',
        markedBy: r.markedBy,
      });
      entry.markStatus = 'marked';
    });

    res.status(200).json({
      success: true,
      class: classData,
      date: attendanceDate,
      attendance: Object.values(grouped),
      totalStudents: students.length,
      totalRecords: existing.length,
    });
  } catch (error) {
    serverError(res, 'Get class attendance error', error);
  }
};

// ============================================
// GET STUDENT ATTENDANCE (legacy flat list)
// ============================================
const flatStudentAttendance = async (studentId, { month, year, allowedSubjects }) => {
  const filter = { student: studentId };
  if (month && year) {
    const start = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
    const end = new Date(Date.UTC(Number(year), Number(month), 0, 23, 59, 59, 999));
    filter.date = { $gte: start, $lte: end };
  }
  if (allowedSubjects) filter.subject = { $in: allowedSubjects };
  const attendance = await Attendance.find(filter)
    .populate('class', 'name code')
    .populate('subject', 'name code')
    .sort({ date: -1 });
  const stats = computeStats(attendance);
  return {
    statistics: {
      totalDays: stats.lectures,
      presentDays: stats.present,
      absentDays: stats.absent,
      lateDays: stats.late,
      excusedDays: stats.excused,
      attendancePercentage: stats.percentage ?? 0,
    },
    attendance,
  };
};

export const getStudentAttendance = async (req, res) => {
  try {
    const access = await resolveStudentAccess(req, req.params.studentId);
    if (access.error) return fail(res, access.error.status, access.error.message);
    const data = await flatStudentAttendance(access.student._id, {
      ...req.query,
      allowedSubjects: access.allowedSubjects,
    });
    res.status(200).json({ success: true, ...data });
  } catch (error) {
    serverError(res, 'Get student attendance error', error);
  }
};

export const getMyAttendance = async (req, res) => {
  try {
    const access = await resolveStudentAccess(req, '');
    if (access.error) return fail(res, access.error.status, access.error.message);
    const data = await flatStudentAttendance(access.student._id, req.query);
    res.status(200).json({ success: true, ...data });
  } catch (error) {
    serverError(res, 'Get my attendance error', error);
  }
};

// ============================================
// REPORT (admin / superadmin / coordinator)
// ============================================
export const getAttendanceReport = async (req, res) => {
  try {
    const { classId, subjectId, startDate, endDate } = req.query;
    const query = {};
    if (classId && isId(String(classId))) query.class = classId;
    if (subjectId && isId(String(subjectId))) query.subject = subjectId;
    if (startDate && endDate) query.date = { $gte: toDay(startDate), $lte: toDay(endDate) };

    const attendance = await Attendance.find(query)
      .populate({ path: 'student', select: 'rollNumber studentId user', populate: { path: 'user', select: 'name' } })
      .populate('class', 'name code')
      .sort({ date: 1 });

    const stats = computeStats(attendance);
    const byStudent = {};
    attendance.forEach((record) => {
      if (!record.student) return;
      const key = String(record.student._id);
      if (!byStudent[key]) {
        byStudent[key] = { student: record.student, present: 0, absent: 0, late: 0, excused: 0, holiday: 0 };
      }
      byStudent[key][record.status] += 1;
    });

    res.status(200).json({
      success: true,
      report: {
        totalRecords: attendance.length,
        present: stats.present,
        absent: stats.absent,
        late: stats.late,
        excused: stats.excused,
        percentage: stats.percentage,
        byStudent,
        formula: PERCENTAGE_FORMULA,
      },
    });
  } catch (error) {
    serverError(res, 'Get attendance report error', error);
  }
};
