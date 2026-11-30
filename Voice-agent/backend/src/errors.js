export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code ?? `http_${status}`;
  }
}
export const bad = (m) => new HttpError(400, m, 'bad_request');
export const unauthorized = (m = 'Missing or invalid token') => new HttpError(401, m, 'unauthorized');
export const notFound = (m = 'Not found') => new HttpError(404, m, 'not_found');
export const conflict = (m) => new HttpError(409, m, 'conflict');
