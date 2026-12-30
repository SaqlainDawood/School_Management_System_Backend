import crypto from 'crypto';
import { setupParentAccount, mailParent } from '../utils/parentAccount.js';
import Parent from '../models/Parent.js';
import Student from '../models/Student.js';
import User from '../models/User.js';

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Accounts created without a school stay visible; only two different schools are kept apart
const scope = (req) => (req.user.role === 'superadmin' || !req.user.schoolId ? {} : { schoolId: { $in: [req.user.schoolId, null] } });
const otherSchool = (a, b) => Boolean(a && b && String(a) !== String(b));
const fail = (res, code, message) => res.status(code).json({ success: false, message });

export const createForStudent = async (req, res) => {
  try {
    const { studentId, name, email, phone, relationship } = req.body;
    const student = await Student.findOne({ studentId: String(studentId || '').trim() }).populate('user', 'schoolId');
    const schoolId = student?.user?.schoolId;
    if (!student || (req.user.role !== 'superadmin' && otherSchool(schoolId, req.user.schoolId))) {
      return fail(res, 404, 'Student not found');
    }
    if (student.parent && (await Parent.exists({ _id: student.parent }))) {
      return fail(res, 409, 'This student is already linked to a parent');
    }
    const rel = ['father', 'mother'].includes(relationship) ? relationship : 'guardian';
    const result = await setupParentAccount({
      body: { createParentAccount: 'yes', portalGuardian: rel, [`${rel}Name`]: name, guardianEmail: email, guardianMobile: phone },
      student,
      schoolId,
    });
    if (result.error) return fail(res, 400, result.error);
    res.status(201).json({ success: true, ...result });
  } catch (error) {
    console.error('Create parent for student error:', error);
    fail(res, 500, 'The parent account could not be created');
  }
};

export const listParents = async (req, res) => {
  try {
    const { search = '', status = '' } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const users = await User.find({ ...scope(req), role: 'parent', ...(status && { isActive: status === 'active' }) }).select('_id');
    const query = { user: { $in: users.map((u) => u._id) } };
    if (search.trim()) {
      const rx = new RegExp(esc(search.trim()), 'i');
      const hits = await User.find({ role: 'parent', $or: [{ name: rx }, { email: rx }, { phone: rx }] }).select('_id');
      query.$or = [{ parentId: rx }, { phone: rx }, { user: { $in: hits.map((u) => u._id) } }];
    }
    const [parents, total] = await Promise.all([
      Parent.find(query)
        .populate('user', 'name email phone isActive')
        .populate({ path: 'children', select: 'studentId user', populate: { path: 'user', select: 'name' } })
        .sort({ createdAt: -1 }).skip((page - 1) * 10).limit(10),
      Parent.countDocuments(query),
    ]);
    res.json({ success: true, parents, total, pages: Math.ceil(total / 10) || 1 });
  } catch (error) {
    console.error('List parents error:', error);
    fail(res, 500, 'Could not load parents');
  }
};

export const manageParent = async (req, res) => {
  try {
    const { action, studentId } = req.body;
    const parent = await Parent.findById(req.params.id);
    const user = parent && (await User.findOne({ _id: parent.user, role: 'parent', ...scope(req) }));
    if (!user) return fail(res, 404, 'Parent not found');

    if (action === 'activate' || action === 'deactivate') {
      user.isActive = parent.isActive = action === 'activate';
      await user.save();
      await parent.save();
    } else if (action === 'reset') {
      const password = crypto.randomBytes(9).toString('base64url');
      user.password = password;
      await user.save();
      await parent.save(); // older records receive their Parent ID here
      const emailSent = await mailParent(user, password, parent.parentId);
      return res.json({ success: true, temporaryPassword: password, parentId: parent.parentId, emailSent });
    } else if (action === 'link' || action === 'unlink') {
      const student = await Student.findOne({ studentId: String(studentId || '').trim() }).populate('user', 'schoolId');
      if (!student || otherSchool(student.user?.schoolId, user.schoolId)) return fail(res, 404, 'Student not found');
      if (action === 'link') {
        if (student.parent && String(student.parent) !== String(parent._id)) return fail(res, 409, 'Unlink this student from the other parent first');
        await Parent.updateOne({ _id: parent._id }, { $addToSet: { children: student._id } });
        await Student.updateOne({ _id: student._id }, { parent: parent._id });
      } else {
        await Parent.updateOne({ _id: parent._id }, { $pull: { children: student._id } });
        await Student.updateOne({ _id: student._id, parent: parent._id }, { $unset: { parent: 1 } });
      }
    } else if (action === 'delete') {
      if (parent.children.length) return fail(res, 409, 'Unlink all children before deleting this account');
      await parent.deleteOne();
      await user.deleteOne();
    } else return fail(res, 400, 'Unknown action');

    res.json({ success: true });
  } catch (error) {
    console.error('Manage parent error:', error);
    fail(res, 500, 'The action could not be completed');
  }
};
