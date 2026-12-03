import { classifyFile, contentDisposition, detectKind, sanitizeFileName } from './file-validation';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
]);
const PDF = Buffer.from('%PDF-1.4\n%âãÏÓ\n', 'latin1');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0, 0, 0]); // "MZ" Windows program
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]);

describe('detectKind (what a file really is)', () => {
  it('recognises each allowed binary format by its signature', () => {
    expect(detectKind(PNG)).toBe('png');
    expect(detectKind(JPEG)).toBe('jpeg');
    expect(detectKind(GIF)).toBe('gif');
    expect(detectKind(WEBP)).toBe('webp');
    expect(detectKind(PDF)).toBe('pdf');
    expect(detectKind(ZIP)).toBe('zip');
  });

  it('recognises plain text, including non-English text', () => {
    expect(detectKind(Buffer.from('hello world\nsecond line'))).toBe('text');
    expect(detectKind(Buffer.from('résumé — 日本語 ✓', 'utf8'))).toBe('text');
  });

  it('rejects programs and other binaries', () => {
    expect(detectKind(EXE)).toBeNull();
    expect(detectKind(ELF)).toBeNull();
    expect(detectKind(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBeNull();
    expect(detectKind(Buffer.from([0xc0, 0xaf, 0xff, 0xfe]))).toBeNull(); // invalid UTF-8
  });

  it('does not treat text with hidden NUL bytes as text', () => {
    expect(detectKind(Buffer.from('looks fine\u0000but is not'))).toBeNull();
  });
});

describe('classifyFile (name and content must agree)', () => {
  it('accepts matching files and stores a server-chosen type', () => {
    expect(classifyFile('photo.png', PNG)).toEqual({
      ok: true,
      mimeType: 'image/png',
      extension: 'png',
    });
    expect(classifyFile('PHOTO.JPG', JPEG)).toMatchObject({ ok: true, mimeType: 'image/jpeg' });
    expect(classifyFile('report.pdf', PDF)).toMatchObject({
      ok: true,
      mimeType: 'application/pdf',
    });
    expect(classifyFile('notes.md', Buffer.from('# hi'))).toMatchObject({
      ok: true,
      mimeType: 'text/plain; charset=utf-8',
    });
    expect(classifyFile('data.docx', ZIP)).toMatchObject({ ok: true });
  });

  it('serves text-like files as plain text, even if they contain HTML or script', () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    expect(classifyFile('page.txt', html)).toMatchObject({
      ok: true,
      mimeType: 'text/plain; charset=utf-8',
    });
    expect(classifyFile('page.html', html).ok).toBe(false); // but .html is not an allowed type
  });

  it('refuses a program renamed to look harmless', () => {
    expect(classifyFile('holiday.png', EXE).ok).toBe(false);
    expect(classifyFile('invoice.pdf', EXE).ok).toBe(false);
    expect(classifyFile('notes.txt', EXE).ok).toBe(false);
  });

  it('refuses a real image saved under the wrong extension', () => {
    expect(classifyFile('photo.txt', PNG).ok).toBe(false);
    expect(classifyFile('photo.jpg', PNG).ok).toBe(false);
  });

  it('refuses dangerous or unknown extensions whatever the content', () => {
    for (const name of [
      'a.svg',
      'a.html',
      'a.htm',
      'a.js',
      'a.exe',
      'a.sh',
      'a.php',
      'a.bat',
      'a.dll',
      'noextension',
      '.env',
    ]) {
      expect(classifyFile(name, Buffer.from('plain text')).ok).toBe(false);
    }
  });
});

describe('sanitizeFileName', () => {
  it('removes folders and path tricks', () => {
    expect(sanitizeFileName('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(sanitizeFileName('C:\\Users\\me\\secret.pdf')).toBe('secret.pdf');
  });

  it('removes control and invisible direction characters (fake extensions)', () => {
    expect(sanitizeFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(sanitizeFileName('bad\r\nname.txt')).toBe('badname.txt');
    expect(sanitizeFileName('zero\u200bwidth.txt')).toBe('zerowidth.txt');
  });

  it('replaces characters Windows forbids and strips hidden-file dots', () => {
    expect(sanitizeFileName('a<b>:c"d|e?f*.txt')).toBe('a_b__c_d_e_f_.txt');
    expect(sanitizeFileName('.htaccess')).toBe('htaccess');
    expect(sanitizeFileName('trailing. . .')).toBe('trailing');
  });

  it('keeps international names and collapses spaces', () => {
    expect(sanitizeFileName('résumé   été.txt')).toBe('résumé été.txt');
    expect(sanitizeFileName('日本語.txt')).toBe('日本語.txt');
  });

  it('shortens very long names but keeps the extension', () => {
    const result = sanitizeFileName(`${'a'.repeat(400)}.pdf`);
    expect(result.length).toBeLessThanOrEqual(150);
    expect(result.endsWith('.pdf')).toBe(true);
  });

  it('never returns an empty name', () => {
    expect(sanitizeFileName('')).toBe('file');
    expect(sanitizeFileName('///')).toBe('file');
    expect(sanitizeFileName('...')).toBe('file');
  });
});

describe('contentDisposition (download header)', () => {
  it('forces a download and keeps the name safe in the header', () => {
    const header = contentDisposition('my "report"; final.pdf');
    expect(header.startsWith('attachment;')).toBe(true);
    expect(header).toContain('filename="my _report__ final.pdf"');
    expect(header).not.toMatch(/[\r\n]/);
  });

  it('carries non-English names in the encoded form', () => {
    expect(contentDisposition('résumé.pdf')).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
  });

  it('cannot be broken by quotes, semicolons or line breaks', () => {
    const header = contentDisposition('x".pdf\r\nSet-Cookie: a=b');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.match(/"/g)).toHaveLength(2); // only the two quotes around the fallback name
  });
});
