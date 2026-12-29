import Student from '../models/Student.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import Attendance from '../models/Attendance.js';
import Result from '../models/Result.js';
import Fee from '../models/Fee.js';
import Exam from '../models/Exam.js';
import Section from '../models/Section.js';
import { sendWelcomeEmail } from '../utils/emailService.js';
import { uploadToCloudinary, deleteFromCloudinary } from '../config/cloudinary.js';
import { hasValidImageSignature } from '../config/multer.js';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { setupParentAccount } from '../utils/parentAccount.js';
import Parent from '../models/Parent.js';
import { parseBulkIds, runAtomic } from '../utils/bulkDelete.js';

// ============================================
// GET ALL STUDENTS
// ============================================
export const getStudents = async (req, res) => {
  try {
    const { class: classId, section, status, gender, search } = req.query;

    const query = {};
    if (classId) query.class = classId;
    if (section) query.section = section;
    if (status) query.status = status;
    if (gender) query.gender = gender;
    if (search) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const users = await User.find({ role: 'student', $or: [{ name: rx }, { email: rx }] })
        .select('_id')
        .lean();
      query.$or = [{ studentId: rx }, { rollNumber: rx }, { user: { $in: users.map((u) => u._id) } }];
    }

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const total = await Student.countDocuments(query);

    const students = await Student.find(query)
      .populate('user', 'name email avatar')
      .populate('class', 'name code')
      .populate('section', 'name')
      .populate('parent', 'user')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: students.length,
      total,
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      students,
    });
  } catch (error) {
    console.error('Get students error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// CREATE STUDENT - WITH PER-CLASS UNIQUENESS
// ============================================
export const createStudent = async (req, res) => {
  try {
    console.log('📥 Received student data:', req.body);

    const {
      name,
      email,
      studentId,
      rollNumber,
      class: classId,
      section,
      dateOfBirth,
      gender,
      phone,
      address,
      parent,
      status,
      bloodGroup,
      religion,
      nationality,
      emergencyContact,
      fatherName,
      fatherPhone,
      fatherOccupation,
      fatherCnic,
      motherName,
      motherPhone,
    } = req.body;

    // Validate required fields
    const missingFields = [];
    if (!name) missingFields.push('name');
    if (!email) missingFields.push('email');
    if (!studentId) missingFields.push('studentId');
    if (!rollNumber) missingFields.push('rollNumber');
    if (!classId) missingFields.push('class');
    if (!dateOfBirth) missingFields.push('dateOfBirth');
    if (!gender) missingFields.push('gender');
    if (!fatherName) missingFields.push('fatherName');
    if (!fatherPhone) missingFields.push('fatherPhone');

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingFields.join(', ')}`,
      });
    }

    // Validate ObjectId format
    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid class ID format. Please select a valid class.',
      });
    }

    // Check if class exists
    const classData = await Class.findById(classId);
    if (!classData) {
      return res.status(404).json({
        success: false,
        message: 'Class not found with the provided ID',
      });
    }

    // Check if email exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: `Email "${email}" already exists. Please use a different email.`,
      });
    }

    // Check if student ID exists in same class + section
    const existingStudent = await Student.findOne({
      studentId,
      class: classId,
      section: section || '',
    });

    if (existingStudent) {
      return res.status(400).json({
        success: false,
        message: `Student ID "${studentId}" already exists in "${classData.name}" - Section "${section || 'N/A'}". Please use a different ID.`,
      });
    }

    // Check if roll number exists in same class + section
    const existingRoll = await Student.findOne({
      rollNumber,
      class: classId,
      section: section || '',
    });

    if (existingRoll) {
      return res.status(400).json({
        success: false,
        message: `Roll Number "${rollNumber}" already exists in "${classData.name}" - Section "${section || 'N/A'}". Please use a different roll number.`,
      });
    }

    // Create user
    const password = Math.random().toString(36).slice(-8);
    console.log('📝 Creating user with password:', password);

    const user = await User.create({
      name,
      email,
      password,
      role: 'student',
      phone: phone || '',
      address: address || '',
      isActive: true,
      isVerified: true,
    });

    console.log('✅ User created:', user._id);

    // Prepare student data
    const studentData = {
      user: user._id,
      studentId,
      rollNumber,
      class: classId,
      section: section || '',
      dateOfBirth: new Date(dateOfBirth),
      gender,
      phone: phone || '',
      address: address || '',
      parent: parent || null,
      status: status || 'active',
      bloodGroup: bloodGroup || '',
      religion: religion || '',
      nationality: nationality || '',
      emergencyContact: emergencyContact || { name: '', relation: '', phone: '' },
      enrollmentDate: new Date(),
      fatherName: fatherName || '',
      fatherPhone: fatherPhone || '',
      fatherOccupation: fatherOccupation || '',
      fatherCnic: fatherCnic || '',
      motherName: motherName || '',
      motherPhone: motherPhone || '',
    };

    const student = await Student.create(studentData);

    console.log('✅ Student created:', student._id);

    // Add student to class
    await Class.findByIdAndUpdate(classId, {
      $push: { students: student._id },
    });

    // Send welcome email — log result so we can see failures
    let emailSent = false;
    let emailErrorMsg = null;
    try {
      await sendWelcomeEmail(user, password);
      emailSent = true;
      console.log('✅ Welcome email sent to student:', user.email);
    } catch (emailError) {
      console.error('❌ Welcome email failed for student:', emailError.message);
      emailErrorMsg = emailError.message;
    }

    res.status(201).json({
      success: true,
      message: 'Student created successfully',
      student,
      temporaryPassword: password,
      emailSent,
      emailError: emailSent ? undefined : emailErrorMsg,
    });
  } catch (error) {
    console.error('❌ Create student error:', error);

    if (error.name === 'CastError') {
      return res.status(400).json({
        success: false,
        message: 'Invalid data format. Please check the class ID.',
      });
    }

    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern)[0];
      let message = '';
      if (field === 'studentId') {
        message = `Student ID "${req.body.studentId}" already exists in this class and section.`;
      } else if (field === 'rollNumber') {
        message = `Roll Number "${req.body.rollNumber}" already exists in this class and section.`;
      } else {
        message = `Duplicate entry for ${field}. Please use different value.`;
      }
      return res.status(400).json({ success: false, message });
    }

    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map((err) => err.message);
      return res.status(400).json({
        success: false,
        message: `Validation failed: ${messages.join(', ')}`,
      });
    }

    res.status(500).json({
      success: false,
      message: error.message || 'Failed to create student',
    });
  }
};


// ============================================
// STUDENT ENROLLMENT (multi-step wizard endpoint)
// ============================================
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[\d\s-]{10,15}$/;
const CNIC_RE = /^\d{5}-\d{7}-\d{1}$/;
const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', ''];
const STATUSES = ['active', 'inactive', 'graduated', 'transferred', 'suspended'];

const str = (v) => (typeof v === 'string' ? v.trim() : '');

const generateTempPassword = () =>
  crypto.randomBytes(9).toString('base64url').slice(0, 10);

/**
 * Validate and normalise the enrollment payload.
 * Returns { errors, data }. `errors` is a { field: message } map.
 */
const parseEnrollmentBody = (body) => {
  const errors = {};
  const d = {
    name: str(body.name),
    email: str(body.email).toLowerCase(),
    dateOfBirth: str(body.dateOfBirth),
    gender: str(body.gender),
    phone: str(body.phone),
    bloodGroup: str(body.bloodGroup),
    religion: str(body.religion),
    nationality: str(body.nationality),
    address: str(body.address),
    fatherName: str(body.fatherName),
    fatherPhone: str(body.fatherPhone),
    fatherOccupation: str(body.fatherOccupation),
    fatherCnic: str(body.fatherCnic),
    motherName: str(body.motherName),
    motherPhone: str(body.motherPhone),
    guardianName: str(body.guardianName),
    guardianRelation: str(body.guardianRelation),
    emergencyPhone: str(body.emergencyPhone),
    studentId: str(body.studentId),
    rollNumber: str(body.rollNumber),
    classId: str(body.class),
    sectionId: str(body.sectionId),
    status: str(body.status) || 'active',
    enrollmentDate: str(body.enrollmentDate),
  };

  if (d.name.length < 2 || d.name.length > 50) errors.name = 'Name must be 2-50 characters';
  if (!EMAIL_RE.test(d.email)) errors.email = 'A valid email is required';

  const dob = new Date(d.dateOfBirth);
  if (!d.dateOfBirth || Number.isNaN(dob.getTime())) errors.dateOfBirth = 'A valid date of birth is required';
  else if (dob > new Date()) errors.dateOfBirth = 'Date of birth cannot be in the future';

  if (!['male', 'female', 'other'].includes(d.gender)) errors.gender = 'Invalid gender';
  if (d.phone && !PHONE_RE.test(d.phone)) errors.phone = 'Invalid phone number';
  if (!BLOOD_GROUPS.includes(d.bloodGroup)) errors.bloodGroup = 'Invalid blood group';

  if (!d.fatherName) errors.fatherName = "Father's name is required";
  if (!d.fatherPhone) errors.fatherPhone = "Father's phone is required";
  else if (!PHONE_RE.test(d.fatherPhone)) errors.fatherPhone = 'Invalid phone number';
  if (d.fatherCnic && !CNIC_RE.test(d.fatherCnic)) errors.fatherCnic = 'CNIC must look like 12345-6789012-3';
  if (d.motherPhone && !PHONE_RE.test(d.motherPhone)) errors.motherPhone = 'Invalid phone number';
  if (d.emergencyPhone && !PHONE_RE.test(d.emergencyPhone)) errors.emergencyPhone = 'Invalid phone number';

  if (!d.studentId) errors.studentId = 'Student ID is required';
  if (!d.rollNumber) errors.rollNumber = 'Roll number is required';
  if (!d.classId) errors.class = 'Class is required';
  else if (!mongoose.Types.ObjectId.isValid(d.classId)) errors.class = 'Invalid class';
  if (d.sectionId && !mongoose.Types.ObjectId.isValid(d.sectionId)) errors.sectionId = 'Invalid section';
  if (!STATUSES.includes(d.status)) errors.status = 'Invalid status';

  let enrollmentDate = d.enrollmentDate ? new Date(d.enrollmentDate) : new Date();
  if (Number.isNaN(enrollmentDate.getTime())) {
    errors.enrollmentDate = 'Invalid enrollment date';
    enrollmentDate = new Date();
  }
  d.enrollmentDateParsed = enrollmentDate;
  d.dobParsed = dob;

  return { errors, data: d };
};

/**
 * Resolve the class + section and run every academic check shared by
 * the live availability check and the final enrollment.
 * Returns { error: { status, message, field }, classData, section }.
 */
const resolveAcademicTarget = async ({ classId, sectionId, studentId, rollNumber }) => {
  const classData = await Class.findById(classId);
  if (!classData) return { error: { status: 404, field: 'class', message: 'Class not found' } };
  if (classData.status && classData.status !== 'active') {
    return { error: { status: 400, field: 'class', message: 'This class is not accepting enrollments' } };
  }

  const classSectionIds = (classData.sections || []).map(String);
  let section = null;
  if (classSectionIds.length > 0) {
    if (!sectionId) {
      return { error: { status: 400, field: 'sectionId', message: 'Please select a section for this class' } };
    }
    if (!classSectionIds.includes(String(sectionId))) {
      return { error: { status: 400, field: 'sectionId', message: 'Selected section does not belong to this class' } };
    }
    section = await Section.findById(sectionId);
    if (!section) return { error: { status: 404, field: 'sectionId', message: 'Section not found' } };
  } else if (sectionId) {
    return { error: { status: 400, field: 'sectionId', message: 'This class has no sections' } };
  }

  const capacity = Number(classData.capacity) || 0;
  const enrolled = (classData.students || []).length;
  if (capacity > 0 && enrolled >= capacity) {
    return {
      error: {
        status: 400,
        field: 'class',
        message: `"${classData.name}" is full (${enrolled}/${capacity}). Choose another class.`,
      },
    };
  }

  const sectionName = section ? section.name : '';
  if (studentId) {
    const dup = await Student.exists({ studentId, class: classData._id, section: sectionName });
    if (dup) {
      return {
        error: {
          status: 409,
          field: 'studentId',
          message: `Student ID "${studentId}" already exists in ${classData.name}${sectionName ? ` - Section ${sectionName}` : ''}`,
        },
      };
    }
  }
  if (rollNumber) {
    const dup = await Student.exists({ rollNumber, class: classData._id, section: sectionName });
    if (dup) {
      return {
        error: {
          status: 409,
          field: 'rollNumber',
          message: `Roll number "${rollNumber}" already exists in ${classData.name}${sectionName ? ` - Section ${sectionName}` : ''}`,
        },
      };
    }
  }

  return { classData, section, sectionName, capacity, enrolled };
};

// @route GET /api/students/enroll/check?class=&sectionId=&studentId=&rollNumber=&email=
export const checkEnrollmentAvailability = async (req, res) => {
  try {
    const classId = str(req.query.class);
    const sectionId = str(req.query.sectionId);
    const studentId = str(req.query.studentId);
    const rollNumber = str(req.query.rollNumber);
    const email = str(req.query.email).toLowerCase();

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return res.status(400).json({ success: false, field: 'class', message: 'Invalid class' });
    }
    if (sectionId && !mongoose.Types.ObjectId.isValid(sectionId)) {
      return res.status(400).json({ success: false, field: 'sectionId', message: 'Invalid section' });
    }

    if (email) {
      if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, field: 'email', message: 'A valid email is required' });
      }
      if (await User.exists({ email })) {
        return res.status(409).json({ success: false, field: 'email', message: `Email "${email}" is already registered` });
      }
    }

    const result = await resolveAcademicTarget({ classId, sectionId, studentId, rollNumber });
    if (result.error) {
      return res.status(result.error.status).json({
        success: false,
        field: result.error.field,
        message: result.error.message,
      });
    }

    res.status(200).json({
      success: true,
      available: true,
      capacity: result.capacity,
      enrolled: result.enrolled,
    });
  } catch (error) {
    console.error('Enrollment check error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to check availability' });
  }
};

// @route POST /api/students/enroll   (multipart/form-data, optional `avatar` file)
export const enrollStudent = async (req, res) => {
  // Track everything we create so a failure can be rolled back.
  const created = { userId: null, studentId: null, classId: null, sectionId: null, publicId: null };

  const rollback = async () => {
    try {
      if (created.studentId && created.classId) {
        await Class.findByIdAndUpdate(created.classId, { $pull: { students: created.studentId } });
      }
      if (created.studentId && created.sectionId) {
        await Section.findByIdAndUpdate(created.sectionId, { $pull: { students: created.studentId } });
      }
      if (created.studentId) await Student.findByIdAndDelete(created.studentId);
      if (created.userId) await User.findByIdAndDelete(created.userId);
      if (created.publicId) await deleteFromCloudinary(created.publicId);
    } catch (cleanupError) {
      console.error('Enrollment rollback failed:', cleanupError.message);
    }
  };

  try {
    const { errors, data } = parseEnrollmentBody(req.body || {});

    if (!req.file) {
      errors.avatar = 'A student profile photo is required';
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

    if (await User.exists({ email: data.email })) {
      return res.status(409).json({
        success: false,
        message: `Email "${data.email}" is already registered`,
        errors: { email: 'This email is already registered' },
      });
    }

    const target = await resolveAcademicTarget(data);
    if (target.error) {
      return res.status(target.error.status).json({
        success: false,
        message: target.error.message,
        errors: { [target.error.field]: target.error.message },
      });
    }
    const { classData, section, sectionName } = target;

    // 1. Photo -> Cloudinary
    let photo;
    try {
      photo = await uploadToCloudinary(req.file, 'avatars');
    } catch (uploadError) {
      console.error('Enrollment photo upload failed:', uploadError.message);
      return res.status(502).json({
        success: false,
        message: 'Photo upload failed. Please try again.',
        errors: { avatar: 'Photo upload failed' },
      });
    }
    created.publicId = photo.publicId;

    // 2. User account (password hashed by the User pre-save hook)
    const password = generateTempPassword();
    const user = await User.create({
      name: data.name,
      email: data.email,
      password,
      role: 'student',
      phone: data.phone,
      address: { street: data.address },
      avatar: photo.url,
      avatarPublicId: photo.publicId,
      isActive: true,
      isVerified: true,
    });
    created.userId = user._id;

    // 3. Student record
    const student = await Student.create({
      user: user._id,
      studentId: data.studentId,
      rollNumber: data.rollNumber,
      class: classData._id,
      section: sectionName,
      dateOfBirth: data.dobParsed,
      gender: data.gender,
      phone: data.phone,
      bloodGroup: data.bloodGroup,
      religion: data.religion,
      nationality: data.nationality,
      address: {
        permanent: { street: data.address },
        current: { street: data.address },
      },
      fatherName: data.fatherName,
      fatherPhone: data.fatherPhone,
      fatherOccupation: data.fatherOccupation,
      fatherCnic: data.fatherCnic,
      motherName: data.motherName,
      motherPhone: data.motherPhone,
      emergencyContact: {
        name: data.guardianName,
        relation: data.guardianRelation,
        phone: data.emergencyPhone,
      },
      enrollmentDate: data.enrollmentDateParsed,
      status: data.status,
    });
    created.studentId = student._id;

    // 4. Keep Class / Section student arrays consistent
    await Class.findByIdAndUpdate(classData._id, { $addToSet: { students: student._id } });
    created.classId = classData._id;
    if (section) {
      await Section.findByIdAndUpdate(section._id, { $addToSet: { students: student._id } });
      created.sectionId = section._id;
    }

    // 5. Welcome email (non-fatal)
    let emailSent = false;
    try {
      await sendWelcomeEmail(user, password);
      emailSent = true;
    } catch (emailError) {
      console.error('Welcome email failed for new student:', emailError.message);
    }

    // Never fails the enrollment: problems are returned for the admin to see
    let parentAccount = null;
    try {
      parentAccount = await setupParentAccount({ body: req.body, student, schoolId: user.schoolId });
    } catch (parentError) {
      console.error('Parent setup error:', parentError.message);
      parentAccount = { error: 'Student was enrolled, but the parent account could not be set up.' };
    }

    const populated = await Student.findById(student._id)
      .populate('user', 'name email avatar')
      .populate('class', 'name code');

    res.status(201).json({
      success: true,
      message: 'Student enrolled successfully',
      parentAccount,
      student: populated,
      temporaryPassword: password,
      emailSent,
    });
  } catch (error) {
    console.error('Enroll student error:', error.message);
    await rollback();

    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0];
      const label = field === 'rollNumber' ? 'Roll number' : field === 'studentId' ? 'Student ID' : field === 'email' ? 'Email' : field;
      return res.status(409).json({
        success: false,
        message: `${label} already exists`,
        errors: { [field === 'email' ? 'email' : field]: `${label} already exists` },
      });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: `Validation failed: ${Object.values(error.errors).map((e) => e.message).join(', ')}`,
      });
    }
    res.status(500).json({ success: false, message: 'Failed to enroll student. No data was saved.' });
  }
};

// ============================================
// GET SINGLE STUDENT
// ============================================
export const getStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id)
      .populate('user', 'name email avatar phone address')
      .populate('class', 'name code')
      .populate('section', 'name')
      .populate('parent', 'user relationship phone');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found',
      });
    }

    res.status(200).json({
      success: true,
      student,
    });
  } catch (error) {
    console.error('Get student error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// UPDATE STUDENT
// ============================================
export const updateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found',
      });
    }

    const updateData = { ...req.body };
    delete updateData.user;

    if (updateData.fatherName === '') {
      return res.status(400).json({
        success: false,
        message: 'Father name cannot be empty',
      });
    }

    if (updateData.fatherPhone === '') {
      return res.status(400).json({
        success: false,
        message: 'Father phone cannot be empty',
      });
    }

    // The edit form sends the address as one line of text, but the model stores
    // { permanent, current }. Never overwrite that structure with a string.
    if (typeof updateData.address === 'string') {
      const text = updateData.address.trim();
      const previous = student.toObject().address;
      const format = (a) => [a?.street, a?.city, a?.state, a?.zipCode, a?.country].filter(Boolean).join(', ');
      const previousText =
        typeof previous === 'string' ? previous : format(previous?.current) || format(previous?.permanent);

      if (text === previousText) {
        delete updateData.address;
      } else {
        const permanent = previous?.permanent && format(previous.permanent) ? previous.permanent : { street: text };
        updateData.address = text ? { permanent, current: { street: text } } : { permanent: {}, current: {} };
      }
    }

    const updatedStudent = await Student.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    );

    if (req.body.name || req.body.email || req.body.phone) {
      await User.findByIdAndUpdate(student.user, {
        name: req.body.name,
        email: req.body.email,
        phone: req.body.phone,
      });
    }

    res.status(200).json({
      success: true,
      student: updatedStudent,
    });
  } catch (error) {
    console.error('Update student error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// DELETE STUDENT
// ============================================
export const deleteStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found',
      });
    }

    await User.findByIdAndDelete(student.user);
    await Class.findByIdAndUpdate(student.class, {
      $pull: { students: student._id },
    });
    await student.deleteOne();

    res.status(200).json({
      success: true,
      message: 'Student deleted successfully',
    });
  } catch (error) {
    console.error('Delete student error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// POST /api/students/bulk-delete   { ids: [studentObjectId] }
// Attendance, result and fee history is kept, as with single deletion.
// ============================================
export const bulkDeleteStudents = async (req, res) => {
  const { ids, error } = parseBulkIds(req.body?.ids);
  if (error) return res.status(400).json({ success: false, message: error });

  try {
    const { deletedIds, avatarIds } = await runAtomic(async (session) => {
      const students = await Student.find({ _id: { $in: ids } }).select('user').session(session).lean();
      if (students.length === 0) return { deletedIds: [], avatarIds: [] };

      const studentIds = students.map((s) => s._id);
      const userIds = students.map((s) => s.user).filter(Boolean);
      const users = await User.find({ _id: { $in: userIds } }).select('avatarPublicId').session(session).lean();

      // Sequential on purpose: one session cannot run operations in parallel
      await Class.updateMany({ students: { $in: studentIds } }, { $pull: { students: { $in: studentIds } } }, { session });
      await Section.updateMany({ students: { $in: studentIds } }, { $pull: { students: { $in: studentIds } } }, { session });
      await Parent.updateMany({ children: { $in: studentIds } }, { $pull: { children: { $in: studentIds } } }, { session });
      await User.deleteMany({ _id: { $in: userIds } }, { session });
      await Student.deleteMany({ _id: { $in: studentIds } }, { session });

      return { deletedIds: studentIds.map(String), avatarIds: users.map((u) => u.avatarPublicId).filter(Boolean) };
    });

    if (deletedIds.length === 0) {
      return res.status(404).json({ success: false, message: 'None of the selected students exist any more' });
    }

    const cleanup = await Promise.allSettled(avatarIds.map((publicId) => deleteFromCloudinary(publicId)));
    cleanup.filter((r) => r.status === 'rejected').forEach((r) => console.error('Student avatar cleanup failed:', r.reason?.message));

    res.status(200).json({
      success: true,
      message: `${deletedIds.length} student${deletedIds.length === 1 ? '' : 's'} deleted successfully`,
      deletedCount: deletedIds.length,
      deletedIds,
      notFoundIds: ids.filter((id) => !deletedIds.includes(id)),
    });
  } catch (err) {
    console.error('Bulk delete students error:', err.message);
    res.status(500).json({ success: false, message: 'Bulk deletion failed. Refresh the list and try again.' });
  }
};

// ============================================
// GET STUDENT ATTENDANCE
// ============================================
export const getStudentAttendance = async (req, res) => {
  try {
    const { id } = req.params;
    const { month, year } = req.query;

    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found',
      });
    }

    const dateFilter = {};
    if (month && year) {
      const startDate = new Date(year, month - 1, 1);
      const endDate = new Date(year, month, 0);
      dateFilter.date = { $gte: startDate, $lte: endDate };
    }

    const attendance = await Attendance.find({
      student: id,
      ...dateFilter,
    })
      .populate('class', 'name code')
      .populate('subject', 'name')
      .sort({ date: -1 });

    const totalDays = attendance.length;
    const presentDays = attendance.filter((a) => a.status === 'present').length;
    const absentDays = attendance.filter((a) => a.status === 'absent').length;
    const lateDays = attendance.filter((a) => a.status === 'late').length;
    const excusedDays = attendance.filter((a) => a.status === 'excused').length;

    const attendancePercentage =
      totalDays > 0
        ? (((presentDays + excusedDays) / totalDays) * 100).toFixed(2)
        : 0;

    res.status(200).json({
      success: true,
      statistics: {
        totalDays,
        presentDays,
        absentDays,
        lateDays,
        excusedDays,
        attendancePercentage,
      },
      attendance,
    });
  } catch (error) {
    console.error('Get student attendance error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// HELPER - Calculate grade
// ============================================
const calculateGrade = (percentage) => {
  if (percentage >= 90) return { grade: 'A+', gradePoint: 4.0 };
  if (percentage >= 80) return { grade: 'A', gradePoint: 3.7 };
  if (percentage >= 75) return { grade: 'B+', gradePoint: 3.3 };
  if (percentage >= 70) return { grade: 'B', gradePoint: 3.0 };
  if (percentage >= 60) return { grade: 'C+', gradePoint: 2.3 };
  if (percentage >= 50) return { grade: 'C', gradePoint: 2.0 };
  if (percentage >= 40) return { grade: 'D', gradePoint: 1.0 };
  return { grade: 'F', gradePoint: 0.0 };
};

// ============================================
// GET STUDENT RESULTS
// ============================================
export const getStudentResults = async (req, res) => {
  try {
    console.log('🔍 Fetching results for user:', req.user.email, 'Role:', req.user.role);

    let studentId = null;

    if (req.user.studentData) {
      studentId = req.user.studentData._id;
      console.log('✅ Using studentData from middleware:', studentId);
    }

    if (!studentId) {
      const student = await Student.findOne({ user: req.user._id });

      if (!student) {
        console.log('❌ Student record not found for user:', req.user._id);

        try {
          const newStudent = await Student.create({
            user: req.user._id,
            studentId: `STU-${Date.now()}`,
            rollNumber: `ROLL-${Date.now()}`,
            class: null,
            section: 'A',
            dateOfBirth: new Date('2000-01-01'),
            gender: 'male',
            status: 'active',
          });

          console.log('✅ Auto-created student record:', newStudent.studentId);
          studentId = newStudent._id;
        } catch (createError) {
          console.error('❌ Failed to create student:', createError.message);
          return res.status(404).json({
            success: false,
            message: 'Student record not found. Please contact administration.',
          });
        }
      } else {
        studentId = student._id;
        console.log('✅ Found student by user ID:', studentId);
      }
    }

    const results = await Result.find({ studentId: studentId })
      .populate('examId', 'name type date')
      .populate('subjectId', 'name code')
      .sort({ createdAt: -1 });

    console.log(`📊 Found ${results.length} results`);

    const formattedResults = results.map((result) => {
      const percentage =
        result.percentage ||
        (result.totalMarks > 0 ? (result.obtainedMarks / result.totalMarks) * 100 : 0);
      const gradeInfo = calculateGrade(percentage);

      return {
        _id: result._id,
        examName: result.examId?.name || result.examName || 'Exam',
        exam: {
          name: result.examId?.name || result.examName || 'Exam',
          type: result.examId?.type || result.examType || 'Regular',
          date: result.examId?.date || result.examDate || new Date(),
        },
        subject: result.subjectId?.name || result.subjectName || 'General',
        obtainedMarks: result.obtainedMarks || 0,
        totalMarks: result.totalMarks || 100,
        percentage: Math.round(percentage),
        grade: result.grade || gradeInfo.grade,
        status: result.status || (percentage >= 40 ? 'pass' : 'fail'),
        semester: result.semester || 'Semester 1',
        academicYear: result.academicYear || new Date().getFullYear().toString(),
        subjects: result.subjects || [],
        remarks: result.remarks || '',
        date: result.createdAt,
      };
    });

    res.status(200).json({
      success: true,
      count: formattedResults.length,
      message:
        results.length === 0
          ? 'No results found for this student'
          : 'Results fetched successfully',
      results: formattedResults,
    });
  } catch (error) {
    console.error('❌ Error in getStudentResults:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching results',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

// ============================================
// GET STUDENT FEES
// ============================================
export const getStudentFees = async (req, res) => {
  try {
    const { id } = req.params;

    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student not found',
      });
    }

    const fees = await Fee.find({ student: id })
      .populate('class', 'name code')
      .sort({ dueDate: 1 });

    const totalAmount = fees.reduce((sum, fee) => sum + fee.amount, 0);
    const paidAmount = fees
      .filter((f) => f.status === 'paid')
      .reduce((sum, fee) => sum + fee.amount, 0);
    const pendingAmount = fees
      .filter((f) => f.status === 'pending' || f.status === 'overdue')
      .reduce((sum, fee) => sum + fee.remainingAmount, 0);

    res.status(200).json({
      success: true,
      summary: {
        totalAmount,
        paidAmount,
        pendingAmount,
        totalFees: fees.length,
        paidFees: fees.filter((f) => f.status === 'paid').length,
        pendingFees: fees.filter(
          (f) => f.status === 'pending' || f.status === 'overdue'
        ).length,
      },
      fees,
    });
  } catch (error) {
    console.error('Get student fees error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// GET STUDENT DASHBOARD - FIXED
// ============================================
export const getStudentDashboard = async (req, res) => {
  try {
    console.log('📥 Fetching dashboard for user:', req.user.id);

    const student = await Student.findOne({ user: req.user.id })
      .populate('user', 'name email avatar phone address')
      .populate('class', 'name code')
      .populate('section', 'name');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student profile not found',
      });
    }

    // Calculate profile completion
    const fields = {
      name: student.user?.name,
      email: student.user?.email,
      phone: student.user?.phone,
      address: student.user?.address,
      dateOfBirth: student.dateOfBirth,
      gender: student.gender,
      bloodGroup: student.bloodGroup,
      studentId: student.studentId,
      rollNumber: student.rollNumber,
      class: student.class?.name,
      section: student.section,
      fatherName: student.fatherName,
      fatherPhone: student.fatherPhone,
      motherName: student.motherName,
    };

    const totalFields = Object.keys(fields).length;
    const filledFields = Object.values(fields).filter(
      (v) => v && v !== '' && v !== null && v !== undefined
    ).length;
    const completion = Math.round((filledFields / totalFields) * 100);

    // Attendance summary
    const today = new Date();
    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const attendance = await Attendance.find({
      student: student._id,
      date: { $gte: startOfMonth },
    });

    const totalDays = attendance.length;
    const presentDays = attendance.filter((a) => a.status === 'present').length;
    const attendancePercentage =
      totalDays > 0 ? ((presentDays / totalDays) * 100).toFixed(2) : 0;

    // Fee summary
    const fees = await Fee.find({ student: student._id });
    const pendingFees = fees.filter(
      (f) => f.status === 'pending' || f.status === 'overdue'
    );
    const totalFeeAmount = fees.reduce((sum, f) => sum + f.amount, 0);
    const paidFeeAmount = fees
      .filter((f) => f.status === 'paid')
      .reduce((sum, f) => sum + f.amount, 0);

    // Recent results
    const results = await Result.find({ student: student._id })
      .populate('examId', 'name')
      .sort({ createdAt: -1 })
      .limit(5);

    // Upcoming exams
    const upcomingExams = await Exam.find({
      class: student.class,
      startDate: { $gte: new Date() },
    })
      .sort({ startDate: 1 })
      .limit(5);

    const studentData = student.toObject();

    res.status(200).json({
      success: true,
      dashboard: {
        student: studentData,
        stats: {
          attendance: parseFloat(attendancePercentage) || 0,
          gpa: 3.8,
          feeStatus: pendingFees.length === 0 ? 'Paid' : 'Pending',
          assignments: 0,
          subjects: 0,
        },
        attendance: {
          totalDays,
          presentDays,
          attendancePercentage,
        },
        fees: {
          total: totalFeeAmount,
          paid: paidFeeAmount,
          pending: pendingFees.length,
          pendingAmount: pendingFees.reduce(
            (sum, f) => sum + (f.remainingAmount || f.amount),
            0
          ),
        },
        recentResults: results,
        upcomingExams,
        profileCompletion: completion,
      },
    });
  } catch (error) {
    console.error('❌ Get student dashboard error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch dashboard',
    });
  }
};

// ============================================
// GET STUDENT PROFILE (for logged-in student)
// ============================================
export const getStudentProfile = async (req, res) => {
  try {
    console.log('📥 Fetching student profile for user:', req.user.id);
    console.log('📥 User role:', req.user.role);

    const student = await Student.findOne({ user: req.user.id })
      .populate('user', 'name email avatar phone address role')
      .populate('class', 'name code')
      .populate('section', 'name');

    console.log('📥 Student found:', student ? student._id : 'NO STUDENT FOUND');

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student profile not found. Please contact administration.',
      });
    }

    const studentData = student.toObject();

    res.status(200).json({
      success: true,
      student: studentData,
    });
  } catch (error) {
    console.error('❌ Get student profile error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch student profile',
    });
  }
};