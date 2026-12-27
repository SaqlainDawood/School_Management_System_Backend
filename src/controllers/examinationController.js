import fs from 'fs/promises';
import mongoose from 'mongoose';
import Examination from '../models/Examination.js';
import QuestionPaper from '../models/QuestionPaper.js';
import GradeScale from '../models/GradeScale.js';
import Class from '../models/Class.js';
import Section from '../models/Section.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import School from '../models/School.js';
import '../models/Subject.js';
import '../models/User.js';
import { computeResults, validateBands, DEFAULT_BANDS } from '../utils/examResults.js';
import { parseDay, schoolToday } from '../utils/attendanceRules.js';

export const MANAGERS = ['admin', 'superadmin', 'examination'];
const MAX_FILE = 4 * 1024 * 1024; // hosts such as Vercel cap request bodies near 4.5 MB
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const FILE_TYPES = {
  pdf: { mime: 'application/pdf', magic: '25504446' },
  doc: { mime: 'application/msword', magic: 'd0cf11e0' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: '504b0304' },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (message, status = 400) => new HttpError(status, message);

/** Wrap a handler so validation, conflicts and crashes all answer the same way. */
export const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof HttpError) return res.status(error.status).json({ success: false, message: error.message });
    if (error.name === 'VersionError') return res.status(409).json({ success: false, message: 'Someone else changed this examination. Reload and try again.' });
    if (error.code === 11000) return res.status(400).json({ success: false, message: 'That examination code is already used in this academic year' });
    if (error.name === 'CastError' || error.name === 'ValidationError') return res.status(400).json({ success: false, message: 'Some of the submitted data is invalid' });
    console.error('Examination error:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

const isId = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const id = (v) => String(v?._id || v || '');
const text = (v) => String(v ?? '').trim();
const log = (exam, req, action, detail = '') => exam.audit.push({ by: req.user.id, action, detail });
const overlaps = (a, b) => a.startTime < b.endTime && b.startTime < a.endTime;
const sameCohort = (a, b) => id(a.class) === id(b.class) && (!a.section || !b.section || a.section === b.section);
const paperKey = (p) => `${id(p.class)}|${p.section || ''}|${id(p.subject)}`;

const loadExam = async (examId) => {
  if (!isId(examId)) throw bad('Examination not found', 404);
  const exam = await Examination.findById(examId);
  if (!exam) throw bad('Examination not found', 404);
  return exam;
};
const loadPaper = (exam, paperId) => {
  const paper = exam.papers.find((p) => id(p._id) === paperId);
  if (!paper) throw bad('Subject paper not found', 404);
  return paper;
};
const myTeacher = async (req) => {
  const teacher = await Teacher.findOne({ user: req.user.id }).select('_id').lean();
  if (!teacher) throw bad('Teacher profile not found', 404);
  return teacher;
};
/** Managers may act on any paper; a teacher only on papers assigned to them. */
const requirePaperAccess = async (req, paper) => {
  if (MANAGERS.includes(req.user.role)) return;
  const teacher = await myTeacher(req);
  if (id(paper.teacher) !== id(teacher)) throw bad('This paper is not assigned to you', 403);
};

/** Active students of the paper's class and section. */
const eligible = (paper) =>
  Student.find({ class: id(paper.class), status: 'active', ...(paper.section ? { section: paper.section } : {}) })
    .select('studentId rollNumber user')
    .populate('user', 'name')
    .sort({ rollNumber: 1 })
    .lean();
const named = (s) => ({ _id: s._id, studentId: s.studentId, rollNumber: s.rollNumber, name: s.user?.name || 'Student' });

/** Names for the ids stored in papers. */
const lookups = async (exams) => {
  const classIds = [...new Set(exams.flatMap((e) => e.papers.map((p) => id(p.class))))];
  const teacherIds = [...new Set(exams.flatMap((e) => e.papers.flatMap((p) => [id(p.teacher), id(p.invigilator)])).filter(Boolean))];
  const [classes, teachers] = await Promise.all([
    Class.find({ _id: { $in: classIds } }).select('name subjects').populate('subjects.subject', 'name code').lean(),
    Teacher.find({ _id: { $in: teacherIds } }).select('user').populate('user', 'name').lean(),
  ]);
  const subjects = new Map();
  classes.forEach((c) => (c.subjects || []).forEach((e) => e.subject && subjects.set(id(e.subject), e.subject)));
  return {
    classes: new Map(classes.map((c) => [id(c), c.name])),
    subjects,
    teachers: new Map(teachers.map((t) => [id(t), t.user?.name || 'Teacher'])),
  };
};
const describe = (p, names) => ({
  _id: p._id,
  classId: id(p.class),
  className: names.classes.get(id(p.class)) || 'Class',
  section: p.section,
  subjectId: id(p.subject),
  subjectName: names.subjects.get(id(p.subject))?.name || 'Subject',
  teacherId: id(p.teacher),
  teacherName: names.teachers.get(id(p.teacher)) || '',
  totalMarks: p.totalMarks,
  passingMarks: p.passingMarks,
  date: p.date,
  startTime: p.startTime,
  endTime: p.endTime,
  room: p.room,
  invigilatorId: id(p.invigilator),
  invigilatorName: names.teachers.get(id(p.invigilator)) || '',
});
const header = (e) => ({
  _id: e._id, name: e.name, code: e.code, type: e.type, academicYear: e.academicYear, description: e.description,
  instructions: e.instructions, startDate: e.startDate, endDate: e.endDate, status: e.status,
});
const workflow = (p) => ({
  marksStatus: p.marksStatus, returnReason: p.returnReason, paperStatus: p.paperStatus, paperFeedback: p.paperFeedback,
});

// ---------- reference data for the setup form ----------
export const getSetupOptions = handle(async (req, res) => {
  const classes = await Class.find({ status: { $nin: ['archived', 'inactive'] } })
    .select('name academicYear sections subjects')
    .populate('subjects.subject', 'name code')
    .sort({ name: 1 })
    .lean();
  const [sections, enrolled, teachers] = await Promise.all([
    Section.find({ class: { $in: classes.map((c) => c._id) } }).select('name class').lean(),
    Student.find({ status: 'active' }).select('class section').lean(),
    Teacher.find({ status: 'active' }).select('user').populate('user', 'name').lean(),
  ]);
  const teacherName = new Map(teachers.map((t) => [id(t), t.user?.name || 'Teacher']));
  res.json({
    success: true,
    teachers: teachers.map((t) => ({ _id: t._id, name: teacherName.get(id(t)) })),
    classes: classes.map((c) => ({
      _id: c._id,
      name: c.name,
      academicYear: c.academicYear,
      sections: [...new Set([
        ...sections.filter((s) => id(s.class) === id(c)).map((s) => s.name),
        ...enrolled.filter((s) => id(s.class) === id(c) && s.section).map((s) => s.section),
      ])].sort(),
      subjects: (c.subjects || []).filter((e) => e.subject).map((e) => ({
        _id: e.subject._id, name: e.subject.name, code: e.subject.code,
        teacherId: id(e.teacher), teacherName: teacherName.get(id(e.teacher)) || '',
      })),
    })),
  });
});

// ---------- setup ----------
const validatePapers = async (input, exam) => {
  if (!Array.isArray(input) || input.length === 0) throw bad('Add at least one class and subject');
  const classes = await Class.find({ _id: { $in: input.map((p) => p.classId).filter(isId) } }).select('name subjects academicYear').lean();
  const byId = new Map(classes.map((c) => [id(c), c]));
  const papers = input.map((p) => {
    const cls = byId.get(p.classId);
    if (!cls) throw bad('One of the selected classes does not exist');
    if (text(cls.academicYear).slice(0, 4) !== exam.academicYear.slice(0, 4)) throw bad(`${cls.name} belongs to academic year ${cls.academicYear}`);
    const entry = (cls.subjects || []).find((e) => id(e.subject) === p.subjectId);
    if (!entry) throw bad(`A selected subject is not taught in ${cls.name}`);
    if (!entry.teacher || id(entry.teacher) !== p.teacherId) throw bad(`Assign the subject teacher of ${cls.name} under Classes before adding this paper`);
    const total = Number(p.totalMarks);
    const passing = Number(p.passingMarks);
    if (!(total >= 1)) throw bad('Total marks must be at least 1');
    if (p.passingMarks === '' || !(passing >= 0) || passing > total) throw bad('Passing marks must be between 0 and the total marks');
    const date = text(p.date);
    const startTime = text(p.startTime);
    const endTime = text(p.endTime);
    if (date && (!parseDay(date) || date < exam.startDate || date > exam.endDate)) throw bad('Every paper date must fall within the examination period');
    if ((startTime && !TIME.test(startTime)) || (endTime && !TIME.test(endTime))) throw bad('Times must be in HH:MM format');
    if (startTime && endTime && endTime <= startTime) throw bad('A paper must end after it starts');
    if (p.invigilatorId && !isId(p.invigilatorId)) throw bad('Invalid invigilator');
    return {
      class: p.classId, section: text(p.section), subject: p.subjectId, teacher: p.teacherId,
      totalMarks: total, passingMarks: passing, date, startTime, endTime, room: text(p.room),
      invigilator: p.invigilatorId || undefined,
    };
  });
  papers.forEach((a, i) =>
    papers.slice(i + 1).forEach((b) => {
      if (sameCohort(a, b) && id(a.subject) === id(b.subject)) throw bad('The same subject is listed twice for a class');
    })
  );
  return papers;
};

/** Cohort, invigilator and room clashes, also against other live examinations. */
const assertNoClashes = async (exam) => {
  const others = await Examination.find({ _id: { $ne: exam._id }, status: 'published', endDate: { $gte: exam.startDate } })
    .select('name papers')
    .lean();
  const mine = exam.papers.filter((p) => p.date && p.startTime && p.endTime);
  const all = [...mine, ...others.flatMap((e) => e.papers.map((p) => ({ ...p, examName: e.name })))];
  mine.forEach((a) =>
    all.forEach((b) => {
      if (a === b || a.date !== b.date || !b.startTime || !overlaps(a, b)) return;
      const where = `on ${a.date} at ${a.startTime}${b.examName ? ` (clashes with ${b.examName})` : ''}`;
      if (sameCohort(a, b)) throw bad(`A class has two papers at the same time ${where}`);
      if (a.invigilator && id(a.invigilator) === id(b.invigilator)) throw bad(`An invigilator is double-booked ${where}`);
      if (a.room && b.room && a.room.toLowerCase() === b.room.toLowerCase()) throw bad(`Room ${a.room} is double-booked ${where}`);
    })
  );
};

const assertReadyToPublish = async (exam) => {
  if (exam.papers.some((p) => !p.date || !p.startTime || !p.endTime)) throw bad('Every paper needs a date, start time and end time before publishing');
  await assertNoClashes(exam);
};

export const saveExamination = handle(async (req, res) => {
  const b = req.body || {};
  const exam = req.params.id ? await loadExam(req.params.id) : new Examination({ createdBy: req.user.id });
  if (exam.status === 'archived') throw bad('Archived examinations cannot be edited');
  const fields = { name: text(b.name), code: text(b.code).toUpperCase(), type: text(b.type), academicYear: text(b.academicYear), startDate: text(b.startDate), endDate: text(b.endDate) };
  const missing = Object.entries(fields).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw bad(`Please complete: ${missing.join(', ')}`);
  if (!parseDay(fields.startDate) || !parseDay(fields.endDate)) throw bad('Enter valid start and end dates');
  if (fields.endDate < fields.startDate) throw bad('The end date cannot be before the start date');
  Object.assign(exam, fields, { description: text(b.description), instructions: text(b.instructions) });

  const incoming = await validatePapers(b.papers, exam);
  const existing = new Map(exam.papers.map((p) => [paperKey(p), p]));
  const kept = new Set();
  const next = incoming.map((p) => {
    const old = existing.get(paperKey(p));
    if (!old) return p;
    kept.add(paperKey(p));
    const marksConfigChanged = old.totalMarks !== p.totalMarks || old.passingMarks !== p.passingMarks || id(old.teacher) !== p.teacher;
    if (old.marksStatus === 'verified' && marksConfigChanged) throw bad('Reopen verified marks before changing that paper');
    if (old.marks.some((m) => m.obtained > p.totalMarks)) throw bad('Total marks cannot be lower than a mark already entered');
    // Keep marks, review state and the paper's _id (question paper versions point to it)
    Object.assign(old, p, { invigilator: p.invigilator || null });
    return old;
  });
  for (const [key, old] of existing) {
    if (!kept.has(key) && (old.marks.length || old.paperStatus !== 'none')) {
      throw bad('A paper that already has marks or a question paper cannot be removed');
    }
  }
  exam.papers = next;
  if (exam.status === 'published') await assertReadyToPublish(exam);
  else await assertNoClashes(exam);
  log(exam, req, req.params.id ? (exam.status === 'published' ? 'revised after publication' : 'updated') : 'created', text(b.revisionReason));
  await exam.save();
  res.status(req.params.id ? 200 : 201).json({ success: true, examination: header(exam) });
});

export const listExaminations = handle(async (req, res) => {
  const exams = await Examination.find({}).sort({ startDate: -1 }).lean();
  const today = schoolToday();
  res.json({
    success: true,
    today,
    examinations: exams.map((e) => ({
      ...header(e),
      paperCount: e.papers.length,
      phase: e.status !== 'published' ? e.status : today < e.startDate ? 'upcoming' : today > e.endDate ? 'completed' : 'ongoing',
      marksSubmitted: e.papers.filter((p) => p.marksStatus === 'submitted').length,
      marksVerified: e.papers.filter((p) => p.marksStatus === 'verified').length,
      papersAwaitingReview: e.papers.filter((p) => p.paperStatus === 'submitted').length,
      publishedCohorts: e.publications.length,
    })),
  });
});

export const getExamination = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const names = await lookups([exam]);
  const papers = await Promise.all(
    exam.papers.map(async (p) => {
      const students = await eligible(p);
      const marks = new Map(p.marks.map((m) => [id(m.student), m]));
      const statuses = students.map((s) => marks.get(id(s))?.status || 'pending');
      return {
        ...describe(p, names), ...workflow(p),
        students: students.length,
        missing: statuses.filter((s) => s === 'pending').length,
        absent: statuses.filter((s) => s === 'absent').length,
      };
    })
  );
  res.json({
    success: true,
    examination: header(exam),
    papers,
    publications: exam.publications.map((p) => ({ classId: id(p.class), className: names.classes.get(id(p.class)), section: p.section, publishedAt: p.publishedAt, amended: p.amended })),
    audit: [...exam.audit].reverse().slice(0, 50).map((a) => ({ at: a.at, action: a.action, detail: a.detail })),
  });
});

