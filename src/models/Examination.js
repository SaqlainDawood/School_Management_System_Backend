import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;
const ref = (model, extra = {}) => ({ type: ObjectId, ref: model, ...extra });

const markSchema = new mongoose.Schema(
  {
    student: ref('Student', { required: true }),
    status: { type: String, enum: ['pending', 'present', 'absent', 'exempt'], default: 'pending' },
    obtained: { type: Number, default: null, min: 0 }, // 0 is a real mark; null is "not entered"
    remarks: { type: String, default: '', maxlength: 300 },
  },
  { _id: false }
);

/** One subject paper for one class (and optionally one section). */
const paperSchema = new mongoose.Schema({
  class: ref('Class', { required: true }),
  section: { type: String, default: '' }, // '' = whole class
  subject: ref('Subject', { required: true }),
  teacher: ref('Teacher', { required: true }),
  totalMarks: { type: Number, required: true, min: 1 },
  passingMarks: { type: Number, required: true, min: 0 },
  date: { type: String, default: '' }, // YYYY-MM-DD, school-local
  startTime: { type: String, default: '' },
  endTime: { type: String, default: '' },
  room: { type: String, default: '' },
  invigilator: ref('Teacher'),
  // Question paper review (files live in QuestionPaper)
  paperStatus: { type: String, enum: ['none', 'submitted', 'revision_required', 'approved', 'rejected'], default: 'none' },
  paperFeedback: { type: String, default: '' },
  // Marks workflow
  marksStatus: { type: String, enum: ['draft', 'submitted', 'returned', 'verified'], default: 'draft' },
  returnReason: { type: String, default: '' },
  marks: { type: [markSchema], default: [] },
});

const examinationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    type: { type: String, required: true, trim: true },
    academicYear: { type: String, required: true },
    description: { type: String, default: '' },
    instructions: { type: String, default: '' },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
    papers: { type: [paperSchema], default: [] },
    // Frozen results per cohort. Students only ever read from here.
    publications: [
      {
        class: ref('Class'),
        section: String,
        publishedAt: Date,
        publishedBy: ref('User'),
        amended: { type: Boolean, default: false },
        results: { type: mongoose.Schema.Types.Mixed, default: [] },
        history: { type: mongoose.Schema.Types.Mixed, default: [] },
      },
    ],
    audit: [{ _id: false, at: { type: Date, default: Date.now }, by: ref('User'), action: String, detail: String }],
    createdBy: ref('User'),
  },
  // A second writer working from stale data gets a VersionError instead of overwriting
  { timestamps: true, optimisticConcurrency: true }
);

examinationSchema.index({ code: 1, academicYear: 1 }, { unique: true });

export default mongoose.model('Examination', examinationSchema);
