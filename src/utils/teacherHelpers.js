import crypto from 'crypto';
import { sendTeacherInviteEmail } from './emailService.js';

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours

export const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** Escape user input before using it inside a RegExp (prevents ReDoS / injection). */
export const escapeRegex = (value = '') =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Random password nobody ever sees. The teacher sets their own password
 * through the emailed invitation link, so no credential is ever returned
 * in an API response, shown in the UI or written to logs.
 */
export const generateUnusablePassword = () => crypto.randomBytes(24).toString('base64url');

/** Accepts either a legacy address string or a structured address object. */
export const normalizeAddress = (address) => {
  if (!address) return { street: '', city: '', state: '', zipCode: '', country: '' };
  if (typeof address === 'string') {
    return { street: address.trim(), city: '', state: '', zipCode: '', country: '' };
  }
  return {
    street: str(address.street),
    city: str(address.city),
    state: str(address.state),
    zipCode: str(address.zipCode),
    country: str(address.country),
  };
};

/**
 * Create a 72h set-password token on the user and email the invitation.
 * Never throws: returns { emailSent } so account creation is not rolled
 * back just because the mail provider is down.
 */
export const issueInvite = async (user, { teacherId } = {}) => {
  const token = user.getResetPasswordToken();
  user.resetPasswordExpire = Date.now() + INVITE_TTL_MS;
  await user.save({ validateBeforeSave: false });

  try {
    await sendTeacherInviteEmail(user, token, { teacherId });
    return { emailSent: true };
  } catch (error) {
    console.error('Teacher invitation email failed:', error.message);
    return { emailSent: false };
  }
};
