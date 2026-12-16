import mongoose from 'mongoose';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import Subject from '../models/Subject.js';
import Department from '../models/Department.js';
import { uploadToCloudinary, deleteFromCloudinary } from '../config/cloudinary.js';
import { hasValidImageSignature, hasValidDocumentSignature } from '../config/multer.js';
import {
  str,
  generateUnusablePassword,
  issueInvite,
} from '../utils/teacherHelpers.js';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[\d\s-]{10,15}$/;
export const TEACHER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{1,29}$/;
const TEACHER_STATUSES = ['active', 'inactive', 'on_leave', 'terminated'];
const GENDERS = ['male', 'female', 'other'];
export const DOCUMENT_TYPES = ['cv', 'certificate', 'professional_certification', 'experience_letter', 'other'];
const MAX_DOCUMENTS = 10;

export const isObjectId = (v) =>
  typeof v === 'string' && /^[a-f\d]{24}$/i.test(v) && mongoose.Types.ObjectId.isValid(v);

export const unique = (arr) => [...new Set(arr)];

const parseDate = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

// ============================================
// PAYLOAD PARSING / VALIDATION
// ============================================
export const parseRegistrationBody = (body = {}) => {
  const errors = {};

  const d = {
    name: str(body.name),
    email: str(body.email).toLowerCase(),
    dateOfBirth: str(body.dateOfBirth),
    gender: str(body.gender),
    phone: str(body.phone),
    street: str(body.street),
    city: str(body.city),
    state: str(body.state),
    zipCode: str(body.zipCode),
    country: str(body.country) || 'Pakistan',
    emergencyName: str(body.emergencyName),
    emergencyRelation: str(body.emergencyRelation),
    emergencyPhone: str(body.emergencyPhone),

    qualificationLevel: str(body.qualificationLevel),
    degreeName: str(body.degreeName),
    specialization: str(body.specialization),
    institution: str(body.institution),
    graduationYear: str(body.graduationYear),
    experienceYears: str(body.experienceYears) || '0',
    experienceDetails: str(body.experienceDetails),
    previousInstitution: str(body.previousInstitution),

    teacherId: str(body.teacherId),
    joinDate: str(body.joinDate),
    status: str(body.status) || 'active',
    departmentId: str(body.departmentId),
    designation: str(body.designation),
    salaryAmount: str(body.salaryAmount),
    salaryCurrency: (str(body.salaryCurrency) || 'PKR').toUpperCase(),
    salaryPaymentDate: str(body.salaryPaymentDate),
    bankName: str(body.bankName),
    accountNumber: str(body.accountNumber),
    routingNumber: str(body.routingNumber),

    classTeacherClassId: str(body.classTeacherClassId),
    confirmClassTeacherOverride: str(body.confirmClassTeacherOverride) === 'true',
    replaceExistingAssignments: str(body.replaceExistingAssignments) === 'true',
  };

  // ---- Step 1
  if (d.name.length < 2 || d.name.length > 50) errors.name = 'Name must be 2-50 characters';
  if (!EMAIL_RE.test(d.email)) errors.email = 'A valid email is required';

  const dob = parseDate(d.dateOfBirth);
  if (!dob) errors.dateOfBirth = 'A valid date of birth is required';
  else if (dob > new Date()) errors.dateOfBirth = 'Date of birth cannot be in the future';
  else {
    const eighteen = new Date(dob);
    eighteen.setFullYear(eighteen.getFullYear() + 18);
    if (eighteen > new Date()) errors.dateOfBirth = 'Teacher must be at least 18 years old';
  }
  d.dobParsed = dob;

  if (!GENDERS.includes(d.gender)) errors.gender = 'Invalid gender';
  if (!d.phone) errors.phone = 'Phone number is required';
  else if (!PHONE_RE.test(d.phone)) errors.phone = 'Invalid phone number';
  if (!d.street) errors.street = 'Street address is required';
  if (!d.city) errors.city = 'City is required';
  if (!d.emergencyName) errors.emergencyName = 'Emergency contact name is required';
  if (!d.emergencyRelation) errors.emergencyRelation = 'Relationship is required';
  if (!d.emergencyPhone) errors.emergencyPhone = 'Emergency contact phone is required';
  else if (!PHONE_RE.test(d.emergencyPhone)) errors.emergencyPhone = 'Invalid phone number';

  // ---- Step 2
  if (!d.qualificationLevel) errors.qualificationLevel = 'Highest qualification is required';
  if (!d.specialization) errors.specialization = 'Field of study / specialization is required';
  if (d.graduationYear) {
    const y = Number(d.graduationYear);
    if (!Number.isInteger(y) || y < 1950 || y > new Date().getFullYear()) {
      errors.graduationYear = 'Enter a valid graduation year';
    }
  }
  const expYears = Number(d.experienceYears);
  if (!Number.isFinite(expYears) || expYears < 0 || expYears > 60) {
    errors.experienceYears = 'Experience must be between 0 and 60 years';
  }
  d.experienceYearsParsed = Number.isFinite(expYears) ? expYears : 0;

  // ---- Step 3
  if (!d.teacherId) errors.teacherId = 'Teacher ID is required';
  else if (!TEACHER_ID_RE.test(d.teacherId)) errors.teacherId = 'Teacher ID may only contain letters, numbers and - _ . /';

  let joinDate = d.joinDate ? parseDate(d.joinDate) : new Date();
  if (!joinDate) {
    errors.joinDate = 'Invalid joining date';
    joinDate = new Date();
  }
  d.joinDateParsed = joinDate;

  if (!TEACHER_STATUSES.includes(d.status)) errors.status = 'Invalid employment status';
  if (!d.departmentId) errors.departmentId = 'Department is required';
  else if (!isObjectId(d.departmentId)) errors.departmentId = 'Invalid department';
  if (!d.designation) errors.designation = 'Designation is required';
  else if (d.designation.length > 60) errors.designation = 'Designation is too long';

  if (d.salaryAmount !== '') {
    const amt = Number(d.salaryAmount);
    if (!Number.isFinite(amt) || amt < 0) errors.salaryAmount = 'Salary must be a positive number';
    d.salaryAmountParsed = Number.isFinite(amt) && amt >= 0 ? amt : 0;
  } else {
    d.salaryAmountParsed = 0;
  }
  if (!/^[A-Z]{3}$/.test(d.salaryCurrency)) errors.salaryCurrency = 'Use a 3-letter currency code';
  if (d.salaryPaymentDate) {
    const pd = parseDate(d.salaryPaymentDate);
    if (!pd) errors.salaryPaymentDate = 'Invalid payment date';
    d.salaryPaymentDateParsed = pd;
  }
  if (d.accountNumber && !d.bankName) errors.bankName = 'Bank name is required when an account number is given';

  // ---- Step 4: assignments = JSON [{ classId, subjectId }]
  let pairs = [];
  if (body.assignments) {
    try {
      const parsed = typeof body.assignments === 'string' ? JSON.parse(body.assignments) : body.assignments;
      if (!Array.isArray(parsed)) throw new Error('not an array');
      const seen = new Set();
      for (const p of parsed) {
        const classId = str(p?.classId);
        const subjectId = str(p?.subjectId);
        if (!isObjectId(classId) || !isObjectId(subjectId)) throw new Error('bad id');
        const key = `${classId}:${subjectId}`;
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push({ classId, subjectId });
        }
      }
    } catch {
      errors.assignments = 'Invalid class and subject assignments';
      pairs = [];
    }
  }
  if (pairs.length > 100) errors.assignments = 'Too many assignments in one request';
  d.pairs = pairs;

  if (d.classTeacherClassId && !isObjectId(d.classTeacherClassId)) {
    errors.classTeacherClassId = 'Invalid class selected as class teacher';
  }

  return { errors, data: d };
};

