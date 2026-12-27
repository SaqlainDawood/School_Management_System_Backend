import mongoose from 'mongoose';

/**
 * One uploaded version of a question paper. The bytes stay in the database so
 * there is no public URL: every download goes through the permission check.
 */
const questionPaperSchema = new mongoose.Schema(
  {
    examination: { type: mongoose.Schema.Types.ObjectId, ref: 'Examination', required: true },
    paper: { type: mongoose.Schema.Types.ObjectId, required: true },
    version: { type: Number, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    data: { type: Buffer, required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    review: {
      decision: String,
      comment: String,
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      at: Date,
    },
  },
  { timestamps: true }
);

questionPaperSchema.index({ paper: 1, version: 1 }, { unique: true });

export default mongoose.model('QuestionPaper', questionPaperSchema);
