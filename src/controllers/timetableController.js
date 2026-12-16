import mongoose from 'mongoose';
import Timetable from '../models/Timetable.js';
import Class from '../models/Class.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';

// ============================================
// HELPERS
// ============================================
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

const idOf = (value) => {
  if (!value) return '';
  return (value._id ? value._id : value).toString();
};

const toMinutes = (time) => {
  const [h, m] = String(time).split(':').map(Number);
  return h * 60 + m;
};

// Two time ranges clash when each starts before the other ends
const overlaps = (a, b) =>
  toMinutes(a.startTime) < toMinutes(b.endTime) &&
  toMinutes(b.startTime) < toMinutes(a.endTime);

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// Logged-in teacher's profile, found from the authenticated user (never from client input)
const getLoggedInTeacher = (req) =>
  Teacher.findOne({ user: req.user.id }).select('_id subjects classes');

// Returns an error message for a bad period list, or null when it is fine
const validatePeriods = (periods) => {
  if (!Array.isArray(periods) || periods.length === 0) {
    return 'At least one period is required';
  }

  const numbers = new Set();
  for (const p of periods) {
    const label = `period ${p.periodNumber ?? '?'}`;

    if (!p.periodNumber) return `Period number is missing for ${label}`;
    if (numbers.has(Number(p.periodNumber))) {
      return `Period ${p.periodNumber} is added more than once`;
    }
    numbers.add(Number(p.periodNumber));

    if (!p.subject || !mongoose.isValidObjectId(idOf(p.subject))) {
      return `Please select a subject for ${label}`;
    }
    if (!p.teacher || !mongoose.isValidObjectId(idOf(p.teacher))) {
      return `Please select a teacher for ${label}`;
    }
    if (!TIME_RE.test(p.startTime || '') || !TIME_RE.test(p.endTime || '')) {
      return `Start and end time must be in HH:MM format for ${label}`;
    }
    if (toMinutes(p.startTime) >= toMinutes(p.endTime)) {
      return `End time must be after start time for ${label}`;
    }
  }

  // The class cannot have two lessons in the same time slot
  const sorted = [...periods].sort(
    (a, b) => toMinutes(a.startTime) - toMinutes(b.startTime)
  );
  for (let i = 1; i < sorted.length; i += 1) {
    if (overlaps(sorted[i - 1], sorted[i])) {
      return `Period ${sorted[i - 1].periodNumber} (${sorted[i - 1].startTime}-${sorted[i - 1].endTime}) overlaps with period ${sorted[i].periodNumber} (${sorted[i].startTime}-${sorted[i].endTime})`;
    }
  }

  return null;
};

// Every period must use a subject the class actually offers, taught by a
// teacher who is assigned to that class-subject (Class.subjects is the source
// of truth; Teacher.classes + Teacher.subjects is accepted for older records).
const validateTeacherAssignments = async (classId, periods) => {
  const cls = await Class.findById(classId).select('name subjects').lean();
  if (!cls) return 'Selected class was not found';

  const teacherIds = [...new Set(periods.map((p) => idOf(p.teacher)))];
  const teachers = await Teacher.find({ _id: { $in: teacherIds } })
    .select('classes subjects')
    .populate({ path: 'user', select: 'name' })
    .lean();
  const teacherMap = new Map(teachers.map((t) => [idOf(t), t]));

  for (const p of periods) {
    const subjectId = idOf(p.subject);
    const teacher = teacherMap.get(idOf(p.teacher));
    if (!teacher) return `Teacher for period ${p.periodNumber} was not found`;

    const entry = (cls.subjects || []).find((e) => idOf(e.subject) === subjectId);
    if (!entry && (cls.subjects || []).length > 0) {
      return `Period ${p.periodNumber}: the selected subject is not offered in ${cls.name}`;
    }

    const assignedHere = entry && idOf(entry.teacher) === idOf(teacher);
    const legacyAssigned =
      (teacher.classes || []).map(String).includes(String(classId)) &&
      (teacher.subjects || []).map(String).includes(subjectId);
    if (!assignedHere && !legacyAssigned) {
      const name = teacher.user?.name || 'The selected teacher';
      return `Period ${p.periodNumber}: ${name} is not assigned to teach this subject in ${cls.name}. Assign them from the teacher's Academic Assignments first.`;
    }
  }
  return null;
};

