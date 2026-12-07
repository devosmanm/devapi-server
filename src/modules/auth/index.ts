// Public interface of the auth module. Other modules and middleware import from here only.
export { createAccountService } from './account.service.js';
export type { AccountService } from './account.service.js';
export { SESSION_COOKIE_NAME } from './auth.cookie.js';
export { createAuthRouter } from './auth.routes.js';
export { authenticateSessionToken } from './auth.service.js';
export type { SessionIdentity, UserDto } from './auth.types.js';
