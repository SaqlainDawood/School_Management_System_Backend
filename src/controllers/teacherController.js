import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import Subject from '../models/Subject.js';
import Department from '../models/Department.js';
import Attendance from '../models/Attendance.js';
import Assignment from '../models/Assignment.js';
import Student from '../models/Student.js';
import { deleteFromCloudinary } from '../config/cloudinary.js';
import {
  escapeRegex,
  generateUnusablePassword,
  issueInvite,
  normalizeAddress,
} from '../utils/teacherHelpers.js';
import mongoose from 'mongoose';
import { parseBulkIds, runAtomic } from '../utils/bulkDelete.js';

const isPrivileged = (user) => ['admin', 'superadmin'].includes(user?.role);

// Sensitive data (pay, bank details, uploaded documents) is only ever
// returned to administrators, and never in list responses.
const LIST_EXCLUDE = '-salary -bankInfo -documents';
const DETAIL_EXCLUDE_NON_ADMIN = '-salary -bankInfo -documents';

// ============================================
// GET ALL TEACHERS
// ============================================
export const getTeachers = async (req, res) => {
  try {
    const { department, status, search } = req.query;

    const query = {};
    if (department) query.department = department;
    if (status) query.status = status;
    if (search) {
      const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
      const matchingUsers = await User.find({
        role: 'teacher',
        $or: [{ name: rx }, { email: rx }],
      })
        .select('_id')
        .lean();
      query.$or = [
        { teacherId: rx },
        { department: rx },
        { designation: rx },
        { user: { $in: matchingUsers.map((u) => u._id) } },
      ];
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);
    const skip = (page - 1) * limit;
    const total = await Teacher.countDocuments(query);

    const teachers = await Teacher.find(query)
      .select(LIST_EXCLUDE)
      .populate('user', 'name email avatar')
      .populate('classes', 'name code')
      .populate('subjects', 'name code')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: teachers.length,
      total,
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      teachers,
    });
  } catch (error) {
    console.error('Get teachers error:', error.message);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// CREATE TEACHER (legacy JSON endpoint — the wizard uses /register)
// ============================================
export const createTeacher = async (req, res) => {
  let createdUserId = null;
  try {
    const {
      name,
      email,
      teacherId,
      qualification,
      specialization,
      dateOfBirth,
      gender,
      phone,
      address,
      department,
      designation,
      experience,
      salary,
      bankInfo,
      status,
    } = req.body;

    // Validate required fields
    const missingFields = [];
    if (!name) missingFields.push('name');
    if (!email) missingFields.push('email');
    if (!teacherId) missingFields.push('teacherId');
    if (!qualification) missingFields.push('qualification');
    if (!specialization) missingFields.push('specialization');
    if (!dateOfBirth) missingFields.push('dateOfBirth');
    if (!gender) missingFields.push('gender');
    if (!department) missingFields.push('department');
    if (!designation) missingFields.push('designation');

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingFields.join(', ')}`,
      });
    }

    if (await Teacher.findOne({ teacherId })) {
      return res.status(400).json({
        success: false,
        message: 'Teacher ID already exists',
      });
    }

    if (await User.findOne({ email: String(email).toLowerCase().trim() })) {
      return res.status(400).json({
        success: false,
        message: 'Email already exists',
      });
    }

    // Random password nobody sees; the teacher sets their own via email.
    const user = await User.create({
      name,
      email,
      password: generateUnusablePassword(),
      role: 'teacher',
      phone: phone || '',
      address: normalizeAddress(address),
      isActive: true,
      isVerified: true,
    });
    createdUserId = user._id;

    const teacher = await Teacher.create({
      user: user._id,
      teacherId,
      qualification,
      specialization,
      dateOfBirth: new Date(dateOfBirth),
      gender,
      phone: phone || '',
      address: normalizeAddress(address),
      department,
      designation,
      experience: experience || { years: 0, details: '' },
      salary: salary || { amount: 0, currency: 'PKR' },
      bankInfo: bankInfo || { bankName: '', accountNumber: '', routingNumber: '' },
      status: status || 'active',
      joinDate: new Date(),
    });

    const { emailSent } = await issueInvite(user, { teacherId: teacher.teacherId });

    const safeTeacher = await Teacher.findById(teacher._id)
      .select(LIST_EXCLUDE)
      .populate('user', 'name email avatar');

    res.status(201).json({
      success: true,
      message: 'Teacher created successfully',
      teacher: safeTeacher,
      emailSent,
    });
  } catch (error) {
    console.error('Create teacher error:', error.message);

    if (createdUserId) {
      await User.findByIdAndDelete(createdUserId).catch(() => {});
    }

    if (error.name === 'CastError') {
      return res.status(400).json({
        success: false,
        message: 'Invalid data format. Please check your input.',
      });
    }

    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: 'Duplicate entry. Teacher ID or Email already exists.',
      });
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
      message: error.message || 'Failed to create teacher',
    });
  }
};

// ============================================
// GET SINGLE TEACHER
// ============================================
export const getTeacher = async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id)
      .select(isPrivileged(req.user) ? '' : DETAIL_EXCLUDE_NON_ADMIN)
      .populate('user', 'name email avatar phone address')
      .populate('classes', 'name code')
      .populate('subjects', 'name code');

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher not found',
      });
    }

    res.status(200).json({
      success: true,
      teacher,
    });
  } catch (error) {
    console.error('Get teacher error:', error.message);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// UPDATE TEACHER
// ============================================
export const updateTeacher = async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher not found',
      });
    }

    const updateData = { ...req.body };
    delete updateData.user;
    if (updateData.address !== undefined) {
      updateData.address = normalizeAddress(updateData.address);
    }

    const updatedTeacher = await Teacher.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    ).select(LIST_EXCLUDE);

    const userUpdate = {};
    if (req.body.name) userUpdate.name = req.body.name;
    if (req.body.email) userUpdate.email = req.body.email;
    if (req.body.phone !== undefined) userUpdate.phone = req.body.phone;
    if (updateData.address !== undefined) userUpdate.address = updateData.address;
    if (Object.keys(userUpdate).length > 0) {
      await User.findByIdAndUpdate(teacher.user, userUpdate);
    }

    res.status(200).json({
      success: true,
      teacher: updatedTeacher,
    });
  } catch (error) {
    console.error('Update teacher error:', error.message);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// DELETE TEACHER
// ============================================
export const deleteTeacher = async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher not found',
      });
    }

    const user = await User.findById(teacher.user).select('avatarPublicId');

    // Release academic assignments so no class/subject points at a deleted teacher
    await Promise.all([
      Class.updateMany({ classTeacher: teacher._id }, { $unset: { classTeacher: '' } }),
      Class.updateMany(
        { 'subjects.teacher': teacher._id },
        { $set: { 'subjects.$[s].teacher': null } },
        { arrayFilters: [{ 's.teacher': teacher._id }] }
      ),
      Subject.updateMany({ teachers: teacher._id }, { $pull: { teachers: teacher._id } }),
      Department.updateMany({ teachers: teacher._id }, { $pull: { teachers: teacher._id } }),
    ]);

    await User.findByIdAndDelete(teacher.user);
    await teacher.deleteOne();

    if (user?.avatarPublicId) {
      deleteFromCloudinary(user.avatarPublicId).catch((e) =>
        console.error('Teacher avatar cleanup failed:', e.message)
      );
    }

    res.status(200).json({
      success: true,
      message: 'Teacher deleted successfully',
    });
  } catch (error) {
    console.error('Delete teacher error:', error.message);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// POST /api/teachers/bulk-delete   { ids: [teacherObjectId] }
// Same clean-up as deleteTeacher, for many teachers at once.
// ============================================
export const bulkDeleteTeachers = async (req, res) => {
  const { ids, error } = parseBulkIds(req.body?.ids);
  if (error) return res.status(400).json({ success: false, message: error });

  try {
    const { deletedIds, avatarIds } = await runAtomic(async (session) => {
      const teachers = await Teacher.find({ _id: { $in: ids } }).select('user').session(session).lean();
      if (teachers.length === 0) return { deletedIds: [], avatarIds: [] };

      const teacherIds = teachers.map((t) => t._id);
      const userIds = teachers.map((t) => t.user).filter(Boolean);
      const users = await User.find({ _id: { $in: userIds } }).select('avatarPublicId').session(session).lean();

      // Sequential on purpose: one session cannot run operations in parallel
      await Class.updateMany({ classTeacher: { $in: teacherIds } }, { $unset: { classTeacher: '' } }, { session });
      await Class.updateMany(
        { 'subjects.teacher': { $in: teacherIds } },
        { $set: { 'subjects.$[s].teacher': null } },
        { arrayFilters: [{ 's.teacher': { $in: teacherIds } }], session }
      );
      await Subject.updateMany({ teachers: { $in: teacherIds } }, { $pull: { teachers: { $in: teacherIds } } }, { session });
      await Department.updateMany({ teachers: { $in: teacherIds } }, { $pull: { teachers: { $in: teacherIds } } }, { session });
      await User.deleteMany({ _id: { $in: userIds } }, { session });
      await Teacher.deleteMany({ _id: { $in: teacherIds } }, { session });

      return { deletedIds: teacherIds.map(String), avatarIds: users.map((u) => u.avatarPublicId).filter(Boolean) };
    });

    if (deletedIds.length === 0) {
      return res.status(404).json({ success: false, message: 'None of the selected teachers exist any more' });
    }

    // Cloud files are removed only after the database work has succeeded
    const cleanup = await Promise.allSettled(avatarIds.map((publicId) => deleteFromCloudinary(publicId)));
    cleanup.filter((r) => r.status === 'rejected').forEach((r) => console.error('Teacher avatar cleanup failed:', r.reason?.message));

    res.status(200).json({
      success: true,
      message: `${deletedIds.length} teacher${deletedIds.length === 1 ? '' : 's'} deleted successfully`,
      deletedCount: deletedIds.length,
      deletedIds,
      notFoundIds: ids.filter((id) => !deletedIds.includes(id)),
    });
  } catch (err) {
    console.error('Bulk delete teachers error:', err.message);
    res.status(500).json({ success: false, message: 'Bulk deletion failed. Refresh the list and try again.' });
  }
};

// ============================================
// GET TEACHER CLASSES
// ============================================
export const getTeacherClasses = async (req, res) => {
  try {
    // Teachers always see their own classes. Admins may look up a teacher by :id.
    let teacher;
    if (req.user.role === 'teacher') {
      teacher = await Teacher.findOne({ user: req.user.id });
    } else if (req.params.id && mongoose.Types.ObjectId.isValid(req.params.id)) {
      teacher = await Teacher.findById(req.params.id);
    }

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher profile not found',
      });
    }

    const tid = teacher._id;
    const tidStr = String(tid);

    // Every way a teacher can be attached to a class. $or de-duplicates by
    // document, so a class matched through several relationships appears once.
    const classes = await Class.find({
      $or: [
        { classTeacher: tid },
        { 'subjects.teacher': tid },
        { _id: { $in: teacher.classes || [] } },
      ],
      status: { $ne: 'archived' },
    })
      .populate('subjects.subject', 'name code')
      .populate({ path: 'sections', select: 'name' })
      .sort({ name: 1 })
      .lean();

    const result = await Promise.all(
      classes.map(async (c) => {
        const isClassTeacher = String(c.classTeacher || '') === tidStr;
        const mySubjects = (c.subjects || [])
          .filter((e) => e.subject && String(e.teacher || '') === tidStr)
          .map((e) => ({
            _id: e.subject._id,
            name: e.subject.name,
            code: e.subject.code,
            periodsPerWeek: e.period?.perWeek ?? null,
            periodDuration: e.period?.duration ?? null,
          }));

        // Student rosters are limited to classes where the teacher teaches
        const students = await Student.find({ class: c._id })
          .select('studentId rollNumber section user')
          .populate('user', 'name avatar')
          .sort({ rollNumber: 1 })
          .lean();

        const periodsPerWeek = mySubjects.reduce((sum, s) => sum + (s.periodsPerWeek || 0), 0);

        return {
          _id: c._id,
          name: c.name,
          code: c.code,
          academicYear: c.academicYear,
          roomNumber: c.roomNumber || '',
          building: c.building || '',
          capacity: c.capacity,
          sections: (c.sections || []).map((s) => ({ _id: s._id, name: s.name })),
          isClassTeacher,
          role: isClassTeacher
            ? mySubjects.length > 0
              ? 'Class Teacher & Subject Teacher'
              : 'Class Teacher'
            : 'Subject Teacher',
          mySubjects,
          studentCount: students.length,
          students: students.map((s) => ({
            _id: s._id,
            studentId: s.studentId,
            rollNumber: s.rollNumber,
            section: s.section || '',
            name: s.user?.name || 'Student',
            avatar: s.user?.avatar || '',
          })),
          workload: { subjects: mySubjects.length, periodsPerWeek },
        };
      })
    );

    res.status(200).json({
      success: true,
      count: result.length,
      classes: result,
    });
  } catch (error) {
    console.error('❌ Get teacher classes error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================
// GET TEACHER DASHBOARD
// ============================================
export const getTeacherDashboard = async (req, res) => {
  try {
    // Get teacher from user id
    const teacher = await Teacher.findOne({ user: req.user.id })
      .populate('classes', 'name code')
      .populate('subjects', 'name code');

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher profile not found. Please contact administrator.',
      });
    }

    // Get today's attendance
    const today = new Date();
    const todayStart = new Date(today.setHours(0, 0, 0, 0));
    const todayEnd = new Date(today.setHours(23, 59, 59, 999));

    const todayAttendance = await Attendance.find({
      class: { $in: teacher.classes },
      date: { $gte: todayStart, $lte: todayEnd },
    });

    // Get pending assignments
    const assignments = await Assignment.find({
      teacher: teacher._id,
      dueDate: { $gte: new Date() },
      status: 'published',
    }).countDocuments();

    // Get students count
    const students = await Student.countDocuments({
      class: { $in: teacher.classes },
    });

    res.status(200).json({
      success: true,
      dashboard: {
        teacher,
        stats: {
          classes: teacher.classes.length || 0,
          subjects: teacher.subjects.length || 0,
          students: students || 0,
          pendingAssignments: assignments || 0,
          todayAttendance: todayAttendance.length || 0,
        },
        todayAttendance: todayAttendance || [],
      },
    });
  } catch (error) {
    console.error('❌ Get teacher dashboard error:', error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};