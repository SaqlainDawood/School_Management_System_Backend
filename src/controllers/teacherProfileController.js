import mongoose from 'mongoose';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import Subject from '../models/Subject.js';
import Department from '../models/Department.js';
import { uploadToCloudinary, deleteFromCloudinary } from '../config/cloudinary.js';
import { hasValidImageSignature } from '../config/multer.js';
import { str } from '../utils/teacherHelpers.js';
import {
  parseRegistrationBody,
  resolveAssignments,
  buildQualification,
  buildExperienceDetails,
  isObjectId,
  unique,
} from './teacherRegistrationController.js';

const DEFAULT_AVATAR = 'default-avatar.png';
const isAdmin = (user) => ['admin', 'superadmin'].includes(user?.role);
const idOf = (v) => (v ? String(v._id || v) : '');
const toDateInput = (d) => (d ? new Date(d).toISOString().split('T')[0] : '');

// ============================================
// Parsing helpers: the Teacher model stores qualification and experience
// notes as combined strings, so they are split back into form fields here.
// ============================================
const QUAL_RE = /^(.*?)(?: - (.*?))?(?:, (.*?))?(?: \((\d{4})\))?$/;

export const parseQualification = (value = '') => {
  const m = QUAL_RE.exec(String(value).trim());
  if (!m) return { level: String(value), degree: '', institution: '', year: '' };
  return { level: m[1] || '', degree: m[2] || '', institution: m[3] || '', year: m[4] || '' };
};

export const parseExperienceDetails = (value = '') => {
  const lines = String(value || '').split('\n');
  let previousInstitution = '';
  const rest = [];
  lines.forEach((line) => {
    const m = /^Previous institution:\s*(.*)$/.exec(line);
    if (m && !previousInstitution) previousInstitution = m[1];
    else rest.push(line);
  });
  return { previousInstitution, notes: rest.join('\n').trim() };
};

// ============================================
// Assignments, derived from the real Class documents
// (Class.subjects[].teacher is the source of truth).
// ============================================
const loadAssignments = async (teacher) => {
  const tid = teacher._id;
  const classes = await Class.find({
    $or: [{ classTeacher: tid }, { 'subjects.teacher': tid }, { _id: { $in: teacher.classes || [] } }],
  })
    .select('name code academicYear classTeacher subjects status')
    .populate('subjects.subject', 'name code')
    .sort({ name: 1 })
    .lean();

  return classes.map((c) => ({
    classId: String(c._id),
    className: c.name,
    classCode: c.code,
    academicYear: c.academicYear,
    isClassTeacher: idOf(c.classTeacher) === String(tid),
    subjects: (c.subjects || [])
      .filter((e) => idOf(e.teacher) === String(tid) && e.subject)
      .map((e) => ({
        subjectId: String(e.subject._id),
        name: e.subject.name,
        code: e.subject.code,
        periodsPerWeek: e.period?.perWeek ?? null,
      })),
  }));
};

const buildPrefill = async (teacher, user, assignments) => {
  const q = parseQualification(teacher.qualification);
  const exp = parseExperienceDetails(teacher.experience?.details);
  const dept = teacher.department
    ? await Department.findOne({ name: teacher.department }).select('_id').lean()
    : null;
  const ctClass = assignments.find((a) => a.isClassTeacher);

  return {
    name: user.name || '',
    email: user.email || '',
    dateOfBirth: toDateInput(teacher.dateOfBirth),
    gender: teacher.gender || '',
    phone: teacher.phone || user.phone || '',
    street: teacher.address?.street || user.address?.street || '',
    city: teacher.address?.city || user.address?.city || '',
    state: teacher.address?.state || user.address?.state || '',
    zipCode: teacher.address?.zipCode || user.address?.zipCode || '',
    country: teacher.address?.country || user.address?.country || 'Pakistan',
    emergencyName: teacher.emergencyContact?.name || '',
    emergencyRelation: teacher.emergencyContact?.relation || '',
    emergencyPhone: teacher.emergencyContact?.phone || '',
    qualificationLevel: q.level,
    degreeName: q.degree,
    specialization: teacher.specialization || '',
    institution: q.institution,
    graduationYear: q.year,
    experienceYears: String(teacher.experience?.years ?? 0),
    experienceDetails: exp.notes,
    previousInstitution: exp.previousInstitution,
    teacherId: teacher.teacherId,
    joinDate: toDateInput(teacher.joinDate),
    status: teacher.status || 'active',
    departmentId: dept ? String(dept._id) : '',
    designation: teacher.designation || '',
    salaryAmount: teacher.salary?.amount != null ? String(teacher.salary.amount) : '',
    salaryCurrency: teacher.salary?.currency || 'PKR',
    salaryPaymentDate: toDateInput(teacher.salary?.paymentDate),
    bankName: teacher.bankInfo?.bankName || '',
    accountNumber: teacher.bankInfo?.accountNumber || '',
    routingNumber: teacher.bankInfo?.routingNumber || '',
    classTeacherClassId: ctClass ? ctClass.classId : '',
    assignments: assignments.flatMap((a) =>
      a.subjects.map((s) => ({ classId: a.classId, subjectId: s.subjectId }))
    ),
  };
};

