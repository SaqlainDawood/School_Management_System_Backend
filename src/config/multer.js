
import multer from 'multer';

// Store uploaded files temporarily in memory.
// Cloudinary will store the files permanently.
const storage = multer.memoryStorage();

const allowedTypes = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'application/zip',
  'application/x-zip-compressed',
];

const fileFilter = (req, file, cb) => {
  if (allowedTypes.includes(file.mimetype)) {
    return cb(null, true);
  }

  return cb(
    new Error(`Invalid file type: ${file.mimetype}`)
  );
};

const configuredLimit = Number.parseInt(
  process.env.MAX_FILE_SIZE || '',
  10
);

const upload = multer({
  storage,
  limits: {
    fileSize:
      Number.isFinite(configuredLimit) &&
      configuredLimit > 0
        ? configuredLimit
        : 5 * 1024 * 1024,
  },
  fileFilter,
});

export const uploadSingle = (fieldName) =>
  upload.single(fieldName);

export const uploadMultiple = (fieldName, maxCount = 5) =>
  upload.array(fieldName, maxCount);

export const uploadFields = (fields) =>
  upload.fields(fields);


// ============================================
// IMAGE-ONLY UPLOAD (profile photos)
// ============================================
export const AVATAR_ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

const avatarUpload = multer({
  storage,
  limits: {
    fileSize: Math.min(
      Number.isFinite(configuredLimit) && configuredLimit > 0
        ? configuredLimit
        : AVATAR_MAX_BYTES,
      AVATAR_MAX_BYTES
    ),
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    if (AVATAR_ALLOWED_TYPES.includes(file.mimetype)) {
      return cb(null, true);
    }
    const err = new Error('Only JPG, PNG or WEBP images are allowed');
    err.code = 'INVALID_IMAGE_TYPE';
    return cb(err);
  },
});

export const uploadAvatarSingle = (fieldName = 'avatar') =>
  avatarUpload.single(fieldName);

/**
 * Verify the file's real signature (magic bytes) instead of trusting
 * the client-supplied MIME type.
 */
export const hasValidImageSignature = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isWebp =
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';
  return isJpeg || isPng || isWebp;
};

export default upload;