export const publishExamination = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  if (exam.status !== 'draft') throw bad('Only a draft can be published');
  await assertReadyToPublish(exam);
  exam.status = 'published';
  log(exam, req, 'date sheet published');
  await exam.save();
  res.json({ success: true, message: 'Examination and date sheet published' });
});

export const removeExamination = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const hasHistory = exam.publications.length || exam.papers.some((p) => p.marks.length);
  if (exam.status === 'draft' && !hasHistory) {
    await QuestionPaper.deleteMany({ examination: exam._id });
    await exam.deleteOne();
    return res.json({ success: true, message: 'Draft deleted' });
  }
  exam.status = 'archived';
  log(exam, req, 'archived');
  await exam.save();
  return res.json({ success: true, message: 'Examination archived. Its records are kept.' });
});

// ---------- teacher ----------
export const getMyPapers = handle(async (req, res) => {
  const teacher = await myTeacher(req);
  const exams = await Examination.find({ status: { $in: ['draft', 'published'] }, $or: [{ 'papers.teacher': teacher._id }, { 'papers.invigilator': teacher._id }] })
    .sort({ startDate: -1 })
    .lean();
  const names = await lookups(exams);
  const papers = [];
  const duties = [];
  exams.forEach((e) =>
    e.papers.forEach((p) => {
      if (id(p.teacher) === id(teacher)) papers.push({ exam: header(e), ...describe(p, names), ...workflow(p) });
      // Invigilation is only announced once the date sheet is published
      if (e.status === 'published' && id(p.invigilator) === id(teacher)) duties.push({ exam: header(e), ...describe(p, names) });
    })
  );
  res.json({ success: true, today: schoolToday(), papers, duties });
});

