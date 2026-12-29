import { unescape } from 'node:querystring';

/** Leave userinfo intact even if a password contains an unescaped question mark. */
export function mongoQueryStart(uri: string): number {
  // Like mongodb-connection-string-url, reserve everything before the first @ for userinfo.
  const start = uri.indexOf('@') + 1;
  const query = uri.indexOf('?', start);
  const hash = uri.indexOf('#');
  return hash !== -1 && hash < query ? -1 : query;
}

/** Remove options retired by the MongoDB driver without reserializing credentials or options. */
export function cleanMongoUri(uri: string): string {
  if (!uri) {
    return uri;
  }
  const start = mongoQueryStart(uri);
  if (start === -1) {
    return uri;
  }
  const hash = uri.indexOf('#');
  const end = hash === -1 ? uri.length : hash;
  const fields = uri.slice(start + 1, end).split('&');
  const kept = fields.filter((field, index) => {
    // URL parsing drops trailing ASCII whitespace and literal tabs before decoding.
    let key = field.split('=', 1)[0];
    if (hash === -1 && index === fields.length - 1 && key === field) {
      let length = key.length;
      while (length > 0 && key.charCodeAt(length - 1) <= 32) {
        length--;
      }
      key = key.slice(0, length);
    }
    key = unescape(key.replace(/\t/g, '')).toLowerCase();
    return key !== 'usenewurlparser' && key !== 'useunifiedtopology';
  });
  if (kept.length === fields.length) {
    return uri;
  }

  console.warn(
    'MongoDB ignores useNewUrlParser and useUnifiedTopology. Remove them from MONGO_URI.',
  );
  while (kept[kept.length - 1] === '') {
    kept.pop();
  }
  const query = kept.slice(kept.findIndex(Boolean)).join('&');
  return uri.slice(0, start) + (query ? '?' + query : '') + uri.slice(end);
}
