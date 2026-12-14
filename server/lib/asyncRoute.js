'use strict';

// Express 4 不会自动转交异步处理器的异常。
module.exports = handler => (req, res, next) => {
  Promise.resolve().then(() => handler(req, res, next)).catch(next);
};
