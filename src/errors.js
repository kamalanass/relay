export function fail(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra })
}