// ---------- marks ----------
export const getGradebook = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  await requirePaperAccess(req, paper);
  const [students, names] = await Promise.all([eligible(paper), lookups([exam])]);
  const marks = new Map(paper.marks.map((m) => [id(m.student), m]));
  res.json({
    success: true,
    exam: header(exam),
    paper: { ...describe(paper, names), ...workflow(paper) },
    rows: students.map((s) => {
      const m = marks.get(id(s));
      return { ...named(s), status: m?.status || 'pending', obtained: m?.obtained ?? null, remarks: m?.remarks || '' };
    }),
  });
});

export const saveMarks = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  await requirePaperAccess(req, paper);
  if (exam.status !== 'published') throw bad('Marks can be entered after the examination is published');
  if (paper.date > schoolToday()) throw bad(`Marks open on the examination date (${paper.date})`);
  if (!['draft', 'returned'].includes(paper.marksStatus)) throw bad('These marks are locked. Ask the administrator to return them for correction.', 409);

  const entries = req.body?.entries;
  if (!Array.isArray(entries)) throw bad('No marks were submitted');
  const students = await eligible(paper);
  const allowed = new Set(students.map(id));
  const marks = new Map(paper.marks.map((m) => [id(m.student), m.toObject ? m.toObject() : m]));
  const seen = new Set();
  const changes = [];
  entries.forEach((e) => {
    if (!allowed.has(e.studentId)) throw bad('A student in this list is not eligible for this paper');
    if (seen.has(e.studentId)) throw bad('A student appears twice');
    seen.add(e.studentId);
    if (!['pending', 'present', 'absent', 'exempt'].includes(e.status)) throw bad('Invalid attendance status');
    let obtained = null;
    if (e.status === 'present') {
      if (e.obtained === null || e.obtained === '' || e.obtained === undefined) throw bad('Enter the marks, or leave the student as Pending');
      obtained = Number(e.obtained);
      if (!Number.isFinite(obtained) || obtained < 0 || obtained > paper.totalMarks) throw bad(`Marks must be between 0 and ${paper.totalMarks}`);
    }
    const before = marks.get(e.studentId);
    if (before && (before.status !== e.status || before.obtained !== obtained)) {
      changes.push(`${students.find((s) => id(s) === e.studentId).studentId}: ${before.obtained ?? before.status} -> ${obtained ?? e.status}`);
    }
    marks.set(e.studentId, { student: e.studentId, status: e.status, obtained, remarks: text(e.remarks).slice(0, 300) });
  });

  const submit = req.body.submit === true;
  if (submit) {
    const missing = students.filter((s) => (marks.get(id(s))?.status || 'pending') === 'pending').length;
    if (!students.length) throw bad('There are no eligible students');
    if (missing) throw bad(`${missing} student(s) still have no marks. Enter marks or mark them absent or exempt.`);
  }
  paper.marks = [...marks.values()];
  if (submit) {
    paper.marksStatus = 'submitted';
    paper.returnReason = '';
  }
  if (submit || changes.length) log(exam, req, submit ? 'marks submitted' : 'marks changed', changes.join('; ').slice(0, 2000));
  await exam.save();
  res.json({ success: true, message: submit ? 'Marks submitted for verification' : 'Draft saved' });
});

