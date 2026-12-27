// routes/attendanceRoutes.js
import express from 'express';
import {
  markAttendance,
  getAttendance,
  getAttendanceRecord,
  updateAttendance,
  getClassAttendance,
  getStudentAttendance,
  getAttendanceReport,
  getMyAttendance,
  getSemesters,
  getSubjectSummary,
  getSubjectDetails,
  getMySessions,
  getRoster,
  markSession,
  getClassSubjectSummary,
  getLectures,
  searchStudents,
} from '../controllers/attendanceController.js';
import { protect, authorize } from '../middleware/auth.js';
import { validate, idParam } from '../middleware/validation.js';

const router = express.Router();

// All routes are protected
router.use(protect);

// ============================================
// SPECIFIC ROUTES (must come before /:id)
// ============================================

// Student's own flat attendance (legacy)
router.get('/my-attendance', authorize('student'), getMyAttendance);

// Semester-wise, subject-wise views (ownership is enforced in the controller:
// students see themselves, parents their linked children, teachers their classes)
const VIEWERS = ['admin', 'superadmin', 'coordinator', 'teacher', 'student', 'parent'];
router.get('/semesters', authorize(...VIEWERS), getSemesters);
router.get('/summary', authorize(...VIEWERS), getSubjectSummary);
router.get('/details', authorize(...VIEWERS), getSubjectDetails);

// Teacher / admin marking workflow
router.get('/my-sessions', authorize('admin', 'superadmin', 'teacher'), getMySessions);
router.get('/lectures', authorize('admin', 'superadmin', 'coordinator', 'teacher'), getLectures);
router.get('/students', authorize('admin', 'superadmin', 'coordinator'), searchStudents);
router.get('/roster', authorize('admin', 'superadmin', 'coordinator', 'teacher'), getRoster);
router.get('/class-summary', authorize('admin', 'superadmin', 'coordinator', 'teacher'), getClassSubjectSummary);
router.post('/session', authorize('admin', 'superadmin', 'teacher'), markSession);

router.get('/report', authorize('admin', 'superadmin', 'coordinator'), getAttendanceReport);

router.get(
  '/student/:studentId',
  validate(idParam),
  authorize('admin', 'superadmin', 'coordinator', 'teacher', 'student', 'parent'),
  getStudentAttendance
);

router.get(
  '/class/:classId',
  validate(idParam),
  authorize('admin', 'superadmin', 'coordinator', 'teacher'),
  getClassAttendance
);

// ============================================
// MAIN ROUTES
// ============================================
router
  .route('/')
  .post(authorize('admin', 'superadmin', 'teacher'), markAttendance)
  .get(authorize('admin', 'superadmin', 'coordinator', 'teacher'), getAttendance);

router
  .route('/:id')
  .get(validate(idParam), authorize('admin', 'superadmin', 'teacher', 'student'), getAttendanceRecord)
  .put(validate(idParam), authorize('admin', 'superadmin', 'teacher'), updateAttendance);

export default router;
