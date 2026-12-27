import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What a GitHub release says: the body it was published with — GitHub's link to the comparison, or whatever the
 * maintainer wrote — and below it the version's section of `CHANGELOG.md`. A body that has the section already is left
 * as it is, so notes pasted by hand, or a job that runs twice, do not say it twice.
 *
 * `node scripts/releaseNotes.mjs <tag> [body.md]`
 */

const CHANGELOG = new URL('../CHANGELOG.md', import.meta.url);

const tidy = text => text.replace(/\r\n/g, '\n').trim();

/** The section under a version's heading, up to the next version's; undefined when there is none, or it is empty. */
export const releaseNotes = (changelog, version) => {
  const lines = tidy(changelog).split('\n');
  const start = lines.indexOf(`## ${version}`);
  if (start === -1) {
    return undefined;
  }

  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));

  return tidy((end === -1 ? rest : rest.slice(0, end)).join('\n')) || undefined;
};

export const releaseBody = (body, notes) => {
  const written = tidy(body);
  if (written.includes(notes)) {
    return written;
  }

  return written === '' ? notes : `${written}\n\n${notes}`;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [tag = '', bodyPath] = process.argv.slice(2);
  const version = tag.replace(/^v/, '');
  const notes = releaseNotes(readFileSync(CHANGELOG, 'utf8'), version);
  if (notes === undefined) {
    console.error(`CHANGELOG.md has no notes under "## ${version}": write them there before tagging the release.`);
    process.exit(1);
  }

  console.log(releaseBody(bodyPath ? readFileSync(bodyPath, 'utf8') : '', notes));
}
