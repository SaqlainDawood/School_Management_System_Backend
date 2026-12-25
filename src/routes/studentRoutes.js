import express from 'express';
import {
  getStudents,
  getStudent,
  createStudent,
  updateStudent,
  deleteStudent,
  bulkDeleteStudents,
  getStudentAttendance,
  getStudentResults,
  getStudentFees,
  getStudentDashboard,
  getStudentProfile,
  enrollStudent,
  checkEnrollmentAvailability,
} from '../controllers/studentController.js';
import { protect, authorize } from '../middleware/auth.js';
import { validate, studentValidation, idParam } from '../middleware/validation.js';
import { uploadAvatarSingle } from '../config/multer.js';

const router = express.Router();

// All routes are protected
router.use(protect);
// Student profile (for logged-in student)
router.get('/profile', authorize('student'), getStudentProfile);

// Student dashboard (for logged-in student)
router.get('/dashboard', authorize('student'), getStudentDashboard);

// ============================================
// ENROLLMENT WIZARD (multipart: fields + `avatar` image)
// ============================================
const handleAvatarUpload = (req, res, next) => {
  uploadAvatarSingle('avatar')(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Photo must be 5 MB or smaller'
        : err.code === 'LIMIT_UNEXPECTED_FILE'
        ? 'Unexpected file field. Use "avatar".'
        : err.message || 'Invalid upload';
    return res.status(400).json({ success: false, message, errors: { avatar: message } });
  });
};

router.get(
  '/enroll/check',
  authorize('admin', 'superadmin'),
  checkEnrollmentAvailability
);
router.post(
  '/enroll',
  authorize('admin', 'superadmin'),
  handleAvatarUpload,
  enrollStudent
);

router.post('/bulk-delete', authorize('admin', 'superadmin'), bulkDeleteStudents);

// ============================================
// MAIN CRUD ROUTES
// ============================================
router
  .route('/')
  .get(authorize('admin', 'superadmin', 'coordinator'), getStudents)
  .post(
    authorize('admin', 'superadmin'),
    validate(studentValidation.create),
    createStudent
  );

// ============================================
// PARAMETERIZED ROUTES - MUST COME AFTER SPECIFIC ROUTES
// ============================================
router
  .route('/:id')
  .get(
    idParam,
    authorize('admin', 'superadmin', 'coordinator', 'teacher', 'student'),
    getStudent
  )
  .put(idParam, authorize('admin', 'superadmin', 'student'), updateStudent)
  .delete(idParam, authorize('admin', 'superadmin'), deleteStudent);

// ============================================
// STUDENT SUB-RESOURCES (ID-based)
// ============================================
router.get(
  '/:id/attendance',
  idParam,
  authorize('admin', 'superadmin', 'teacher', 'student'),
  getStudentAttendance
);
router.get(
  '/:id/results',
  idParam,
  authorize('admin', 'superadmin', 'teacher', 'student'),
  getStudentResults
);
router.get(
  '/:id/fees',
  idParam,
  authorize('admin', 'superadmin', 'student'),
  getStudentFees
);

export default router;