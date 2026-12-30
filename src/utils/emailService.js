// ============================================
// EMAIL SERVICE — BREVO HTTP API
// ============================================

// ============================================
// HTML ESCAPE HELPER
// ============================================

const escapeHtml = (value = '') => {
    return String(value).replace(/[&<>"']/g, (char) => {
        const entities = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
        };

        return entities[char];
    });
};

// ============================================
// SEND EMAIL (via Brevo HTTP API)
// ============================================

export const sendEmail = async (options) => {
    if (!options?.to) {
        throw new Error('Recipient email address is required');
    }

    if (!options?.subject) {
        throw new Error('Email subject is required');
    }

    if (!options?.html && !options?.text) {
        throw new Error('Email HTML or text content is required');
    }

    const apiKey = process.env.BREVO_API_KEY;

    if (!apiKey) {
        throw new Error('BREVO_API_KEY is missing in environment variables');
    }

    const fromEmail = process.env.BREVO_FROM_EMAIL;
    const fromName =
        process.env.BREVO_FROM_NAME || 'School Management System';

    if (!fromEmail) {
        throw new Error('BREVO_FROM_EMAIL is missing in environment variables');
    }

    const payload = {
        sender: { name: fromName, email: fromEmail },
        to: [{ email: options.to }],
        subject: options.subject,
        htmlContent: options.html,
        textContent:
            options.text ||
            (options.html ? options.html.replace(/<[^>]*>/g, ' ') : ''),
    };

    if (options.cc) {
        payload.cc = [{ email: options.cc }];
    }

    if (options.bcc) {
        payload.bcc = [{ email: options.bcc }];
    }

    let response;

    try {
        response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'api-key': apiKey,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(payload),
        });
    } catch (networkError) {
        console.error('❌ Brevo network error:', networkError.message);
        throw new Error(`Brevo network error: ${networkError.message}`);
    }

    if (!response.ok) {
        const errorBody = await response.text();
        console.error('❌ Brevo API error:', response.status, errorBody);
        throw new Error(
            `Brevo API error (${response.status}): ${errorBody}`
        );
    }

    const result = await response.json();

    console.log('✅ Email accepted by Brevo:', result.messageId);

    return result;
};

// ============================================
// VERIFY BREVO CONNECTION (optional health-check)
// ============================================

export const verifyEmailConnection = async () => {
    const apiKey = process.env.BREVO_API_KEY;

    if (!apiKey) {
        throw new Error('BREVO_API_KEY is missing in environment variables');
    }

    const res = await fetch('https://api.brevo.com/v3/account', {
        headers: {
            'api-key': apiKey,
            Accept: 'application/json',
        },
    });

    if (!res.ok) {
        const body = await res.text();
        throw new Error(
            `Brevo account check failed (${res.status}): ${body}`
        );
    }

    console.log('✅ Brevo API connection verified');

    return true;
};

// ============================================
// WELCOME EMAIL
// ============================================

