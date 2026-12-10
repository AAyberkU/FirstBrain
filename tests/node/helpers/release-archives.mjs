// The immutable release archives under releases/<version> belong to the development checkout and are
// not published with the source. Tests that replay an archive (tests/node/helpers/archived-install.mjs,
// createArchivedVault) or compare against one pass `archiveSkip(version...)` as their node:test `skip`
// option: false when every named archive is present, so the test runs fully, otherwise a reason that
// starts with ARCHIVE_SKIP_PREFIX. tests/run-all.mjs folds every such skip into one note.
//
// FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES=1 turns a missing archive into a failure instead of a skip (for
// release validation, where every archive test must run).
import { existsSync } from 'node:fs';
import path from 'node:path';

import { ARCHIVE_SKIP_PREFIX } from '../../run-all.mjs';
import { SOURCE_ROOT } from './vault-fixture.mjs';

export { ARCHIVE_SKIP_PREFIX };

/** The archived release directory of a version (releases/<version>). */
export function releaseArchivePath(version) {
  return path.join(SOURCE_ROOT, 'releases', String(version));
}

/** True when releases/<version> holds a release manifest. */
export function hasReleaseArchive(version) {
  return existsSync(path.join(releaseArchivePath(version), 'release', 'manifest.json'));
}

/**
 * The node:test `skip` option for a test that needs the release archives `versions`: false when all
 * are present, otherwise a reason naming the missing ones. Throws instead when
 * FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES=1.
 */
export function archiveSkip(...versions) {
  const missing = versions.filter((version) => !hasReleaseArchive(version));
  if (missing.length === 0) return false;
  const reason = `${ARCHIVE_SKIP_PREFIX} ${missing.map((version) => `releases/${version}`).join(', ')}`;
  if (process.env.FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES === '1') throw new Error(`FIRSTBRAIN_REQUIRE_RELEASE_ARCHIVES=1, but the ${reason}`);
  return reason;
}
