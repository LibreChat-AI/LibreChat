import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';

const metadata = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
for (const [name, sha256] of Object.entries(metadata.librechatUpstream.files)) {
  const sourceUrl = new URL(name, import.meta.url);
  const source = fs.readFileSync(sourceUrl, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== sha256) {
    throw new Error(`Pinned upstream protocol integrity check failed for ${name}`);
  }
  const javascript = stripTypeScriptTypes(source).replace(/[ \t]+$/gm, '');
  fs.writeFileSync(new URL(name.replace(/\.ts$/, '.js'), import.meta.url), javascript);
}