export const buildQualification = (d) => {
  let q = d.qualificationLevel;
  if (d.degreeName) q += ` - ${d.degreeName}`;
  if (d.institution) q += `, ${d.institution}`;
  if (d.graduationYear) q += ` (${d.graduationYear})`;
  return q;
};

export const buildExperienceDetails = (d) => {
  const parts = [];
  if (d.previousInstitution) parts.push(`Previous institution: ${d.previousInstitution}`);
  if (d.experienceDetails) parts.push(d.experienceDetails);
  return parts.join('\n');
};

// ============================================
// ASSIGNMENT RESOLUTION (shared by /check and /register)
// ============================================
export const resolveAssignments = async (data, { excludeTeacherId = '' } = {}) => {
  const { pairs, classTeacherClassId } = data;
  const classIds = unique([...pairs.map((p) => p.classId), ...(classTeacherClassId ? [classTeacherClassId] : [])]);
  const subjectIds = unique(pairs.map((p) => p.subjectId));

  if (classIds.length === 0 && subjectIds.length === 0) {
    return { classIds, subjectIds, conflicts: [], classTeacherConflict: null };
  }

  const [classes, subjects] = await Promise.all([
    Class.find({ _id: { $in: classIds } })
      .populate('subjects.subject', 'name code')
      .populate({ path: 'subjects.teacher', populate: { path: 'user', select: 'name' } })
      .populate({ path: 'classTeacher', populate: { path: 'user', select: 'name' } })
      .lean(),
    Subject.find({ _id: { $in: subjectIds } }).select('name code isActive classes').lean(),
  ]);

  const classMap = new Map(classes.map((c) => [String(c._id), c]));
  const subjectMap = new Map(subjects.map((s) => [String(s._id), s]));

  for (const id of classIds) {
    const c = classMap.get(id);
    if (!c) return { error: { status: 404, field: 'assignments', message: 'A selected class no longer exists' } };
    if ((c.status && c.status !== 'active') || c.isActive === false) {
      return { error: { status: 400, field: 'assignments', message: `Class "${c.name}" is not active` } };
    }
  }
  for (const id of subjectIds) {
    const s = subjectMap.get(id);
    if (!s) return { error: { status: 404, field: 'assignments', message: 'A selected subject no longer exists' } };
    if (s.isActive === false) {
      return { error: { status: 400, field: 'assignments', message: `Subject "${s.name}" is not active` } };
    }
  }

  // A subject may only be assigned in a class that actually offers it.
  // Class.subjects is the source of truth; Subject.classes is accepted as a
  // fallback for older records (the write step below then repairs Class.subjects).
  for (const p of pairs) {
    const c = classMap.get(p.classId);
    const s = subjectMap.get(p.subjectId);
    const inClass = (c.subjects || []).some((e) => String(e.subject?._id || e.subject) === p.subjectId);
    const inSubject = (s.classes || []).map(String).includes(p.classId);
    if (!inClass && !inSubject) {
      return {
        error: {
          status: 400,
          field: 'assignments',
          message: `"${s.name}" is not offered in "${c.name}". Add it to the class first.`,
        },
      };
    }
  }

  const conflicts = [];
  for (const p of pairs) {
    const c = classMap.get(p.classId);
    const entry = (c.subjects || []).find((e) => String(e.subject?._id || e.subject) === p.subjectId);
    const existing = entry?.teacher;
    if (existing && String(existing._id || existing) !== String(excludeTeacherId)) {
      conflicts.push({
        classId: p.classId,
        className: c.name,
        subjectId: p.subjectId,
        subjectName: subjectMap.get(p.subjectId).name,
        currentTeacher: existing.user?.name || 'another teacher',
      });
    }
  }

  let classTeacherConflict = null;
  if (classTeacherClassId) {
    const c = classMap.get(classTeacherClassId);
    if (c.classTeacher && String(c.classTeacher._id || c.classTeacher) !== String(excludeTeacherId)) {
      classTeacherConflict = {
        classId: classTeacherClassId,
        className: c.name,
        currentTeacher: c.classTeacher.user?.name || 'another teacher',
      };
    }
  }

  return { classIds, subjectIds, conflicts, classTeacherConflict };
};