export const reviewMarks = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  const { action } = req.body || {};
  const reason = text(req.body?.reason);
  if (action === 'verify') {
    if (paper.marksStatus !== 'submitted') throw bad('Only submitted marks can be verified');
    paper.marksStatus = 'verified';
  } else if (action === 'return') {
    // Also the only way to reopen verified (locked) marks
    if (!['submitted', 'verified'].includes(paper.marksStatus)) throw bad('There is nothing to return');
    if (!reason) throw bad('Give a reason for returning the marks');
    paper.marksStatus = 'returned';
    paper.returnReason = reason;
  } else throw bad('Unknown action');
  log(exam, req, action === 'verify' ? 'marks verified' : 'marks returned', reason);
  await exam.save();
  res.json({ success: true, message: action === 'verify' ? 'Marks verified and locked' : 'Returned to the teacher' });
});

// ---------- results ----------
const bandsNow = async () => {
  const saved = await GradeScale.findOne({ key: 'school' }).lean();
  return saved?.bands?.length ? saved.bands : DEFAULT_BANDS;
};

const buildCohort = async (exam, classId, section, withPosition) => {
  const papers = exam.papers.filter((p) => id(p.class) === classId && (p.section || '') === section);
  if (!papers.length) throw bad('No papers are configured for that class and section');
  const [names, lists, bands] = await Promise.all([lookups([exam]), Promise.all(papers.map(eligible)), bandsNow()]);
  const students = [...new Map(lists.flat().map((s) => [id(s), named(s)])).values()];
  const results = computeResults(
    students,
    papers.map((p) => ({
      totalMarks: p.totalMarks, passingMarks: p.passingMarks,
      subjectName: names.subjects.get(id(p.subject))?.name || 'Subject',
      marks: new Map(p.marks.map((m) => [id(m.student), m])),
    })),
    bands,
    { withPosition }
  );
  const blockers = papers
    .filter((p) => p.marksStatus !== 'verified')
    .map((p) => `${names.subjects.get(id(p.subject))?.name}: marks are ${p.marksStatus}`);
  if (results.some((r) => r.subjects.some((s) => s.status === 'pending'))) blockers.push('Some students have no marks (for example, newly enrolled)');
  const done = results.filter((r) => r.percentage !== null);
  const summary = {
    students: results.length,
    passed: results.filter((r) => r.result === 'pass').length,
    failed: results.filter((r) => r.result === 'fail').length,
    incomplete: results.filter((r) => r.result === 'incomplete').length,
    average: done.length ? Math.round((done.reduce((n, r) => n + r.percentage, 0) / done.length) * 100) / 100 : null,
    highest: done.length ? Math.max(...done.map((r) => r.percentage)) : null,
    lowest: done.length ? Math.min(...done.map((r) => r.percentage)) : null,
    subjects: papers.map((p, i) => {
      const rows = results.map((r) => r.subjects[i]).filter((s) => s.obtained !== null);
      return {
        subject: names.subjects.get(id(p.subject))?.name,
        highest: rows.length ? Math.max(...rows.map((s) => s.obtained)) : null,
        lowest: rows.length ? Math.min(...rows.map((s) => s.obtained)) : null,
        failed: rows.filter((s) => s.status === 'fail').length,
      };
    }),
  };
  return { results, summary, blockers };
};