// Checks the saved timetables for clashes. Returns an error message or null.
//  - duplicate: same class + section + day + academic year already has a timetable
//  - class clash: the class already has a lesson in that slot
//  - teacher clash: the teacher is already teaching another class in that slot
const findScheduleConflict = async ({
  classId,
  section,
  day,
  academicYear,
  periods,
  excludeId,
}) => {
  const base = { day, academicYear, isActive: true };
  if (excludeId) base._id = { $ne: excludeId };

  const duplicate = await Timetable.findOne({
    ...base,
    class: classId,
    section: section || null,
  }).select('_id');

  if (duplicate) {
    return `A timetable for this class on ${capitalize(day)} already exists. Please edit that timetable instead of creating a new one.`;
  }

  const teacherIds = [...new Set(periods.map((p) => idOf(p.teacher)))];

  const others = await Timetable.find({
    ...base,
    $or: [{ class: classId }, { 'periods.teacher': { $in: teacherIds } }],
  })
    .populate('class', 'name')
    .populate({
      path: 'periods.teacher',
      populate: { path: 'user', select: 'name' },
    });

  for (const other of others) {
    const sameClass =
      idOf(other.class) === idOf(classId) &&
      idOf(other.section) === idOf(section);

    for (const existing of other.periods) {
      for (const incoming of periods) {
        if (!overlaps(existing, incoming)) continue;

        if (sameClass) {
          return `Class clash: this class already has a lesson on ${capitalize(day)} from ${existing.startTime} to ${existing.endTime}.`;
        }

        if (idOf(existing.teacher) === idOf(incoming.teacher)) {
          const name = existing.teacher?.user?.name || 'This teacher';
          return `Teacher clash: ${name} is already teaching ${other.class?.name || 'another class'} on ${capitalize(day)} from ${existing.startTime} to ${existing.endTime}.`;
        }
      }
    }
  }

  return null;
};

// For a teacher, keep only the periods that belong to them
const keepOwnPeriods = (timetableDoc, teacherId) => {
  const obj = timetableDoc.toObject ? timetableDoc.toObject() : timetableDoc;
  obj.periods = (obj.periods || []).filter(
    (p) => idOf(p.teacher) === teacherId
  );
  return obj;
};

const groupByDay = (timetables, extraFields) => {
  const grouped = {};
  timetables.forEach((timetable) => {
    if (!grouped[timetable.day]) grouped[timetable.day] = [];
    timetable.periods.forEach((period) => {
      grouped[timetable.day].push({
        ...(period.toObject ? period.toObject() : period),
        ...(extraFields ? extraFields(timetable) : {}),
      });
    });
  });
  return grouped;
};

const sendError = (res, error, label) => {
  console.error(`${label}:`, error);

  if (error.name === 'ValidationError') {
    const messages = Object.values(error.errors).map((err) => err.message);
    return res.status(400).json({
      success: false,
      message: messages.join(', '),
    });
  }

  return res.status(500).json({
    success: false,
    message: error.message,
  });
};

// ============================================
// CREATE TIMETABLE
// ============================================
export const createTimetable = async (req, res) => {
  try {
    const { class: classId, section, day, periods, academicYear, semester, isActive } =
      req.body;

    if (!classId || !mongoose.isValidObjectId(classId)) {
      return res.status(400).json({ success: false, message: 'Please select a class' });
    }
    if (!DAYS.includes(day)) {
      return res.status(400).json({ success: false, message: 'Please select a valid day' });
    }

    const periodError = validatePeriods(periods);
    if (periodError) {
      return res.status(400).json({ success: false, message: periodError });
    }

    const assignmentError = await validateTeacherAssignments(classId, periods);
    if (assignmentError) {
      return res.status(400).json({ success: false, message: assignmentError });
    }

    const conflict = await findScheduleConflict({
      classId,
      section,
      day,
      academicYear,
      periods,
    });
    if (conflict) {
      return res.status(409).json({ success: false, message: conflict });
    }

    const timetable = await Timetable.create({
      class: classId,
      section: section || undefined,
      day,
      periods,
      academicYear,
      semester,
      ...(isActive !== undefined ? { isActive } : {}),
    });

    res.status(201).json({
      success: true,
      timetable,
    });
  } catch (error) {
    sendError(res, error, 'Create timetable error');
  }
};

// ============================================
// GET ALL TIMETABLES
// ============================================
export const getTimetables = async (req, res) => {
  try {
    const { classId, academicYear } = req.query;

    const query = {};
    if (classId) query.class = classId;
    if (academicYear) query.academicYear = academicYear;

    // A teacher only ever receives their own periods
    let teacherId = null;
    if (req.user.role === 'teacher') {
      const teacher = await getLoggedInTeacher(req);
      if (!teacher) {
        return res.status(200).json({ success: true, count: 0, timetables: [] });
      }
      teacherId = teacher._id.toString();
      query['periods.teacher'] = teacher._id;
    }

    let timetables = await Timetable.find(query)
      .populate({ path: 'class', select: 'name code' })
      .populate({ path: 'section', select: 'name' })
      .populate({ path: 'periods.subject', select: 'name code' })
      .populate({
        path: 'periods.teacher',
        populate: { path: 'user', select: 'name' },
      })
      .sort({ day: 1 });

    if (teacherId) {
      timetables = timetables.map((t) => keepOwnPeriods(t, teacherId));
    }

    res.status(200).json({
      success: true,
      count: timetables.length,
      timetables,
    });
  } catch (error) {
    sendError(res, error, 'Get timetables error');
  }
};

