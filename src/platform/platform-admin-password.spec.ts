import { BadRequestException } from '@nestjs/common';
import { PlatformAdminService } from './platform-admin.service';

/**
 * An administrator changing their own password (owner, 2026-11-29): the current password is checked, the new one
 * follows the setup rule and differs, and every other session ends while this one stays.
 */
describe('PlatformAdminService.changePassword', () => {
  const adminId = Buffer.from('a'.repeat(32), 'hex');
  const keep = Buffer.from('b'.repeat(32), 'hex');

  function build(stored = 'hash:old-password-123') {
    const updates: unknown[] = [];
    const sessionCuts: unknown[] = [];
    const prisma = {
      platformAdmin: {
        findFirst: jest.fn().mockResolvedValue({ id: adminId, passwordHash: stored }),
        update: jest.fn((args: unknown) => (updates.push(args), args)),
      },
      platformAdminSession: {
        updateMany: jest.fn((args: unknown) => (sessionCuts.push(args), { count: 2 })),
      },
      $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
    };
    const hashing = {
      verify: jest.fn(async (hash: string, plain: string) => hash === `hash:${plain}`),
      verifyDummy: jest.fn(async () => false),
      hash: jest.fn(async (plain: string) => `hash:${plain}`),
    };
    const service = new PlatformAdminService(prisma as never, hashing as never);
    return { service, prisma, updates, sessionCuts };
  }

  it('changes the password and ends the other sessions only', async () => {
    const { service, updates, sessionCuts } = build();
    await expect(service.changePassword(adminId, 'old-password-123', 'a-brand-new-pass', keep)).resolves.toEqual({ sessionsEnded: 2 });
    expect(updates).toEqual([{ where: { id: adminId }, data: { passwordHash: 'hash:a-brand-new-pass' } }]);
    expect(sessionCuts[0]).toMatchObject({ where: { adminId, revokedAt: null, NOT: { id: keep } }, data: { stepUpAt: null } });
    // This session stays signed in, but its step-up window closes too.
    expect(sessionCuts[1]).toEqual({ where: { adminId, revokedAt: null }, data: { stepUpAt: null } });
  });

  it('refuses a wrong current password and writes nothing', async () => {
    const { service, prisma } = build();
    await expect(service.changePassword(adminId, 'not-it', 'a-brand-new-pass', keep)).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a new password shorter than twelve characters', async () => {
    const { service, prisma } = build();
    await expect(service.changePassword(adminId, 'old-password-123', 'short', keep)).rejects.toMatchObject({ response: { code: 'password_too_short' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses the same password again', async () => {
    const { service } = build();
    await expect(service.changePassword(adminId, 'old-password-123', 'old-password-123', keep)).rejects.toMatchObject({ response: { code: 'password_unchanged' } });
  });

  it('refuses when the administrator is no longer active, as for a wrong password', async () => {
    const { service, prisma } = build();
    prisma.platformAdmin.findFirst.mockResolvedValue(null);
    await expect(service.changePassword(adminId, 'old-password-123', 'a-brand-new-pass', keep)).rejects.toMatchObject({ response: { code: 'current_password_incorrect' } });
  });
});