export const sendWelcomeEmail = async (user, password = null) => {
    if (!user?.name || !user?.email) {
        throw new Error('User name and email are required');
    }

    const name = escapeHtml(user.name);
    const email = escapeHtml(user.email);
    const role = escapeHtml(user.role || 'User');

    const parentIdLine = user.parentId
        ? `<p><strong>Parent ID:</strong> ${escapeHtml(user.parentId)} (you can sign in with this or your email)</p>`
        : '';

    const temporaryPassword = parentIdLine + (password
        ? `<p><strong>Temporary Password:</strong> ${escapeHtml(password)}</p>`
        : '');

    const frontendUrl = (
        process.env.FRONTEND_URL || 'http://localhost:5173'
    ).replace(/\/+$/, '');

    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">

            <meta name="viewport" content="width=device-width, initial-scale=1.0">

            <style>
                body {
                    font-family: Arial, sans-serif;
                    line-height: 1.6;
                    color: #333;
                    margin: 0;
                    padding: 20px;
                }

                .container {
                    max-width: 600px;
                    margin: 0 auto;
                    border: 1px solid #e0e0e0;
                    border-radius: 8px;
                    overflow: hidden;
                }

                .header {
                    background: #2563EB;
                    color: white;
                    padding: 20px;
                    text-align: center;
                }

                .content {
                    padding: 25px;
                    background: #f8fafc;
                }

                .footer {
                    padding: 20px;
                    text-align: center;
                    background: #f1f5f9;
                    font-size: 12px;
                    color: #666;
                }

                .button {
                    display: inline-block;
                    padding: 12px 24px;
                    background: #2563EB;
                    color: white;
                    text-decoration: none;
                    border-radius: 5px;
                    margin: 15px 0;
                }
            </style>
        </head>

        <body>

            <div class="container">

                <div class="header">
                    <h1>Welcome to School Management System</h1>
                </div>

                <div class="content">

                    <h2>Hello ${name},</h2>

                    <p>
                        Your account has been successfully created
                        in the School Management System.
                    </p>

                    <p><strong>Email:</strong> ${email}</p>

                    <p><strong>Role:</strong> ${role}</p>

                    ${temporaryPassword}

                    <p>
                        <a
                            href="${frontendUrl}/login"
                            class="button"
                        >
                            Login to Your Account
                        </a>
                    </p>

                    <p>
                        Please change your temporary password
                        after your first login.
                    </p>

                </div>

                <div class="footer">
                    <p>
                        &copy; ${new Date().getFullYear()}
                        School Management System.
                        All rights reserved.
                    </p>
                </div>

            </div>

        </body>
        </html>
    `;

    return await sendEmail({
        to: user.email,
        subject: 'Welcome to School Management System',
        html,
    });
};

// ============================================
// FEE REMINDER EMAIL
// ============================================

export const sendFeeReminder = async (student, fee) => {
    if (!student?.email) {
        throw new Error('Student email is required');
    }

    const studentName = escapeHtml(student.name);
    const rollNumber = escapeHtml(student.rollNumber || 'N/A');
    const feeType = escapeHtml(fee.feeType);
    const amount = escapeHtml(fee.amount);
    const status = escapeHtml(fee.status);

    const dueDate = fee.dueDate
        ? new Date(fee.dueDate).toLocaleDateString()
        : 'N/A';

    const frontendUrl = (
        process.env.FRONTEND_URL || 'http://localhost:5173'
    ).replace(/\/+$/, '');

    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">

            <style>
                body {
                    font-family: Arial, sans-serif;
                    line-height: 1.6;
                    color: #333;
                }

                .container {
                    max-width: 600px;
                    margin: 0 auto;
                    padding: 20px;
                    border: 1px solid #e0e0e0;
                    border-radius: 8px;
                }

                .header {
                    background: #F59E0B;
                    color: white;
                    padding: 20px;
                    text-align: center;
                }

                .content {
                    padding: 20px;
                    background: #f8fafc;
                }

                .fee-details {
                    background: white;
                    padding: 15px;
                    border-radius: 5px;
                    margin: 15px 0;
                    border: 1px solid #e0e0e0;
                }

                .button {
                    display: inline-block;
                    padding: 12px 24px;
                    background: #2563EB;
                    color: white;
                    text-decoration: none;
                    border-radius: 5px;
                }
            </style>
        </head>

        <body>

            <div class="container">

                <div class="header">
                    <h2>Fee Payment Reminder</h2>
                </div>

                <div class="content">

                    <h2>Dear ${studentName},</h2>

                    <p>
                        This is a reminder that your fee payment is due.
                    </p>

                    <div class="fee-details">

                        <p>
                            <strong>Student:</strong>
                            ${studentName}
                        </p>

                        <p>
                            <strong>Roll Number:</strong>
                            ${rollNumber}
                        </p>

                        <p>
                            <strong>Fee Type:</strong>
                            ${feeType}
                        </p>

                        <p>
                            <strong>Amount:</strong>
                            Rs. ${amount}
                        </p>

                        <p>
                            <strong>Due Date:</strong>
                            ${escapeHtml(dueDate)}
                        </p>

                        <p>
                            <strong>Status:</strong>
                            ${status}
                        </p>

                    </div>

                    <p>
                        Please make the payment before the due date
                        to avoid late fees.
                    </p>

                    <p>
                        <a
                            href="${frontendUrl}/student/fees"
                            class="button"
                        >
                            View Fee Details
                        </a>
                    </p>

                </div>

            </div>

        </body>
        </html>
    `;

    return await sendEmail({
        to: student.email,
        subject: 'Fee Payment Reminder',
        html,
    });
};

// ============================================
// PASSWORD RESET EMAIL
// ============================================

