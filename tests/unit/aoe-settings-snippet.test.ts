import { describe, expect, it } from 'vitest';
import { parseAoeSnippet } from '../../src/plugins/active-sessions/aoe-settings-snippet';

const settings = { url: 'http://10.0.0.4:8090', token: 'test-token' };
const member = `"agentOfEmpires": ${JSON.stringify(settings, null, 2)}`;

describe('parseAoeSnippet', () => {
  it.each([
    ['the member without outer braces', member],
    ['a trailing comma and white space', `\r\n  ${member},\r\n`],
    ['a whole config.json', `{ "electron": {}, ${member} }`],
    ['only the inner object', JSON.stringify(settings)],
    ['the inner members', '"url": "http://10.0.0.4:8090", "token": "test-token"'],
  ])('reads %s', (_name, text) => {
    expect(parseAoeSnippet(text)).toEqual(settings);
  });

  it.each(['', 'http://10.0.0.4:8090', 'test-token', '123', 'null', '[]', '"agentOfEmpires": null', '"agentOfEmpires": { "url": "http://10.0.0.4:8090" }', '{ "agentOfEmpires": '])(
    'leaves %j to the normal paste', (text) => {
      expect(parseAoeSnippet(text)).toBeNull();
    },
  );
});