export const previewResults = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const data = await buildCohort(exam, String(req.query.classId), String(req.query.section || ''), req.query.position === 'true');
  res.json({ success: true, ...data });
});

export const publishResults = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const classId = String(req.body?.classId);
  const section = String(req.body?.section || '');
  if (exam.status !== 'published') throw bad('Publish the examination first');
  const { results, blockers } = await buildCohort(exam, classId, section, req.body?.position === true);
  if (blockers.length) throw bad(`Results cannot be published yet. ${blockers.join('; ')}`);
  const old = exam.publications.find((p) => id(p.class) === classId && p.section === section);
  if (old) {
    old.history = [...(old.history || []), { publishedAt: old.publishedAt, publishedBy: old.publishedBy, results: old.results }];
    Object.assign(old, { results, publishedAt: new Date(), publishedBy: req.user.id, amended: true });
  } else {
    exam.publications.push({ class: classId, section, results, publishedAt: new Date(), publishedBy: req.user.id });
  }
  log(exam, req, old ? 'results amended' : 'results published', `${results.length} students`);
  await exam.save();
  res.json({ success: true, message: old ? 'Amended results published' : 'Results published' });
});

// ---------- student ----------
export const getMyExaminations = handle(async (req, res) => {
  const student = await Student.findOne({ user: req.user.id }).populate('user', 'name').populate('class', 'name').lean();
  if (!student) throw bad('Student profile not found', 404);
  const exams = await Examination.find({ status: { $in: ['published', 'archived'] } }).sort({ startDate: -1 }).lean();
  const names = await lookups(exams);
  const school = await School.findOne({}).select('name logo address').lean();
  const mine = [];
  exams.forEach((e) => {
    // A published result belongs to the student even after they change class
    const publication = e.publications.find((p) => (p.results || []).some((r) => r.studentId === id(student)));
    const papers = e.status === 'published'
      ? e.papers.filter((p) => id(p.class) === id(student.class) && (!p.section || p.section === student.section))
      : [];
    if (!papers.length && !publication) return;
    const result = publication?.results.find((r) => r.studentId === id(student));
    mine.push({
      ...header(e),
      papers: papers
        .map((p) => {
          const d = describe(p, names);
          return { _id: d._id, subjectName: d.subjectName, date: d.date, startTime: d.startTime, endTime: d.endTime, room: d.room, totalMarks: d.totalMarks, passingMarks: d.passingMarks };
        })
        .sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`)),
      result: result
        ? { ...result, className: names.classes.get(id(publication.class)) || student.class?.name, section: publication.section || student.section, publishedAt: publication.publishedAt, amended: publication.amended }
        : null,
    });
  });
  res.json({
    success: true,
    school: { name: school?.name || process.env.SCHOOL_NAME || 'EduManage School', logo: school?.logo || '' },
    student: { name: student.user?.name, studentId: student.studentId, rollNumber: student.rollNumber, className: student.class?.name, section: student.section },
    examinations: mine,
  });
});

// ---------- grading ----------
export const getGradeScale = handle(async (req, res) => res.json({ success: true, bands: await bandsNow() }));

export const saveGradeScale = handle(async (req, res) => {
  const bands = req.body?.bands;
  const error = validateBands(bands);
  if (error) throw bad(error);
  const clean = bands.map((b) => ({ grade: text(b.grade), min: Number(b.min), description: text(b.description) })).sort((a, b) => b.min - a.min);
  const saved = (await GradeScale.findOne({ key: 'school' })) || new GradeScale({ key: 'school' });
  saved.bands = clean;
  await saved.save();
  res.json({ success: true, message: 'Grading saved. It applies to results published from now on.', bands: clean });
});

// ---------- question papers ----------
export const uploadQuestionPaper = handle(async (req, res) => {
  const file = req.files?.paper;
  try {
    const exam = await loadExam(req.params.id);
    const paper = loadPaper(exam, req.params.paperId);
    await requirePaperAccess(req, paper);
    if (exam.status === 'archived') throw bad('This examination is archived');
    if (paper.paperStatus === 'approved') throw bad('The approved paper is locked. Ask the administrator to request a revision.', 409);
    if (!file || Array.isArray(file)) throw bad('Choose one PDF, DOC or DOCX file');
    if (file.size > MAX_FILE) throw bad('The file must be 4 MB or smaller');
    const type = FILE_TYPES[file.name.split('.').pop().toLowerCase()];
    const data = file.tempFilePath ? await fs.readFile(file.tempFilePath) : file.data;
    // Check the content, not only the extension
    if (!type || data.subarray(0, 4).toString('hex') !== type.magic) throw bad('Only real PDF, DOC or DOCX files are accepted');
    const last = await QuestionPaper.findOne({ paper: paper._id }).sort({ version: -1 }).select('version').lean();
    paper.paperStatus = 'submitted';
    paper.paperFeedback = '';
    log(exam, req, 'question paper submitted', file.name);
    await exam.save();
    await QuestionPaper.create({
      examination: exam._id, paper: paper._id, version: (last?.version || 0) + 1,
      filename: file.name.replace(/[^\w. ()-]/g, '_'), mimeType: type.mime, size: data.length, data, uploadedBy: req.user.id,
    });
    res.status(201).json({ success: true, message: 'Question paper submitted for review' });
  } finally {
    if (file?.tempFilePath) await fs.unlink(file.tempFilePath).catch(() => { });
  }
});

export const listQuestionPapers = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  await requirePaperAccess(req, paper);
  const versions = await QuestionPaper.find({ paper: paper._id }).select('version filename size createdAt review').sort({ version: -1 }).lean();
  res.json({ success: true, versions });
});

export const downloadQuestionPaper = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  await requirePaperAccess(req, paper);
  const doc = isId(req.params.versionId) && (await QuestionPaper.findOne({ _id: req.params.versionId, paper: paper._id }));
  if (!doc) throw bad('File not found', 404);
  res.set({
    'Content-Type': doc.mimeType,
    'Content-Disposition': `attachment; filename="${doc.filename}"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(Buffer.from(doc.data));
});

export const reviewQuestionPaper = handle(async (req, res) => {
  const exam = await loadExam(req.params.id);
  const paper = loadPaper(exam, req.params.paperId);
  const { decision } = req.body || {};
  const comment = text(req.body?.comment);
  if (!['approved', 'revision_required', 'rejected'].includes(decision)) throw bad('Unknown decision');
  if (paper.paperStatus !== 'submitted' && !(paper.paperStatus === 'approved' && decision === 'revision_required')) throw bad('There is no submitted paper to review');
  if (decision !== 'approved' && !comment) throw bad('Explain what needs to change');
  paper.paperStatus = decision;
  paper.paperFeedback = comment;
  log(exam, req, `question paper ${decision.replace('_', ' ')}`, comment);
  await exam.save();
  const latest = await QuestionPaper.findOne({ paper: paper._id }).sort({ version: -1 });
  if (latest) {
    latest.review = { decision, comment, by: req.user.id, at: new Date() };
    await latest.save();
  }
  res.json({ success: true, message: 'Review recorded' });
});