export const sendPasswordResetEmail = async (user, resetToken) => {
    if (!user?.name || !user?.email) {
        throw new Error('User name and email are required');
    }

    if (!resetToken) {
        throw new Error('Password reset token is required');
    }

    const name = escapeHtml(user.name);

    const frontendUrl = (
        process.env.FRONTEND_URL || 'http://localhost:5173'
    ).replace(/\/+$/, '');

    const resetUrl =
        `${frontendUrl}/reset-password/${encodeURIComponent(resetToken)}`;

    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">

            <style>
                body {
                    font-family: Arial, sans-serif;
                    line-height: 1.6;
                    color: #333;
                }

                .container {
                    max-width: 600px;
                    margin: 0 auto;
                    padding: 20px;
                    border: 1px solid #e0e0e0;
                    border-radius: 8px;
                }

                .header {
                    background: #2563EB;
                    color: white;
                    padding: 20px;
                    text-align: center;
                }

                .content {
                    padding: 20px;
                    background: #f8fafc;
                }

                .button {
                    display: inline-block;
                    padding: 12px 24px;
                    background: #2563EB;
                    color: #ffff;
                    text-decoration: none;
                    border-radius: 5px;
                    margin: 10px 0;
                }
            </style>
        </head>

        <body>

            <div class="container">

                <div class="header">
                    <h2>Password Reset Request</h2>
                </div>

                <div class="content">

                    <h2>Hello ${name},</h2>

                    <p>
                        You requested to reset your password.
                        Click the button below:
                    </p>

                    <a
                        href="${resetUrl}"
                        class="button"
                    >
                        Reset Password
                    </a>

                    <p>Or copy this link into your browser:</p>

                    <p>
                        <a href="${resetUrl}">
                            ${resetUrl}
                        </a>
                    </p>

                    <p>This link expires in 30 minutes.</p>

                    <p>
                        If you did not request this,
                        please ignore this email.
                    </p>

                </div>

            </div>

        </body>
        </html>
    `;

    return await sendEmail({
        to: user.email,
        subject: 'Password Reset Request',
        html,
    });
};

// ============================================
// TEACHER INVITATION EMAIL (set-password link, no password in email)
// ============================================

export const sendTeacherInviteEmail = async (user, resetToken, details = {}) => {
    if (!user?.name || !user?.email) {
        throw new Error('User name and email are required');
    }
    if (!resetToken) {
        throw new Error('Invitation token is required');
    }

    const name = escapeHtml(user.name);
    const email = escapeHtml(user.email);
    const teacherId = escapeHtml(details.teacherId || '');
    const frontendUrl = (
        process.env.FRONTEND_URL || 'http://localhost:5173'
    ).replace(/\/+$/, '');
    const setupUrl = `${frontendUrl}/reset-password/${encodeURIComponent(resetToken)}`;

    const html = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 20px;">
            <div style="max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
                <div style="background: #4f46e5; color: #fff; padding: 20px; text-align: center;">
                    <h2 style="margin: 0;">Welcome to the Faculty Portal</h2>
                </div>
                <div style="padding: 25px; background: #f8fafc;">
                    <p>Hello <strong>${name}</strong>,</p>
                    <p>Your teacher account has been created.${teacherId ? ` Your Teacher ID is <strong>${teacherId}</strong>.` : ''}</p>
                    <p><strong>Login email:</strong> ${email}</p>
                    <p>For your security, no password is included in this email. Please set your own password using the button below.</p>
                    <p style="text-align: center; margin: 28px 0;">
                        <a href="${setupUrl}" style="background: #4f46e5; color: #fff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold;">Set My Password</a>
                    </p>
                    <p style="font-size: 12px; color: #666;">This link expires in 72 hours. If the button does not work, copy this address into your browser:<br>${escapeHtml(setupUrl)}</p>
                </div>
            </div>
        </body>
        </html>
    `;

    return sendEmail({
        to: user.email,
        subject: 'Your teacher account is ready - set your password',
        html,
        text: `Hello ${user.name}, your teacher account has been created. Set your password here (valid for 72 hours): ${setupUrl}`,
    });
};

// ============================================
// DEFAULT EXPORT
// ============================================

export default {
    sendEmail,
    verifyEmailConnection,
    sendWelcomeEmail,
    sendFeeReminder,
    sendPasswordResetEmail,
    sendTeacherInviteEmail,
};