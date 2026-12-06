/**
 * Express 4 no atrapa los errores de los handlers async: una promesa
 * rechazada queda "unhandled" y la request nunca responde (o el proceso se
 * cae). Esto envuelve cada handler para que un rechazo vaya a next(err) y lo
 * tome el middleware de errores (services/errores.js). Se carga una sola vez,
 * antes de montar las rutas.
 */
const Layer = require('express/lib/router/layer');

if (!Layer.prototype.__asyncErrors) {
  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next); // middleware de error
    try {
      const r = fn(req, res, next);
      if (r && typeof r.then === 'function') {
        r.then(undefined, (err) => next(err || new Error('Promesa rechazada sin motivo')));
      }
    } catch (err) {
      next(err);
    }
    return undefined;
  };
  Layer.prototype.__asyncErrors = true;
}
