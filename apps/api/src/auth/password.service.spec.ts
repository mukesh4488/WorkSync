import { PasswordService } from './password.service';

describe('PasswordService', () => {
  const service = new PasswordService();

  it('hashes with Argon2id and a random salt each time', async () => {
    const a = await service.hash('Str0ngPassword!');
    const b = await service.hash('Str0ngPassword!');
    expect(a).toMatch(/^\$argon2id\$/);
    expect(a).not.toBe(b);
  });

  it('verifies the right password and rejects the wrong one', async () => {
    const hash = await service.hash('Str0ngPassword!');
    expect(await service.verify(hash, 'Str0ngPassword!')).toBe(true);
    expect(await service.verify(hash, 'Str0ngPassword?')).toBe(false);
  });

  it('returns false (not an exception) for a malformed hash', async () => {
    expect(await service.verify('not-a-hash', 'anything')).toBe(false);
  });
});
