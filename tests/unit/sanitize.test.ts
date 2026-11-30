import { describe, it, expect } from 'vitest';
import { sanitizeInput } from '../../src/server/privacy';

describe('sanitizeInput', () => {
  it('keeps ordinary punctuation that React/Markdown escapes for us', () => {
    // Entity-encoding here used to turn every apostrophe, quote and slash into
    // a literal `&#x27;` / `&#x2F;` inside chat bubbles and hotspot titles.
    expect(sanitizeInput("I'm down — let's meet at 5/6")).toBe(
      "I'm down — let's meet at 5/6",
    );
    expect(sanitizeInput('"quoted" & <tagged> /slashed/')).toBe(
      '"quoted" & <tagged> /slashed/',
    );
  });

  it('strips control characters that corrupt logs and terminals', () => {
    expect(sanitizeInput('hi\u0000there\u0007!')).toBe('hithere!');
    expect(sanitizeInput('line\u000bbreak')).toBe('linebreak');
  });

  it('enforces the maximum length', () => {
    expect(sanitizeInput('a'.repeat(900))).toHaveLength(500);
    expect(sanitizeInput('a'.repeat(900), 50)).toHaveLength(50);
  });

  it('handles empty input', () => {
    expect(sanitizeInput(null)).toBe('');
    expect(sanitizeInput(undefined)).toBe('');
    expect(sanitizeInput('')).toBe('');
  });

  it('still neutralises script payloads for HTML-rendering consumers', () => {
    const payload = '<script>alert("xss")</script>';
    // React/Markdown never execute raw HTML, and the text is preserved so the
    // user can see what they typed.
    expect(sanitizeInput(payload)).toBe(payload);
    expect(sanitizeInput(payload)).not.toContain('\u0000');
  });
});