// ============================================
// GET SINGLE TIMETABLE
// ============================================
export const getTimetable = async (req, res) => {
  try {
    let timetable = await Timetable.findById(req.params.id)
      .populate({ path: 'class', select: 'name code' })
      .populate({ path: 'section', select: 'name' })
      .populate({ path: 'periods.subject', select: 'name code' })
      .populate({
        path: 'periods.teacher',
        populate: { path: 'user', select: 'name' },
      });

    if (!timetable) {
      return res.status(404).json({
        success: false,
        message: 'Timetable not found',
      });
    }

    if (req.user.role === 'teacher') {
      const teacher = await getLoggedInTeacher(req);
      const own = teacher ? keepOwnPeriods(timetable, teacher._id.toString()) : null;
      if (!own || own.periods.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to view this timetable',
        });
      }
      timetable = own;
    }

    res.status(200).json({
      success: true,
      timetable,
    });
  } catch (error) {
    sendError(res, error, 'Get timetable error');
  }
};

// ============================================
// UPDATE TIMETABLE
// ============================================
export const updateTimetable = async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    if (!timetable) {
      return res.status(404).json({
        success: false,
        message: 'Timetable not found',
      });
    }

    // Validate the timetable as it will look after the update
    const isBeingDeactivated = req.body.isActive === false;
    if (!isBeingDeactivated) {
      const merged = {
        classId: req.body.class ?? timetable.class,
        section: 'section' in req.body ? req.body.section : timetable.section,
        day: req.body.day ?? timetable.day,
        academicYear: req.body.academicYear ?? timetable.academicYear,
        periods: req.body.periods ?? timetable.periods.map((p) => p.toObject()),
      };

      if (!DAYS.includes(merged.day)) {
        return res.status(400).json({ success: false, message: 'Please select a valid day' });
      }

      const periodError = validatePeriods(merged.periods);
      if (periodError) {
        return res.status(400).json({ success: false, message: periodError });
      }

      if (req.body.periods || req.body.class) {
        const assignmentError = await validateTeacherAssignments(merged.classId, merged.periods);
        if (assignmentError) {
          return res.status(400).json({ success: false, message: assignmentError });
        }
      }

      const conflict = await findScheduleConflict({
        ...merged,
        excludeId: timetable._id,
      });
      if (conflict) {
        return res.status(409).json({ success: false, message: conflict });
      }
    }

    const updatedTimetable = await Timetable.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true, runValidators: true }
    );

    res.status(200).json({
      success: true,
      timetable: updatedTimetable,
    });
  } catch (error) {
    sendError(res, error, 'Update timetable error');
  }
};

// ============================================
// DELETE TIMETABLE
// ============================================
export const deleteTimetable = async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    if (!timetable) {
      return res.status(404).json({
        success: false,
        message: 'Timetable not found',
      });
    }

    await Timetable.findByIdAndDelete(req.params.id);

    res.status(200).json({
      success: true,
      message: 'Timetable deleted successfully',
    });
  } catch (error) {
    sendError(res, error, 'Delete timetable error');
  }
};

// ============================================
// GET CLASS TIMETABLE
// ============================================
export const getClassTimetable = async (req, res) => {
  try {
    const { classId } = req.params;

    const classData = await Class.findById(classId);
    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found',
      });
    }

    let timetables = await Timetable.find({
      class: classId,
      isActive: true,
    })
      .populate({ path: 'periods.subject', select: 'name code' })
      .populate({
        path: 'periods.teacher',
        populate: { path: 'user', select: 'name' },
      })
      .sort({ day: 1 });

    // A teacher only sees their own periods of this class
    if (req.user.role === 'teacher') {
      const teacher = await getLoggedInTeacher(req);
      const teacherId = teacher ? teacher._id.toString() : null;
      timetables = teacherId
        ? timetables.map((t) => keepOwnPeriods(t, teacherId))
        : [];
    }

    res.status(200).json({
      success: true,
      timetable: groupByDay(timetables),
    });
  } catch (error) {
    sendError(res, error, 'Get class timetable error');
  }
};

