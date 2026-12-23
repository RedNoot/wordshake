// A teacher's sign-in didn't check out: status is the HTTP status, code the error the app shows.
export class AuthError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    Object.assign(this, { status, code }, extra);
  }
}
