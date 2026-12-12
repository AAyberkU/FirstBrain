// Unit tests of the pure helpers of tests/published-upgrade.mjs (the published-release upgrade check
// that .github/workflows/published-upgrade.yml runs). The check itself needs published releases and
// the gh CLI, so it runs in that workflow, not in this suite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { archiveFormat, parseArguments, resolveReleaseRoot } from '../published-upgrade.mjs';
import { removeDirectory, tempDirectory } from './helpers/vault-fixture.mjs';

const scratch = tempDirectory('firstbrain-published-unit-');
after(() => removeDirectory(scratch));

test('parseArguments keeps the order of --published, --release, and --tag sources', () => {
  assert.deepEqual(parseArguments(['--published', 'owner/repo', '--release', 'dir', '--tag', 'v1.0.0', '--keep']), {
    keep: true,
    sources: [{ kind: 'published', value: 'owner/repo' }, { kind: 'release', value: 'dir' }, { kind: 'tag', value: 'v1.0.0' }],
  });
  assert.throws(() => parseArguments([]), /Name at least one --published, --release, or --tag/u);
  assert.throws(() => parseArguments(['--release']), /Missing a value for --release/u);
  assert.throws(() => parseArguments(['--published', 'not-a-repo']), /--published needs <owner\/repo>/u);
  assert.throws(() => parseArguments(['--zip', 'x']), /Unknown argument: --zip/u);
});

test('archiveFormat reads the magic bytes, not the file name', () => {
  const zip = path.join(scratch, 'real.zip');
  fs.writeFileSync(zip, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(300)]));
  const tar = Buffer.alloc(1024);
  tar.write('firstbrain-1.0.0/', 0, 'latin1');
  tar.write('ustar', 257, 'latin1');
  const named = path.join(scratch, 'tar-named.zip');
  fs.writeFileSync(named, tar);
  const other = path.join(scratch, 'other.zip');
  fs.writeFileSync(other, 'not an archive');
  assert.equal(archiveFormat(zip), 'zip');
  assert.equal(archiveFormat(named), 'tar');
  assert.equal(archiveFormat(other), 'unknown');
});

test('resolveReleaseRoot accepts a release or a directory with exactly one firstbrain-<version> release', () => {
  const parent = path.join(scratch, 'extracted');
  const release = path.join(parent, 'firstbrain-1.0.0');
  fs.mkdirSync(path.join(release, 'release'), { recursive: true });
  fs.writeFileSync(path.join(release, 'release', 'manifest.json'), '{}\n');
  assert.equal(resolveReleaseRoot(release), release);
  assert.equal(resolveReleaseRoot(parent), release);
  fs.mkdirSync(path.join(parent, 'firstbrain-1.0.1', 'release'), { recursive: true });
  assert.throws(() => resolveReleaseRoot(parent), /No release \(release\/manifest\.json\) found/u);
  assert.throws(() => resolveReleaseRoot(path.join(scratch, 'missing')), /No release/u);
});
