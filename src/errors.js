export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
export const fail = (...a) => { throw new AppError(...a); };
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) fail(400, 'VALIDATION_ERROR', 'Invalid request',
    r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuid = (v, what) => (UUID.test(v) ? v : fail(404, 'NOT_FOUND', `${what} not found`));

export function errorHandler(err, req, res, _next) {
  if (err.type === 'entity.parse.failed') err = new AppError(400, 'INVALID_JSON', 'Body is not valid JSON');
  const known = err instanceof AppError;
  if (!known) console.error(err);
  const status = known ? err.status : err.status || 500;
  res.status(status).json({
    error: {
      code: known ? err.code : status === 500 ? 'INTERNAL' : 'BAD_REQUEST',
      message: known ? err.message : status === 500 ? 'Something went wrong' : err.message,
      ...(err.details && { details: err.details }),
    },
  });
}
