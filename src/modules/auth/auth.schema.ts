import { z } from 'zod';

// Emails are trimmed and lowercased here, so "A@x.com" and "a@x.com" are the same account.
const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const registerSchema = z.object({
  email: emailSchema,
  // Length matters more than composition rules. The upper bound limits hashing cost per request.
  password: z
    .string()
    .min(12, 'Use at least 12 characters.')
    .max(128, 'Use at most 128 characters.'),
});

// A token from an emailed link. Its exact shape is not promised, only a sane size.
const linkToken = z.string().min(20).max(200);

export const passwordResetRequestSchema = z.strictObject({ email: emailSchema });

export const passwordResetSchema = z.strictObject({
  token: linkToken,
  password: z
    .string()
    .min(12, 'Use at least 12 characters.')
    .max(128, 'Use at most 128 characters.'),
});

export const emailConfirmationSchema = z.strictObject({ token: linkToken });

// The challenge says which sign-in this is; the code is what the person typed (spaces allowed).
const challenge = z.string().min(20).max(200);
export const twoStepCodeSchema = z.strictObject({ challenge, code: z.string().min(1).max(40) });
export const twoStepResendSchema = z.strictObject({ challenge });
export const passwordOnlySchema = z.strictObject({
  password: z.string().min(1, 'Enter your password.').max(128, 'Use at most 128 characters.'),
});

// Deleting cannot be undone, so it takes the password AND the word, typed on purpose.
export const deleteAccountSchema = z.strictObject({
  password: z.string().min(1, 'Enter your password.').max(128, 'Use at most 128 characters.'),
  confirmation: z.literal('DELETE', 'Type DELETE to confirm.'),
});

export type PasswordResetInput = z.infer<typeof passwordResetSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  // No minimum here: a login attempt is just checked against the stored hash.
  password: z.string().min(1).max(128, 'Use at most 128 characters.'),
});

export const changePasswordSchema = z
  .strictObject({
    currentPassword: z
      .string()
      .min(1, 'Enter your current password.')
      .max(128, 'Use at most 128 characters.'),
    newPassword: z
      .string()
      .min(12, 'Use at least 12 characters.')
      .max(128, 'Use at most 128 characters.'),
  })
  .refine((value) => value.currentPassword !== value.newPassword, {
    message: 'Choose a password that is different from the current one.',
    path: ['newPassword'],
  });

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
