import express from 'express';
import { protect, authorize } from '../middleware/auth.js';
import * as c from '../controllers/examinationController.js';

const router = express.Router();
router.use(protect);

const manage = authorize(...c.MANAGERS);
const staff = authorize(...c.MANAGERS, 'teacher');

// Fixed paths first, so they are never mistaken for an examination id
router.get('/my-exams', authorize('student'), c.getMyExaminations);
router.get('/my-papers', authorize('teacher'), c.getMyPapers);
router.get('/setup-options', manage, c.getSetupOptions);
router.route('/grade-scale').get(manage, c.getGradeScale).put(manage, c.saveGradeScale);

router.route('/').get(manage, c.listExaminations).post(manage, c.saveExamination);
router.route('/:id').get(manage, c.getExamination).put(manage, c.saveExamination).delete(manage, c.removeExamination);
router.post('/:id/publish', manage, c.publishExamination);
router.get('/:id/results', manage, c.previewResults);
router.post('/:id/results/publish', manage, c.publishResults);

router.route('/:id/papers/:paperId/marks').get(staff, c.getGradebook).put(staff, c.saveMarks);
router.post('/:id/papers/:paperId/marks/review', manage, c.reviewMarks);
router.route('/:id/papers/:paperId/files').get(staff, c.listQuestionPapers).post(staff, c.uploadQuestionPaper);
router.get('/:id/papers/:paperId/files/:versionId', staff, c.downloadQuestionPaper);
router.post('/:id/papers/:paperId/review', manage, c.reviewQuestionPaper);

export default router;
