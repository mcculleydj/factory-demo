import { describe, expect, it } from 'vitest';
import { Redactor, SecretRegistry } from '../../src/redact.js';

const KEY = 'sk-test-0123456789abcdefXYZ';
const reg = () => {
  const r = new SecretRegistry();
  r.register('API_KEY', KEY);
  return r;
};

describe('redaction', () => {
  it('refuses a secret that is too short', () => {
    expect(() => new SecretRegistry().register('X', 'short')).toThrow(/shorter than/);
  });
  it('matches the raw value and its encodings', () => {
    const red = new Redactor(reg());
    const forms = [
      KEY,
      Buffer.from(KEY).toString('base64'),
      Buffer.from(KEY).toString('base64url'),
      encodeURIComponent(KEY),
      JSON.stringify(KEY).slice(1, -1),
      Buffer.from(KEY).toString('hex'),
    ];
    for (const f of forms) {
      const out = red.redact('before ' + f + ' after');
      expect(out, f).not.toContain(f);
      expect(out).toContain('[REDACTED:API_KEY]');
    }
  });
  it('catches the base64 form of the key embedded at any byte offset', () => {
    const red = new Redactor(reg());
    for (const prefix of ['', 'a', 'ab', 'abc']) {
      const enc = Buffer.from(prefix + KEY + 'zz').toString('base64');
      expect(red.redact(enc), prefix).not.toContain(Buffer.from(KEY).toString('base64').slice(4, 20));
      expect(red.changed(enc), prefix).toBe(true);
    }
  });
  it('redacts generic bearer tokens', () => {
    const out = new Redactor(reg()).redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123');
    expect(out).not.toContain('abcdefghijklmnop');
  });
  it('leaves clean text alone', () => {
    const red = new Redactor(reg());
    expect(red.redact('nothing here')).toBe('nothing here');
    expect(red.changed('nothing here')).toBe(false);
  });
  it('catches a secret split across stream chunks at every split point', () => {
    const red = new Redactor(reg());
    const text = 'xx ' + KEY + ' yy';
    for (let i = 1; i < text.length; i++) {
      const s = red.stream();
      const out = s.push(text.slice(0, i)) + s.push(text.slice(i)) + s.flush();
      expect(out, 'split at ' + i).not.toContain(KEY.slice(3));
      expect(out).toContain('[REDACTED:API_KEY]');
    }
  });
  it('streams long clean output unchanged', () => {
    const s = new Redactor(reg()).stream();
    const input = 'line\n'.repeat(5000);
    let out = '';
    for (let i = 0; i < input.length; i += 97) out += s.push(input.slice(i, i + 97));
    expect(out + s.flush()).toBe(input);
  });
});