const publicDocuments = (docs = []) =>
  docs.map((d) => ({
    _id: d._id,
    name: d.name,
    url: d.url,
    type: d.type,
    uploadDate: d.uploadDate,
  }));

// ============================================
// GET /api/teachers/assignment-options
// Class-specific subject lists for the create / edit wizards.
// ============================================
export const getAssignmentOptions = async (req, res) => {
  try {
    const classes = await Class.find({ status: { $ne: 'archived' }, isActive: { $ne: false } })
      .select('name code academicYear classTeacher subjects')
      .populate('subjects.subject', 'name code isActive')
      .populate({ path: 'subjects.teacher', select: 'teacherId', populate: { path: 'user', select: 'name' } })
      .populate({ path: 'classTeacher', select: 'teacherId', populate: { path: 'user', select: 'name' } })
      .sort({ name: 1 })
      .lean();

    // Subjects linked only through Subject.classes (legacy / inconsistent data)
    const subjectsByClass = new Map();
    const subjects = await Subject.find({ isActive: { $ne: false }, 'classes.0': { $exists: true } })
      .select('name code classes')
      .lean();
    subjects.forEach((s) => {
      (s.classes || []).forEach((cid) => {
        const key = String(cid);
        if (!subjectsByClass.has(key)) subjectsByClass.set(key, []);
        subjectsByClass.get(key).push(s);
      });
    });

    const out = classes.map((c) => {
      const seen = new Set();
      const list = [];
      (c.subjects || []).forEach((e) => {
        if (!e.subject || e.subject.isActive === false) return;
        const sid = String(e.subject._id);
        if (seen.has(sid)) return;
        seen.add(sid);
        list.push({
          _id: sid,
          name: e.subject.name,
          code: e.subject.code,
          teacherId: e.teacher ? String(e.teacher._id) : null,
          teacherName: e.teacher?.user?.name || null,
          source: 'class',
        });
      });
      (subjectsByClass.get(String(c._id)) || []).forEach((s) => {
        const sid = String(s._id);
        if (seen.has(sid)) return;
        seen.add(sid);
        list.push({ _id: sid, name: s.name, code: s.code, teacherId: null, teacherName: null, source: 'subject' });
      });
      return {
        _id: String(c._id),
        name: c.name,
        code: c.code,
        academicYear: c.academicYear,
        classTeacherId: c.classTeacher ? String(c.classTeacher._id) : null,
        classTeacherName: c.classTeacher?.user?.name || null,
        subjects: list,
      };
    });

    res.status(200).json({ success: true, classes: out });
  } catch (error) {
    console.error('Assignment options error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to load class subjects' });
  }
};

