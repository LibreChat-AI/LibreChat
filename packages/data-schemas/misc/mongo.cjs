const { cleanMongoUri } = require('../src/utils/mongoUri');

for (const key of ['DOCUMENTDB_URI', 'FERRETDB_URI']) {
  const uri = process.env[key];
  if (uri) {
    process.env[key] = cleanMongoUri(uri);
  }
}