// ============================================
// GET /api/teachers/register/meta
// Suggests the next free Teacher ID.
// ============================================
export const getRegistrationMeta = async (req, res) => {
  try {
    const rows = await Teacher.find({ teacherId: /^TCH-\d+$/ }).select('teacherId').lean();
    const max = rows.reduce((m, r) => Math.max(m, parseInt(r.teacherId.slice(4), 10) || 0), 0);
    res.status(200).json({
      success: true,
      nextTeacherId: `TCH-${String(max + 1).padStart(4, '0')}`,
    });
  } catch (error) {
    console.error('Teacher registration meta error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to load registration details' });
  }
};

// ============================================
// GET /api/teachers/register/check
// ?email=&teacherId=&departmentId=&assignments=<json>&classTeacherClassId=
// ============================================
export const checkTeacherRegistration = async (req, res) => {
  try {
    const email = str(req.query.email).toLowerCase();
    const teacherId = str(req.query.teacherId);
    const departmentId = str(req.query.departmentId);

    // When editing an existing teacher, that teacher's own email / ID / assignments are not conflicts
    const excludeTeacherId = isObjectId(str(req.query.excludeTeacherId)) ? str(req.query.excludeTeacherId) : '';
    let excludeUserId = null;
    if (excludeTeacherId) {
      const self = await Teacher.findById(excludeTeacherId).select('user').lean();
      excludeUserId = self?.user || null;
    }

    if (email) {
      if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, field: 'email', message: 'A valid email is required' });
      }
      if (await User.exists({ email, ...(excludeUserId ? { _id: { $ne: excludeUserId } } : {}) })) {
        return res.status(409).json({ success: false, field: 'email', message: `Email "${email}" is already registered` });
      }
    }

    if (teacherId) {
      if (!TEACHER_ID_RE.test(teacherId)) {
        return res.status(400).json({ success: false, field: 'teacherId', message: 'Invalid Teacher ID format' });
      }
      if (await Teacher.exists({ teacherId, ...(excludeTeacherId ? { _id: { $ne: excludeTeacherId } } : {}) })) {
        return res.status(409).json({ success: false, field: 'teacherId', message: `Teacher ID "${teacherId}" already exists` });
      }
    }

    if (departmentId) {
      if (!isObjectId(departmentId)) {
        return res.status(400).json({ success: false, field: 'departmentId', message: 'Invalid department' });
      }
      const dept = await Department.findById(departmentId).select('isActive').lean();
      if (!dept || dept.isActive === false) {
        return res.status(404).json({ success: false, field: 'departmentId', message: 'Department not found or inactive' });
      }
    }

    let conflicts = [];
    let classTeacherConflict = null;
    if (req.query.assignments || req.query.classTeacherClassId) {
      const { errors, data } = parseRegistrationBody({
        assignments: req.query.assignments,
        classTeacherClassId: req.query.classTeacherClassId,
      });
      if (errors.assignments || errors.classTeacherClassId) {
        return res.status(400).json({
          success: false,
          field: 'assignments',
          message: errors.assignments || errors.classTeacherClassId,
        });
      }
      const resolved = await resolveAssignments(data, { excludeTeacherId });
      if (resolved.error) {
        return res.status(resolved.error.status).json({
          success: false,
          field: resolved.error.field,
          message: resolved.error.message,
        });
      }
      conflicts = resolved.conflicts;
      classTeacherConflict = resolved.classTeacherConflict;
    }

    res.status(200).json({ success: true, available: true, conflicts, classTeacherConflict });
  } catch (error) {
    console.error('Teacher registration check error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to verify registration details' });
  }
};

