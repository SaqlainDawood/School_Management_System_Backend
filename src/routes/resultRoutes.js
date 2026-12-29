import express from 'express';
import {
  getStudentResults,
  getAllResults,
  publishResults,
  getResultById,
  getSubjectPerformance,
  getSemesterPerformance,
  createResult,
  updateResult,
  deleteResult,
} from '../controllers/resultController.js';
import { protect, authorize } from '../middleware/auth.js';

const router = express.Router();

// Student-specific routes
router.route('/student').get(protect, getStudentResults);

router.route('/subject-performance').get(protect, getSubjectPerformance);

router.route('/semester-performance').get(protect, getSemesterPerformance);

// Admin/Teacher only routes
router
  .route('/')
  .get(protect, authorize('admin', 'superadmin', 'examination', 'teacher'), getAllResults)
  .post(protect, authorize('admin', 'superadmin', 'examination', 'teacher'), createResult);

router.put('/publish', protect, authorize('admin', 'superadmin', 'examination'), publishResults);

router
  .route('/:id')
  .get(protect, getResultById)
  .put(protect, authorize('admin', 'superadmin', 'examination', 'teacher'), updateResult)
  .delete(protect, authorize('admin', 'superadmin'), deleteResult);
export default router;
