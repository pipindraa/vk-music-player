'use strict';

// Ловушка ошибок: пишет первую фатальную ошибку в localStorage,
// чтобы главный процесс мог её прочитать, даже если UI не отрисовался.
window.__errors = [];
window.addEventListener('error', (event) => {
  const entry = {
    message: event.message,
    source: event.filename,
    line: event.lineno,
    column: event.colno,
    stack: event.error?.stack || null,
  };
  window.__errors.push(entry);
  try {
    localStorage.setItem('lastFatalError', JSON.stringify(entry));
  } catch {}
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const entry = {
    message: String(reason?.message || reason),
    stack: reason?.stack || null,
    kind: 'unhandledrejection',
  };
  window.__errors.push(entry);
  try {
    localStorage.setItem('lastFatalError', JSON.stringify(entry));
  } catch {}
});
