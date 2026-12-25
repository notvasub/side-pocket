export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = new.target.name;
  }
}
export class NotFoundError extends AppError {
  constructor(message = 'Not found') {
    super(404, 'not_found', message);
  }
}
export class TabAccessError extends AppError {
  constructor(message = 'Tab is not part of this session') {
    super(403, 'tab_access', message);
  }
}
export class ConflictError extends AppError {
  constructor(code: string, message: string) {
    super(409, code, message);
  }
}
export class BadRequestError extends AppError {
  constructor(message: string, code = 'invalid_input') {
    super(400, code, message);
  }
}
