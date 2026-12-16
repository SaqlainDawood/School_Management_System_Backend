/**
 * One-off migration: replace the old attendance unique index
 *   (student, date, class, subject)
 * with the period-aware one defined in models/Attendance.js.
 *
 * Existing records keep working: they have no period, so they still collide
 * only when student/date/class/subject are all identical (same as before).
 *
 * Usage (from the backend folder):   node src/scripts/migrateAttendanceIndexes.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Attendance from '../models/Attendance.js';

const OLD_INDEX = 'student_1_date_1_class_1_subject_1';

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
  const indexes = await Attendance.collection.indexes();
  if (indexes.some((i) => i.name === OLD_INDEX)) {
    await Attendance.collection.dropIndex(OLD_INDEX);
    console.log(`Dropped old index ${OLD_INDEX}`);
  } else {
    console.log('Old index not present - nothing to drop');
  }
  await Attendance.syncIndexes();
  console.log('Attendance indexes are in sync');
  await mongoose.disconnect();
};

run().catch((e) => {
  console.error('Migration failed:', e.message);
  process.exit(1);
});
