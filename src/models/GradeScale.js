import mongoose from 'mongoose';

/** A single school-wide grading policy. */
const gradeScaleSchema = new mongoose.Schema({
  key: { type: String, default: 'school', unique: true },
  bands: [{ _id: false, grade: String, min: Number, description: String }],
});

export default mongoose.model('GradeScale', gradeScaleSchema);
