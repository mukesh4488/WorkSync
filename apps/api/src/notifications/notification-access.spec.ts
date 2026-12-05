import { NotificationAccess } from './notification-access';

const who = { userId: 'u', organizationId: 'o' };
const ref = { taskId: 't', projectId: 'p' };

describe('NotificationAccess', () => {
  it('says no when no rule exists for the kind (fails closed)', async () => {
    expect(await new NotificationAccess().canOpen(who, 'TASK_ASSIGNED', ref)).toBe(false);
  });
  it('says no when the rule throws', async () => {
    const a = new NotificationAccess();
    a.register('TASK_ASSIGNED', () => Promise.reject(new Error('db down')));
    expect(await a.canOpen(who, 'TASK_ASSIGNED', ref)).toBe(false);
  });
  it('follows the rule, and passes it the person and the reference', async () => {
    const a = new NotificationAccess();
    const rule = jest.fn().mockResolvedValue(true);
    a.register('TASK_ASSIGNED', rule);
    expect(await a.canOpen(who, 'TASK_ASSIGNED', ref)).toBe(true);
    expect(rule).toHaveBeenCalledWith(who, ref);
    expect(await a.canOpen(who, 'CHAT_MENTION', { channelId: 'c', messageId: 'm' })).toBe(false);
  });
  it('refuses a second rule for the same kind', () => {
    const a = new NotificationAccess();
    a.register('TASK_ASSIGNED', async () => true);
    expect(() => a.register('TASK_ASSIGNED', async () => true)).toThrow();
  });
});