// ============================================
// GET TEACHER TIMETABLE (by teacher id)
// ============================================
export const getTeacherTimetable = async (req, res) => {
  try {
    const { teacherId } = req.params;

    // A teacher may only request their own timetable
    if (req.user.role === 'teacher') {
      const me = await getLoggedInTeacher(req);
      if (!me || me._id.toString() !== teacherId) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to view another teacher\'s timetable',
        });
      }
    }

    const timetables = await Timetable.find({
      'periods.teacher': teacherId,
      isActive: true,
    })
      .populate('class', 'name code')
      .populate('periods.subject', 'name code')
      .sort({ day: 1 });

    const teacherTimetable = {};
    timetables.forEach((timetable) => {
      const day = timetable.day;
      if (!teacherTimetable[day]) {
        teacherTimetable[day] = [];
      }
      timetable.periods
        .filter((p) => p.teacher && p.teacher.toString() === teacherId)
        .forEach((period) => {
          teacherTimetable[day].push({
            ...period.toObject(),
            className: timetable.class.name,
            classCode: timetable.class.code,
          });
        });
    });

    res.status(200).json({
      success: true,
      timetable: teacherTimetable,
    });
  } catch (error) {
    sendError(res, error, 'Get teacher timetable error');
  }
};

// ============================================
// GET MY SCHEDULE (logged-in teacher)
// The teacher is identified ONLY from the auth token, never from the request.
// ============================================
export const getMySchedule = async (req, res) => {
  try {
    const teacher = await getLoggedInTeacher(req);
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher profile not found. Please contact administrator.',
      });
    }

    const teacherId = teacher._id.toString();

    const timetables = await Timetable.find({
      'periods.teacher': teacher._id,
      isActive: true,
    })
      .populate('class', 'name code')
      .populate('section', 'name')
      .populate('periods.subject', 'name code')
      .lean();

    const weekly = {};
    const classIds = new Set();
    const subjectIds = new Set();
    let totalPeriods = 0;

    timetables.forEach((timetable) => {
      timetable.periods
        .filter((p) => idOf(p.teacher) === teacherId)
        .forEach((p) => {
          if (!weekly[timetable.day]) weekly[timetable.day] = [];
          weekly[timetable.day].push({
            periodNumber: p.periodNumber,
            startTime: p.startTime,
            endTime: p.endTime,
            room: p.room || '',
            subject: p.subject
              ? { _id: p.subject._id, name: p.subject.name, code: p.subject.code }
              : null,
            class: timetable.class
              ? { _id: timetable.class._id, name: timetable.class.name, code: timetable.class.code }
              : null,
            section: timetable.section?.name || '',
          });
          if (timetable.class) classIds.add(idOf(timetable.class));
          if (p.subject) subjectIds.add(idOf(p.subject));
          totalPeriods += 1;
        });
    });

    Object.values(weekly).forEach((list) =>
      list.sort(
        (a, b) =>
          toMinutes(a.startTime) - toMinutes(b.startTime) ||
          a.periodNumber - b.periodNumber
      )
    );

    // Classes / subjects the admin has assigned to this teacher (even if the
    // timetable is not configured yet), so the dashboard can tell the two apart.
    const assignedClasses = await Class.find({
      $or: [
        { classTeacher: teacher._id },
        { 'subjects.teacher': teacher._id },
        { _id: { $in: teacher.classes || [] } },
      ],
    }).select('subjects');

    const assignedClassIds = new Set([...classIds]);
    const assignedSubjectIds = new Set([...subjectIds]);
    (teacher.subjects || []).forEach((s) => assignedSubjectIds.add(idOf(s)));
    assignedClasses.forEach((c) => {
      assignedClassIds.add(idOf(c));
      (c.subjects || []).forEach((entry) => {
        if (idOf(entry.teacher) === teacherId && entry.subject) {
          assignedSubjectIds.add(idOf(entry.subject));
        }
      });
    });

    res.status(200).json({
      success: true,
      weekly,
      summary: {
        assignedClasses: assignedClassIds.size,
        assignedSubjects: assignedSubjectIds.size,
        totalPeriodsWeek: totalPeriods,
        hasTimetable: totalPeriods > 0,
        hasAssignments: assignedClassIds.size > 0 || assignedSubjectIds.size > 0,
      },
    });
  } catch (error) {
    sendError(res, error, 'Get my schedule error');
  }
};

// ============================================
// GET MY TIMETABLE (for logged-in student)
// ============================================
export const getMyTimetable = async (req, res) => {
  try {
    const student = await Student.findOne({ user: req.user.id });
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student profile not found',
      });
    }

    const timetables = await Timetable.find({
      class: student.class,
      isActive: true,
    })
      .populate('periods.subject', 'name code')
      .populate({
        path: 'periods.teacher',
        populate: { path: 'user', select: 'name' },
      })
      .sort({ day: 1 });

    res.status(200).json({
      success: true,
      timetable: groupByDay(timetables),
    });
  } catch (error) {
    sendError(res, error, '❌ Get my timetable error');
  }
};
