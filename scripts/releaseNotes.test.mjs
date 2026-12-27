import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { releaseBody, releaseNotes } from './releaseNotes.mjs';

const CHANGELOG = `# @plitzi/nexus

## Unreleased

## 1.10.0

### Added

- **One thing.** What it does:

  - and a detail of it.

## 1.1.0

### Fixed

- Another.
`;

const LINK = '**Full Changelog**: https://github.com/plitzi/nexus/compare/v1.1.0...v1.10.0';

describe('releaseNotes', () => {
  it('takes the section of the version, up to the next one, as it is written', () => {
    expect(releaseNotes(CHANGELOG, '1.10.0')).toBe(
      '### Added\n\n- **One thing.** What it does:\n\n  - and a detail of it.'
    );
    expect(releaseNotes(CHANGELOG, '1.1.0')).toBe('### Fixed\n\n- Another.');
  });

  it('has none for a version that is not there, not by its beginning either, nor for an empty section', () => {
    expect(releaseNotes(CHANGELOG, '1.1')).toBeUndefined();
    expect(releaseNotes(CHANGELOG, '2.0.0')).toBeUndefined();
    expect(releaseNotes(CHANGELOG, 'Unreleased')).toBeUndefined();
  });

  it('finds the notes of the version in package.json, which is the one released next or last', () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

    expect(releaseNotes(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), version)).toBeTruthy();
  });
});

describe('releaseBody', () => {
  const notes = releaseNotes(CHANGELOG, '1.10.0');

  it('goes below what the release was published with, and alone when that was nothing', () => {
    expect(releaseBody(LINK, notes)).toBe(`${LINK}\n\n${notes}`);
    expect(releaseBody('\r\n', notes)).toBe(notes);
  });

  it('says nothing twice: pasted by hand on the web, whose lines end in CRLF, or written by a run before', () => {
    const written = `${LINK}\n\n${notes}`;

    expect(releaseBody(written.replaceAll('\n', '\r\n'), notes)).toBe(written);
    expect(releaseBody(releaseBody(written, notes), notes)).toBe(written);
  });
});