// ============================================
// POST /api/teachers/register   (multipart/form-data, `avatar` file required)
// ============================================
export const registerTeacher = async (req, res) => {
  // Everything we create/modify is journaled so a failure can be undone.
  const journal = {
    userId: null,
    teacherId: null,
    avatarPublicId: null,
    classes: [], // { id, subjects, classTeacher }
    subjects: [], // { id, classesAdded }
    departmentId: null,
  };

  const rollback = async () => {
    try {
      for (const snap of journal.classes) {
        const update = { $set: { subjects: snap.subjects } };
        if (snap.classTeacher) update.$set.classTeacher = snap.classTeacher;
        else update.$unset = { classTeacher: '' };
        await Class.updateOne({ _id: snap.id }, update);
      }
      for (const snap of journal.subjects) {
        const pull = { teachers: journal.teacherId };
        if (snap.classesAdded.length) pull.classes = { $in: snap.classesAdded };
        await Subject.updateOne({ _id: snap.id }, { $pull: pull });
      }
      if (journal.departmentId && journal.teacherId) {
        await Department.updateOne({ _id: journal.departmentId }, { $pull: { teachers: journal.teacherId } });
      }
      if (journal.teacherId) await Teacher.findByIdAndDelete(journal.teacherId);
      if (journal.userId) await User.findByIdAndDelete(journal.userId);
      if (journal.avatarPublicId) await deleteFromCloudinary(journal.avatarPublicId);
    } catch (cleanupError) {
      console.error('Teacher registration rollback failed:', cleanupError.message);
    }
  };

  try {
    const { errors, data } = parseRegistrationBody(req.body || {});

    if (!req.file) {
      errors.avatar = 'A teacher profile photo is required';
    } else if (!hasValidImageSignature(req.file.buffer)) {
      errors.avatar = 'The uploaded file is not a valid JPG, PNG or WEBP image';
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Please correct the highlighted fields',
        errors,
      });
    }

    // Uniqueness
    if (await User.exists({ email: data.email })) {
      return res.status(409).json({
        success: false,
        message: `Email "${data.email}" is already registered`,
        errors: { email: 'This email is already registered' },
      });
    }
    if (await Teacher.exists({ teacherId: data.teacherId })) {
      return res.status(409).json({
        success: false,
        message: `Teacher ID "${data.teacherId}" already exists`,
        errors: { teacherId: 'This Teacher ID already exists' },
      });
    }

    // Department (stored by name on Teacher for compatibility; id validated here)
    const department = await Department.findById(data.departmentId);
    if (!department || department.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Selected department was not found',
        errors: { departmentId: 'Department not found' },
      });
    }

    // Assignments
    const resolved = await resolveAssignments(data);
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

    // 1. Photo -> Cloudinary
    let photo;
    try {
      photo = await uploadToCloudinary(req.file, 'avatars');
    } catch (uploadError) {
      console.error('Teacher photo upload failed:', uploadError.message);
      return res.status(502).json({
        success: false,
        message: 'Photo upload failed. Please try again.',
        errors: { avatar: 'Photo upload failed' },
      });
    }
    journal.avatarPublicId = photo.publicId;

    // 2. User account. The password is random and never leaves the server;
    //    the teacher sets their own through the emailed invitation.
    const userActive = data.status !== 'terminated' && data.status !== 'inactive';
    const user = await User.create({
      name: data.name,
      email: data.email,
      password: generateUnusablePassword(),
      role: 'teacher',
      phone: data.phone,
      address: {
        street: data.street,
        city: data.city,
        state: data.state,
        zipCode: data.zipCode,
        country: data.country,
      },
      avatar: photo.url,
      avatarPublicId: photo.publicId,
      isActive: userActive,
      isVerified: true,
    });
    journal.userId = user._id;

    // 3. Teacher record
    const classIds = resolved.classIds;
    const subjectIds = resolved.subjectIds;

    const teacher = await Teacher.create({
      user: user._id,
      teacherId: data.teacherId,
      qualification: buildQualification(data),
      specialization: data.specialization,
      experience: {
        years: data.experienceYearsParsed,
        details: buildExperienceDetails(data),
      },
      dateOfBirth: data.dobParsed,
      gender: data.gender,
      phone: data.phone,
      address: {
        street: data.street,
        city: data.city,
        state: data.state,
        zipCode: data.zipCode,
        country: data.country,
      },
      joinDate: data.joinDateParsed,
      department: department.name,
      designation: data.designation,
      classes: classIds,
      subjects: subjectIds,
      salary: {
        amount: data.salaryAmountParsed,
        currency: data.salaryCurrency,
        ...(data.salaryPaymentDateParsed ? { paymentDate: data.salaryPaymentDateParsed } : {}),
      },
      bankInfo: {
        bankName: data.bankName,
        accountNumber: data.accountNumber,
        routingNumber: data.routingNumber,
      },
      emergencyContact: {
        name: data.emergencyName,
        relation: data.emergencyRelation,
        phone: data.emergencyPhone,
      },
      status: data.status,
      isActive: userActive,
    });
    journal.teacherId = teacher._id;

    // 4. Keep Class / Subject / Department relationships consistent
    for (const classId of classIds) {
      const cls = await Class.findById(classId);
      journal.classes.push({
        id: cls._id,
        subjects: cls.subjects.map((s) => s.toObject()),
        classTeacher: cls.classTeacher || null,
      });
      for (const p of data.pairs.filter((x) => x.classId === classId)) {
        const entry = cls.subjects.find((e) => String(e.subject) === p.subjectId);
        if (entry) entry.teacher = teacher._id;
        else cls.subjects.push({ subject: p.subjectId, teacher: teacher._id });
      }
      if (data.classTeacherClassId === classId) cls.classTeacher = teacher._id;
      await cls.save();
    }

    for (const subjectId of subjectIds) {
      const subj = await Subject.findById(subjectId).select('classes').lean();
      const existingClasses = new Set((subj?.classes || []).map(String));
      const classesForSubject = unique(data.pairs.filter((p) => p.subjectId === subjectId).map((p) => p.classId));
      journal.subjects.push({
        id: subjectId,
        classesAdded: classesForSubject.filter((c) => !existingClasses.has(c)),
      });
      await Subject.updateOne(
        { _id: subjectId },
        { $addToSet: { teachers: teacher._id, classes: { $each: classesForSubject } } }
      );
    }

    await Department.updateOne({ _id: department._id }, { $addToSet: { teachers: teacher._id } });
    journal.departmentId = department._id;

    // 5. Invitation email (non-fatal; admin can resend)
    const { emailSent } = await issueInvite(user, { teacherId: teacher.teacherId });

    const populated = await Teacher.findById(teacher._id)
      .select('-salary -bankInfo -documents')
      .populate('user', 'name email avatar')
      .populate('classes', 'name code')
      .populate('subjects', 'name code');

    res.status(201).json({
      success: true,
      message: 'Teacher account created successfully',
      teacher: populated,
      emailSent,
    });
  } catch (error) {
    console.error('Register teacher error:', error.message);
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
    res.status(500).json({ success: false, message: 'Failed to create teacher. No data was saved.' });
  }
};