// ============================================
// GET /api/teachers/:id/profile
// ============================================
export const getTeacherProfile = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid teacher id' });
    }
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) return res.status(404).json({ success: false, message: 'Teacher not found' });

    const admin = isAdmin(req.user);
    const isSelf = String(teacher.user) === String(req.user.id);
    if (req.user.role === 'teacher' && !isSelf) {
      return res.status(403).json({ success: false, message: 'You can only view your own profile' });
    }

    const user = await User.findById(teacher.user).select('name email avatar phone address isActive');
    const assignments = await loadAssignments(teacher);
    const q = parseQualification(teacher.qualification);
    const exp = parseExperienceDetails(teacher.experience?.details);

    const profile = {
      _id: teacher._id,
      teacherId: teacher.teacherId,
      name: user?.name || '',
      email: user?.email || '',
      avatar: user?.avatar && user.avatar !== DEFAULT_AVATAR ? user.avatar : '',
      phone: teacher.phone || user?.phone || '',
      gender: teacher.gender,
      dateOfBirth: teacher.dateOfBirth,
      address: {
        street: teacher.address?.street || user?.address?.street || '',
        city: teacher.address?.city || user?.address?.city || '',
        state: teacher.address?.state || user?.address?.state || '',
        zipCode: teacher.address?.zipCode || user?.address?.zipCode || '',
        country: teacher.address?.country || user?.address?.country || '',
      },
      emergencyContact: {
        name: teacher.emergencyContact?.name || '',
        relation: teacher.emergencyContact?.relation || '',
        phone: teacher.emergencyContact?.phone || '',
      },
      qualification: {
        raw: teacher.qualification,
        level: q.level,
        degree: q.degree,
        institution: q.institution,
        graduationYear: q.year,
      },
      specialization: teacher.specialization,
      experience: {
        years: teacher.experience?.years ?? 0,
        previousInstitution: exp.previousInstitution,
        details: exp.notes,
      },
      joinDate: teacher.joinDate,
      department: teacher.department,
      designation: teacher.designation,
      status: teacher.status,
      isActive: teacher.isActive,
    };

    if (admin) {
      profile.documents = publicDocuments(teacher.documents);
      profile.salary = {
        amount: teacher.salary?.amount ?? 0,
        currency: teacher.salary?.currency || 'PKR',
        paymentDate: teacher.salary?.paymentDate || null,
      };
      profile.bankInfo = {
        bankName: teacher.bankInfo?.bankName || '',
        accountNumber: teacher.bankInfo?.accountNumber || '',
        routingNumber: teacher.bankInfo?.routingNumber || '',
      };
    }

    const response = {
      success: true,
      teacher: profile,
      assignments,
      summary: {
        totalClasses: assignments.length,
        totalSubjects: unique(assignments.flatMap((a) => a.subjects.map((s) => s.subjectId))).length,
        experienceYears: profile.experience.years,
        status: profile.status,
      },
      permissions: { canViewSensitive: admin, canEdit: admin },
    };
    if (admin && String(req.query.prefill) === 'true') {
      response.prefill = await buildPrefill(teacher, user, assignments);
    }
    res.status(200).json(response);
  } catch (error) {
    console.error('Get teacher profile error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to load teacher profile' });
  }
};

// ============================================
// Relationship helpers for updates
// ============================================
const syncSubjectTeacherLink = async (teacherId, subjectId) => {
  const stillTeaches = await Class.exists({
    subjects: { $elemMatch: { subject: subjectId, teacher: teacherId } },
  });
  if (stillTeaches) {
    await Subject.updateOne({ _id: subjectId }, { $addToSet: { teachers: teacherId } });
  } else {
    await Subject.updateOne({ _id: subjectId }, { $pull: { teachers: teacherId } });
  }
};

const recomputeTeacherLinks = async (teacherId) => {
  const classes = await Class.find({
    $or: [{ classTeacher: teacherId }, { 'subjects.teacher': teacherId }],
  })
    .select('subjects')
    .lean();
  const classIds = classes.map((c) => c._id);
  const subjectIds = unique(
    classes.flatMap((c) =>
      (c.subjects || []).filter((e) => idOf(e.teacher) === String(teacherId)).map((e) => String(e.subject))
    )
  );
  await Teacher.updateOne({ _id: teacherId }, { $set: { classes: classIds, subjects: subjectIds } });
};

