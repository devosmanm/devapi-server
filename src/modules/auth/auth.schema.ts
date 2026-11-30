import { z } from 'zod';

// Emails are trimmed and lowercased here, so "A@x.com" and "a@x.com" are the same account.
const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const registerSchema = z.object({
  email: emailSchema,
  // Length matters more than composition rules. The upper bound limits hashing cost per request.
  password: z.string().min(12, 'Use at least 12 characters.').max(128),
});

export const loginSchema = z.object({
  email: emailSchema,
  // No minimum here: a login attempt is just checked against the stored hash.
  password: z.string().min(1).max(128),
});

export const changePasswordSchema = z
  .strictObject({
    currentPassword: z.string().min(1, 'Enter your current password.').max(128),
    newPassword: z.string().min(12, 'Use at least 12 characters.').max(128),
  })
  .refine((value) => value.currentPassword !== value.newPassword, {
    message: 'Choose a password that is different from the current one.',
    path: ['newPassword'],
  });

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
