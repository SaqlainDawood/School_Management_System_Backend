import crypto from 'crypto';
import { sendWelcomeEmail } from './emailService.js';
import User from '../models/User.js';
import Parent from '../models/Parent.js';
import Student from '../models/Student.js';

// Sends login details when the parent gave a real email; a mail failure never blocks the account
export const mailParent = async (user, password, parentId) => {
  if (!user.email || user.email.endsWith('@noemail.invalid')) return false;
  try {
    await sendWelcomeEmail({ name: user.name, email: user.email, role: 'parent', parentId }, password);
    return true;
  } catch (error) {
    console.error('Parent welcome email failed:', error.message);
    return false;
  }
};

const clean = (v) => String(v ?? '').trim();

// Creates or links the portal guardian. Never matches on name or phone.
export const setupParentAccount = async ({ body, student, schoolId }) => {
  if (body.createParentAccount !== 'yes') return null;
  const relationship = ['father', 'mother'].includes(body.portalGuardian) ? body.portalGuardian : 'guardian';
  const name = clean(body[`${relationship}Name`]);
  const email = clean(body.guardianEmail).toLowerCase();
  const phone = clean(body.guardianMobile) || clean(body[relationship === 'guardian' ? 'emergencyPhone' : `${relationship}Phone`]);
  const existingId = clean(body.existingParentId).toUpperCase();

  const link = async (parent) => {
    await Parent.updateOne({ _id: parent._id }, { $addToSet: { children: student._id } });
    await Student.updateOne({ _id: student._id }, { parent: parent._id });
  };

  if (existingId) {
    const parent = await Parent.findOne({ parentId: existingId }).populate('user', 'schoolId');
    if (!parent || String(parent.user?.schoolId || '') !== String(schoolId || '')) {
      return { error: `Parent ID ${existingId} was not found. No account was linked.` };
    }
    await link(parent);
    return { parentId: existingId, linked: true };
  }

  if (!name) return { error: 'Guardian name is missing. No parent account was created.' };
  if (email && (await User.exists({ email }))) {
    return { error: 'This email is already used by another account (student, teacher or parent), so no parent account was created. Leave it blank or use a different email. If it belongs to a parent, link by Parent ID instead.' };
  }

  const password = crypto.randomBytes(9).toString('base64url');
  let user;
  try {
    user = await User.create({
      name, phone, password, role: 'parent', schoolId, isActive: true, isVerified: true,
      email: email || `p-${crypto.randomBytes(8).toString('hex')}@noemail.invalid`,
    });
    const parent = await Parent.create({ user: user._id, relationship, phone });
    await link(parent);
    return { parentId: parent.parentId, temporaryPassword: password, emailSent: await mailParent(user, password, parent.parentId) };
  } catch (error) {
    console.error('Parent account setup failed:', error.message);
    if (user) {
      await Parent.deleteOne({ user: user._id });
      await User.deleteOne({ _id: user._id });
    }
    return { error: 'The parent account could not be created.' };
  }
};
