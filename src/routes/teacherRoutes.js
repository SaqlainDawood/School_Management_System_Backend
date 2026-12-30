import express from 'express';
import {
  getTeachers,
  getTeacher,
  createTeacher,
  updateTeacher,
  deleteTeacher,
  bulkDeleteTeachers,
  getTeacherClasses,
  getTeacherDashboard,
} from '../controllers/teacherController.js';
import { protect, authorize } from '../middleware/auth.js';
import { validate, teacherValidation, idParam } from '../middleware/validation.js';
import { uploadAvatarSingle, uploadDocumentSingle } from '../config/multer.js';
import {
  getAssignmentOptions,
  getTeacherProfile,
  updateTeacherFull,
  deleteTeacherDocument,
} from '../controllers/teacherProfileController.js';
import {
  getRegistrationMeta,
  checkTeacherRegistration,
  registerTeacher,
  uploadTeacherDocument,
  resendTeacherInvite,
} from '../controllers/teacherRegistrationController.js';

import TeacherModel from '../models/Teacher.js';

const router = express.Router();

// All routes are protected
router.use(protect);

// The logged-in teacher's own record (salary and bank details are not sent)
router.get('/me/profile', authorize('teacher'), async (req, res) => {
  try {
    const teacher = await TeacherModel.findOne({ user: req.user.id })
      .select('-salary -bankInfo')
      .populate('user', 'name email phone avatar address')
      .populate('classes', 'name')
      .populate('subjects', 'name');
    if (!teacher) return res.status(404).json({ success: false, message: 'Teacher record not found' });
    res.json({ success: true, teacher });
  } catch (error) {
    console.error('Own teacher profile error:', error);
    res.status(500).json({ success: false, message: 'Could not load the profile' });
  }
});

// ============================================
// SPECIFIC ROUTES (must come before /:id)
// ============================================

// Teacher dashboard (for logged-in teacher)
router.get('/dashboard', authorize('teacher'), getTeacherDashboard);

// Teacher classes (for logged-in teacher)
router.get('/classes', authorize('teacher'), getTeacherClasses);

// ============================================
// TEACHER REGISTRATION WIZARD
// (multipart: fields + required `avatar` image)
// ============================================
const handleAvatarUpload = (req, res, next) => {
  uploadAvatarSingle('avatar')(req, res, (err) => {
    if (!err) return next();
    // Only real file problems belong to the photo field. A broken request body
    // must not be reported (and highlighted) as a photo error.
    if (!['LIMIT_FILE_SIZE', 'LIMIT_UNEXPECTED_FILE', 'INVALID_IMAGE_TYPE'].includes(err.code)) {
      console.error('Teacher form upload error:', err.message);
      return res.status(400).json({ success: false, message: 'The form could not be read by the server. Please try again.' });
    }
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Photo must be 5 MB or smaller'
        : err.code === 'LIMIT_UNEXPECTED_FILE'
        ? 'Unexpected file field. Use "avatar".'
        : err.message;
    return res.status(400).json({ success: false, message, errors: { avatar: message } });
  });
};

const handleDocumentUpload = (req, res, next) => {
  uploadDocumentSingle('document')(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Each document must be 4 MB or smaller'
        : err.code === 'LIMIT_UNEXPECTED_FILE'
        ? 'Unexpected file field. Use "document".'
        : err.message || 'Invalid upload';
    return res.status(400).json({ success: false, message });
  });
};

router.post('/bulk-delete', authorize('admin', 'superadmin'), bulkDeleteTeachers);
router.get('/assignment-options', authorize('admin', 'superadmin'), getAssignmentOptions);
router.get('/register/meta', authorize('admin', 'superadmin'), getRegistrationMeta);
router.get('/register/check', authorize('admin', 'superadmin'), checkTeacherRegistration);
router.post('/register', authorize('admin', 'superadmin'), handleAvatarUpload, registerTeacher);

// ============================================
// MAIN CRUD ROUTES
// ============================================
router
  .route('/')
  .get(authorize('admin', 'superadmin', 'coordinator'), getTeachers)
  .post(
    authorize('admin', 'superadmin'),
    validate(teacherValidation.create),
    createTeacher
  );

// ============================================
// PARAMETERIZED ROUTES (must come after specific)
// ============================================
router
  .route('/:id')
  .get(
    validate(idParam),
    authorize('admin', 'superadmin', 'coordinator', 'teacher'),
    getTeacher
  )
  .put(validate(idParam), authorize('admin', 'superadmin'), updateTeacher)
  .delete(validate(idParam), authorize('admin', 'superadmin'), deleteTeacher);

// Full profile (admin: everything; teacher: own profile only) and full update
router.get(
  '/:id/profile',
  validate(idParam),
  authorize('admin', 'superadmin', 'coordinator', 'teacher'),
  getTeacherProfile
);
router.put(
  '/:id/full',
  validate(idParam),
  authorize('admin', 'superadmin'),
  handleAvatarUpload,
  updateTeacherFull
);
router.delete(
  '/:id/documents/:docId',
  authorize('admin', 'superadmin'),
  deleteTeacherDocument
);

// Professional documents + invitation (admin only)
router.post(
  '/:id/documents',
  validate(idParam),
  authorize('admin', 'superadmin'),
  handleDocumentUpload,
  uploadTeacherDocument
);
router.post(
  '/:id/resend-invite',
  validate(idParam),
  authorize('admin', 'superadmin'),
  resendTeacherInvite
);

// Get teacher's classes by ID (for admin viewing)
router.get(
  '/:id/classes',
  validate(idParam),
  authorize('admin', 'superadmin', 'teacher'),
  getTeacherClasses
);

export default router;