const fs = require('fs');
const http = require('http');
const express = require('express');

/**
 * Notes, one per line in `file`, what this process looks for on a request and does not have: a
 * header or query field that is not handed over, a field nothing here has set, or a setting of the
 * OpenID sign-in, which only the app's own process is given. Each line is a possible difference
 * between a run in the app's own process and one that was handed over.
 */
function noteMissing(file) {
  const seen = new Set();
  const handedOver = new WeakSet();
  const note = (line) => {
    if (seen.has(line)) return;
    seen.add(line);
    fs.appendFileSync(file, `${line}\n`);
  };

  process.env = new Proxy(process.env, {
    get(target, name) {
      if (typeof name === 'string' && name.startsWith('OPENID_')) note(`setting ${name}`);
      return target[name];
    },
  });

  const { request } = express;
  const { prototype } = http.IncomingMessage;
  const { get, set } = Object.getOwnPropertyDescriptor(prototype, 'headers');
  /* On Express's request, in front of Node's own property, which cannot be replaced. */
  Object.defineProperty(request, 'headers', {
    get,
    /* Only the intake replaces the headers of a request, with those of the record. */
    set(headers) {
      const { RUN_HANDOVER_HEADERS } = require('@librechat/api');
      const read = (name) => {
        if (typeof name === 'string' && !(name in headers) && !RUN_HANDOVER_HEADERS.includes(name))
          note(`header ${name}`);
      };
      const watched = new Proxy(headers, {
        get: (target, name) => (read(name), target[name]),
        has: (target, name) => (read(name), name in target),
      });
      set.call(this, watched);
      handedOver.add(this);
    },
  });

  /* A request always has a query, so what it lacks is seen only field by field. */
  const query = Object.getOwnPropertyDescriptor(request, 'query');
  Object.defineProperty(request, 'query', {
    ...query,
    get() {
      const fields = query.get.call(this);
      if (!handedOver.has(this)) return fields;
      return new Proxy(fields, {
        get(target, name) {
          if (typeof name === 'string' && !(name in target)) note(`query ${name}`);
          return target[name];
        },
      });
    },
  });

  const watched = new Proxy(prototype, {
    get(target, name, receiver) {
      if (typeof name === 'string' && !(name in target) && handedOver.has(receiver))
        note(`field ${name}`);
      return Reflect.get(target, name, receiver);
    },
  });
  Object.setPrototypeOf(request, watched);
}

module.exports = { noteMissing };
