import mongoose from 'mongoose';

const attendanceSchema = new mongoose.Schema(
  {
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    class: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Class',
      required: true,
      index: true,
    },
    section: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Section',
    },
    date: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    status: {
      type: String,
      enum: ['present', 'absent', 'late', 'excused', 'holiday'],
      required: true,
    },
    checkInTime: {
      type: String,
    },
    checkOutTime: {
      type: String,
    },
    reason: {
      type: String,
      default: '',
    },
    markedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    semester: {
      type: String,
      required: true,
    },
    // Academic year the record belongs to (e.g. '2026-2027'). Older records stored
    // the academic year inside `semester`; the controller normalises both.
    academicYear: {
      type: String,
      default: '',
      index: true,
    },
    lastModifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    subject: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subject',
    },
    period: {
      number: Number,
      startTime: String,
      endTime: String,
    },
  },
  {
    timestamps: true,
  }
);

// One record per student, class, subject, date AND period, so several periods of
// the same subject on one day can be recorded. Records without a period behave
// exactly as before (period.number is null for them).
// NOTE: the previous index (student, date, class, subject) must be dropped once:
//   node src/scripts/migrateAttendanceIndexes.js
attendanceSchema.index(
  { student: 1, date: 1, class: 1, subject: 1, 'period.number': 1 },
  { unique: true, name: 'student_date_class_subject_period_unique' }
);
attendanceSchema.index({ class: 1, subject: 1, date: 1 });

const Attendance = mongoose.model('Attendance', attendanceSchema);

export default Attendance;