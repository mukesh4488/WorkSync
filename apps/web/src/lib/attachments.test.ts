import {
  ATTACHMENT_MAX_BYTES,
  checkFileBeforeUpload,
  fileExtension,
  formatBytes,
} from '@worksync/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, apiDownload } from './api';

describe('formatBytes', () => {
  it('shows sizes in plain units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(10 * 1024)).toBe('10 KB');
    expect(formatBytes(ATTACHMENT_MAX_BYTES)).toBe('10 MB');
  });
});

describe('fileExtension', () => {
  it('reads the last extension in lower case', () => {
    expect(fileExtension('Report.FINAL.PDF')).toBe('pdf');
    expect(fileExtension('noextension')).toBe('');
    expect(fileExtension('.htaccess')).toBe('');
  });
});

describe('checkFileBeforeUpload (friendly early warning; the server decides)', () => {
  it('accepts normal files', () => {
    expect(checkFileBeforeUpload({ name: 'photo.png', size: 5000 })).toBeNull();
    expect(checkFileBeforeUpload({ name: 'notes.TXT', size: ATTACHMENT_MAX_BYTES })).toBeNull();
  });
  it('explains empty, oversized and disallowed files', () => {
    expect(checkFileBeforeUpload({ name: 'a.png', size: 0 })).toMatch(/empty/i);
    expect(checkFileBeforeUpload({ name: 'a.png', size: ATTACHMENT_MAX_BYTES + 1 })).toMatch(
      /limit/i,
    );
    expect(checkFileBeforeUpload({ name: 'run.exe', size: 10 })).toMatch(/not allowed/i);
    expect(checkFileBeforeUpload({ name: 'logo.svg', size: 10 })).toMatch(/not allowed/i);
  });
});

describe('upload and download requests', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends a file as multipart form data WITHOUT forcing a JSON content type', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ attachment: { id: '1' } }), { status: 201 }),
    );
    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
    await api.upload('/organizations/o/tasks/t/attachments', form);

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.body).toBeInstanceOf(FormData); // sent as-is, not turned into JSON text
    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBeUndefined(); // the browser adds the multipart boundary itself
    expect(headers['X-Requested-With']).toBe('worksync'); // the CSRF header is still sent
    expect(init?.credentials).toBe('include');
  });

  it('downloads a file as a Blob, refreshing the session once if it expired', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 })) // refresh
      .mockResolvedValueOnce(new Response('file-bytes', { status: 200 }));
    const blob = await apiDownload('/organizations/o/tasks/t/attachments/a/download');
    expect(await blob.text()).toBe('file-bytes');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/v1/organizations/o/tasks/t/attachments/a/download',
      '/api/v1/auth/refresh',
      '/api/v1/organizations/o/tasks/t/attachments/a/download',
    ]);
  });

  it('turns a refused download into an error with the server message', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Attachment not found' }), { status: 404 }),
    );
    await expect(apiDownload('/x')).rejects.toMatchObject({
      status: 404,
      message: 'Attachment not found',
    });
  });
});