// ============================================
// POST /api/teachers/:id/documents   (multipart: `document` + docType [+ name])
// One file per request (Vercel body-size limit).
// ============================================
export const uploadTeacherDocument = async (req, res) => {
  let uploaded = null;
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid teacher id' });
    }
    const teacher = await Teacher.findById(id);
    if (!teacher) {
      return res.status(404).json({ success: false, message: 'Teacher not found' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No document was uploaded' });
    }
    if (!hasValidDocumentSignature(req.file.buffer, req.file.mimetype)) {
      return res.status(400).json({ success: false, message: 'The file content does not match its type' });
    }

    const docType = DOCUMENT_TYPES.includes(str(req.body?.docType)) ? str(req.body.docType) : 'other';
    if ((teacher.documents || []).length >= MAX_DOCUMENTS) {
      return res.status(400).json({ success: false, message: `A teacher can have at most ${MAX_DOCUMENTS} documents` });
    }
    const name = (str(req.body?.name) || req.file.originalname || 'Document').slice(0, 120);

    try {
      uploaded = await uploadToCloudinary(req.file, 'teacher-documents');
    } catch (uploadError) {
      console.error('Teacher document upload failed:', uploadError.message);
      return res.status(502).json({ success: false, message: 'Document upload failed. Please try again.' });
    }

    teacher.documents.push({
      name,
      url: uploaded.url,
      publicId: uploaded.publicId,
      type: docType,
      uploadDate: new Date(),
    });
    await teacher.save();

    const saved = teacher.documents[teacher.documents.length - 1];
    res.status(201).json({
      success: true,
      message: 'Document uploaded',
      document: { _id: saved._id, name: saved.name, url: saved.url, type: saved.type, uploadDate: saved.uploadDate },
    });
  } catch (error) {
    console.error('Teacher document error:', error.message);
    if (uploaded?.publicId) {
      try {
        await deleteFromCloudinary(uploaded.publicId, uploaded.resourceType || 'image');
      } catch (cleanupError) {
        console.error('Document cleanup failed:', cleanupError.message);
      }
    }
    res.status(500).json({ success: false, message: 'Failed to save document' });
  }
};

// ============================================
// POST /api/teachers/:id/resend-invite
// ============================================
export const resendTeacherInvite = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid teacher id' });
    }
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) {
      return res.status(404).json({ success: false, message: 'Teacher not found' });
    }
    const user = await User.findById(teacher.user);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Teacher account not found' });
    }
    const { emailSent } = await issueInvite(user, { teacherId: teacher.teacherId });
    res.status(emailSent ? 200 : 502).json({
      success: emailSent,
      emailSent,
      message: emailSent ? 'Invitation email sent' : 'Invitation email could not be sent. Please try again later.',
    });
  } catch (error) {
    console.error('Resend teacher invite error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to resend invitation' });
  }
};