// ============================================
// PUT /api/teachers/:id/full   (multipart: optional `avatar`)
// Updates the existing Teacher + User. Never creates accounts, never touches
// the password and never sends an invitation.
// ============================================
export const updateTeacherFull = async (req, res) => {
  const journal = {
    user: null,
    teacher: null,
    classes: [],
    subjects: [],
    departments: [],
    newPhotoId: null,
  };
  let oldPhotoId = null;

  const rollback = async () => {
    try {
      for (const snap of journal.classes) {
        const update = { $set: { subjects: snap.subjects } };
        if (snap.classTeacher) update.$set.classTeacher = snap.classTeacher;
        else update.$unset = { classTeacher: '' };
        await Class.updateOne({ _id: snap.id }, update);
      }
      for (const snap of journal.subjects) {
        await Subject.updateOne({ _id: snap.id }, { $set: { teachers: snap.teachers, classes: snap.classes } });
      }
      for (const snap of journal.departments) {
        await Department.updateOne({ _id: snap.id }, { $set: { teachers: snap.teachers } });
      }
      if (journal.teacher) await Teacher.replaceOne({ _id: journal.teacher._id }, journal.teacher);
      if (journal.user) {
        await User.updateOne({ _id: journal.user._id }, { $set: journal.user.fields });
      }
      if (journal.newPhotoId) await deleteFromCloudinary(journal.newPhotoId);
    } catch (cleanupError) {
      console.error('Teacher update rollback failed:', cleanupError.message);
    }
  };

  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid teacher id' });
    }
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) return res.status(404).json({ success: false, message: 'Teacher not found' });
    const user = await User.findById(teacher.user);
    if (!user) return res.status(404).json({ success: false, message: 'Teacher account not found' });

    const currentAssignments = await loadAssignments(teacher);
    const prefill = await buildPrefill(teacher, user, currentAssignments);

    const assignmentsProvided = Object.prototype.hasOwnProperty.call(req.body || {}, 'assignments');
    // Fields not sent keep their stored values (e.g. salary / bank when unrelated fields change)
    const merged = { ...prefill, ...(req.body || {}) };
    if (!assignmentsProvided) delete merged.assignments;

    const { errors, data } = parseRegistrationBody(merged);

    if (req.file && !hasValidImageSignature(req.file.buffer)) {
      errors.avatar = 'The uploaded file is not a valid JPG, PNG or WEBP image';
    }
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ success: false, message: 'Please correct the highlighted fields', errors });
    }

    // Uniqueness, excluding this teacher
    if (await User.exists({ email: data.email, _id: { $ne: user._id } })) {
      return res.status(409).json({
        success: false,
        message: `Email "${data.email}" is already registered`,
        errors: { email: 'This email is already registered' },
      });
    }
    if (await Teacher.exists({ teacherId: data.teacherId, _id: { $ne: teacher._id } })) {
      return res.status(409).json({
        success: false,
        message: `Teacher ID "${data.teacherId}" already exists`,
        errors: { teacherId: 'This Teacher ID already exists' },
      });
    }

    const department = await Department.findById(data.departmentId);
    if (!department || department.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Selected department was not found',
        errors: { departmentId: 'Department not found' },
      });
    }

    // Assignments
    let resolved = null;
    if (assignmentsProvided) {
      resolved = await resolveAssignments(data, { excludeTeacherId: String(teacher._id) });
      if (resolved.error) {
        return res.status(resolved.error.status).json({
          success: false,
          message: resolved.error.message,
          errors: { [resolved.error.field]: resolved.error.message },
        });
      }
      if (resolved.conflicts.length > 0 && !data.replaceExistingAssignments) {
        return res.status(409).json({
          success: false,
          code: 'ASSIGNMENT_CONFLICT',
          message: 'Some class-subject pairs already have a teacher. Confirm replacement to continue.',
          conflicts: resolved.conflicts,
          errors: { assignments: 'Some class-subject pairs already have a teacher' },
        });
      }
      if (resolved.classTeacherConflict && !data.confirmClassTeacherOverride) {
        return res.status(409).json({
          success: false,
          code: 'CLASS_TEACHER_CONFLICT',
          message: `${resolved.classTeacherConflict.className} already has a class teacher. Confirm replacement to continue.`,
          classTeacherConflict: resolved.classTeacherConflict,
          errors: { classTeacherClassId: 'This class already has a class teacher' },
        });
      }
    }

    // ---- Snapshots for rollback
    journal.teacher = teacher.toObject();
    journal.user = {
      _id: user._id,
      fields: {
        name: user.name,
        email: user.email,
        phone: user.phone,
        address: user.address ? { ...user.address.toObject?.() } : undefined,
        avatar: user.avatar,
        avatarPublicId: user.avatarPublicId,
        isActive: user.isActive,
      },
    };

    // ---- Photo
    let newAvatar = null;
    if (req.file) {
      try {
        newAvatar = await uploadToCloudinary(req.file, 'avatars');
      } catch (uploadError) {
        console.error('Teacher photo upload failed:', uploadError.message);
        return res.status(502).json({
          success: false,
          message: 'Photo upload failed. Please try again.',
          errors: { avatar: 'Photo upload failed' },
        });
      }
      journal.newPhotoId = newAvatar.publicId;
      oldPhotoId = user.avatarPublicId || null;
    } else if (str(req.body?.removeAvatar) === 'true') {
      oldPhotoId = user.avatarPublicId || null;
    }

    // ---- User
    const active = data.status !== 'terminated' && data.status !== 'inactive';
    user.name = data.name;
    user.email = data.email;
    user.phone = data.phone;
    user.address = {
      street: data.street,
      city: data.city,
      state: data.state,
      zipCode: data.zipCode,
      country: data.country,
    };
    user.isActive = active;
    if (newAvatar) {
      user.avatar = newAvatar.url;
      user.avatarPublicId = newAvatar.publicId;
    } else if (str(req.body?.removeAvatar) === 'true') {
      user.avatar = DEFAULT_AVATAR;
      user.avatarPublicId = '';
    }
    await user.save({ validateBeforeSave: true });

    // ---- Teacher
    const previousDepartmentName = teacher.department;
    teacher.teacherId = data.teacherId;
    teacher.qualification = buildQualification(data);
    teacher.specialization = data.specialization;
    teacher.experience = { years: data.experienceYearsParsed, details: buildExperienceDetails(data) };
    teacher.dateOfBirth = data.dobParsed;
    teacher.gender = data.gender;
    teacher.phone = data.phone;
    teacher.address = {
      street: data.street,
      city: data.city,
      state: data.state,
      zipCode: data.zipCode,
      country: data.country,
    };
    teacher.joinDate = data.joinDateParsed;
    teacher.department = department.name;
    teacher.designation = data.designation;
    teacher.salary = {
      amount: data.salaryAmountParsed,
      currency: data.salaryCurrency,
      ...(data.salaryPaymentDateParsed
        ? { paymentDate: data.salaryPaymentDateParsed }
        : teacher.salary?.paymentDate
        ? { paymentDate: teacher.salary.paymentDate }
        : {}),
    };
    teacher.bankInfo = {
      bankName: data.bankName,
      accountNumber: data.accountNumber,
      routingNumber: data.routingNumber,
    };
    teacher.emergencyContact = {
      name: data.emergencyName,
      relation: data.emergencyRelation,
      phone: data.emergencyPhone,
    };
    teacher.status = data.status;
    teacher.isActive = active;
    await teacher.save();

    // ---- Department membership
    if (previousDepartmentName !== department.name) {
      const old = await Department.findOne({ name: previousDepartmentName });
      if (old) {
        journal.departments.push({ id: old._id, teachers: old.teachers.map(String) });
        await Department.updateOne({ _id: old._id }, { $pull: { teachers: teacher._id } });
      }
    }
    journal.departments.push({ id: department._id, teachers: (department.teachers || []).map(String) });
    await Department.updateOne({ _id: department._id }, { $addToSet: { teachers: teacher._id } });

    // ---- Academic assignments
    const displacedTeacherIds = new Set();
    let assignmentSummary = null;
    if (assignmentsProvided) {
      const desiredKeys = new Set(data.pairs.map((p) => `${p.classId}:${p.subjectId}`));
      const currentPairs = currentAssignments.flatMap((a) =>
        a.subjects.map((s) => ({ classId: a.classId, subjectId: s.subjectId }))
      );
      const currentKeys = new Set(currentPairs.map((p) => `${p.classId}:${p.subjectId}`));
      const toRemove = currentPairs.filter((p) => !desiredKeys.has(`${p.classId}:${p.subjectId}`));
      const toAdd = data.pairs.filter((p) => !currentKeys.has(`${p.classId}:${p.subjectId}`));

      const desiredClassTeacher = data.classTeacherClassId || '';
      const previousClassTeacherOf = currentAssignments.filter((a) => a.isClassTeacher).map((a) => a.classId);

      const affectedClassIds = unique([
        ...toRemove.map((p) => p.classId),
        ...toAdd.map((p) => p.classId),
        ...previousClassTeacherOf,
        ...(desiredClassTeacher ? [desiredClassTeacher] : []),
      ]);
      const affectedSubjectIds = unique([...toRemove.map((p) => p.subjectId), ...toAdd.map((p) => p.subjectId)]);

      for (const sid of affectedSubjectIds) {
        const subj = await Subject.findById(sid).select('teachers classes').lean();
        if (subj) {
          journal.subjects.push({
            id: sid,
            teachers: (subj.teachers || []).map(String),
            classes: (subj.classes || []).map(String),
          });
        }
      }

      for (const classId of affectedClassIds) {
        const cls = await Class.findById(classId);
        if (!cls) continue;
        journal.classes.push({
          id: cls._id,
          subjects: cls.subjects.map((s) => s.toObject()),
          classTeacher: cls.classTeacher || null,
        });

        toRemove
          .filter((p) => p.classId === classId)
          .forEach((p) => {
            const entry = cls.subjects.find((e) => String(e.subject) === p.subjectId);
            if (entry && String(entry.teacher) === String(teacher._id)) entry.teacher = null;
          });

        toAdd
          .filter((p) => p.classId === classId)
          .forEach((p) => {
            const entry = cls.subjects.find((e) => String(e.subject) === p.subjectId);
            if (entry) {
              if (entry.teacher && String(entry.teacher) !== String(teacher._id)) {
                displacedTeacherIds.add(String(entry.teacher));
              }
              entry.teacher = teacher._id;
            } else {
              cls.subjects.push({ subject: p.subjectId, teacher: teacher._id });
            }
          });

        if (previousClassTeacherOf.includes(classId) && desiredClassTeacher !== classId) {
          cls.classTeacher = undefined;
        }
        if (desiredClassTeacher === classId) {
          if (cls.classTeacher && String(cls.classTeacher) !== String(teacher._id)) {
            displacedTeacherIds.add(String(cls.classTeacher));
          }
          cls.classTeacher = teacher._id;
        }
        await cls.save();
      }

      // Subject <-> class / teacher links
      for (const p of toAdd) {
        await Subject.updateOne({ _id: p.subjectId }, { $addToSet: { classes: p.classId } });
      }
      for (const sid of affectedSubjectIds) {
        await syncSubjectTeacherLink(teacher._id, sid);
      }

      await recomputeTeacherLinks(teacher._id);
      for (const otherId of displacedTeacherIds) await recomputeTeacherLinks(otherId);

      assignmentSummary = { added: toAdd.length, removed: toRemove.length, replacedTeachers: displacedTeacherIds.size };
    }

    // Old photo is removed only after everything else succeeded
    if (oldPhotoId) {
      try {
        await deleteFromCloudinary(oldPhotoId);
      } catch (e) {
        console.error('Old teacher photo cleanup failed:', e.message);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Teacher updated successfully',
      teacherId: teacher._id,
      assignmentSummary,
    });
  } catch (error) {
    console.error('Update teacher error:', error.message);
    await rollback();

    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0];
      const label = field === 'teacherId' ? 'Teacher ID' : field === 'email' ? 'Email' : field;
      return res.status(409).json({
        success: false,
        message: `${label} already exists`,
        errors: { [field]: `${label} already exists` },
      });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: `Validation failed: ${Object.values(error.errors).map((e) => e.message).join(', ')}`,
      });
    }
    res.status(500).json({ success: false, message: 'Failed to update teacher. Changes were rolled back.' });
  }
};

// ============================================
// DELETE /api/teachers/:id/documents/:docId
// ============================================
export const deleteTeacherDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    if (!isObjectId(id) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(400).json({ success: false, message: 'Invalid id' });
    }
    const teacher = await Teacher.findById(id);
    if (!teacher) return res.status(404).json({ success: false, message: 'Teacher not found' });

    const doc = teacher.documents.id(docId);
    if (!doc) return res.status(404).json({ success: false, message: 'Document not found' });

    const publicId = doc.publicId;
    doc.deleteOne();
    await teacher.save();

    if (publicId) {
      for (const type of ['raw', 'image']) {
        try {
          await deleteFromCloudinary(publicId, type);
        } catch (e) {
          console.error(`Document cloud cleanup (${type}) failed:`, e.message);
        }
      }
    }
    res.status(200).json({ success: true, message: 'Document removed' });
  } catch (error) {
    console.error('Delete teacher document error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to remove document' });
  }
};
