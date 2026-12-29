import mongoose from 'mongoose';

const parentSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    parentId: { type: String, unique: true, sparse: true, immutable: true },
    children: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'Student',
      default: [],
    },
    occupation: {
      type: String,
      default: '',
    },
    company: {
      type: String,
      default: '',
    },
    phone: {
      type: String,
      default: '',
    },
    address: {
      street: { type: String, default: '' },
      city: { type: String, default: '' },
      state: { type: String, default: '' },
      zipCode: { type: String, default: '' },
      country: { type: String, default: '' },
    },
    relationship: {
      type: String,
      enum: ['father', 'mother', 'guardian'],
      required: [true, 'Relationship is required'],
    },
    emergencyContact: {
      name: { type: String, default: '' },
      phone: { type: String, default: '' },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

parentSchema.index({ children: 1 });

// Atomic counter per year, so simultaneous creations never share an ID
parentSchema.pre('save', async function () {
  if (this.parentId) return;
  const year = new Date().getFullYear();
  const r = await mongoose.connection.collection('counters').findOneAndUpdate(
    { _id: `parent-${year}` },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const seq = r.seq ?? r.value.seq;
  this.parentId = `PAR-${year}-${String(seq).padStart(4, '0')}`;
});

const Parent = mongoose.model('Parent', parentSchema);

export default Parent;