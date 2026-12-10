import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { NotificationService } from './notification.service';
import { CreateNotificationDto } from './notification.controller';
import type { PrismaService } from '../prisma/prisma.service';

describe('NotificationService', () => {
  it('clamps list limit between 1 and 100', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { notification: { findMany } } as unknown as PrismaService;
    const svc = new NotificationService(prisma);

    await svc.list('u1', 9999);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));

    await svc.list('u1', -5);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }));

    await svc.list('u1', Number.NaN);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
  });

  it('pushes created notifications to the user stream and handles P2002 dedupeKey gracefully', async () => {
    const existingRow = {
      id: 'n1',
      userId: 'u1',
      category: 'billing' as const,
      title: 'Paid',
      body: 'Done',
      read: false,
      dedupeKey: 'k1',
      metadata: { link: '/settings/billing' },
      createdAt: new Date(),
    };
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique', { code: 'P2002', clientVersion: '5.22.0' });
    const create = vi.fn().mockResolvedValueOnce(existingRow).mockRejectedValueOnce(p2002);
    const findUnique = vi.fn().mockResolvedValue(existingRow);
    const prisma = { notification: { create, findUnique } } as unknown as PrismaService;

    const svc = new NotificationService(prisma);
    const received: string[] = [];
    const sub = svc.observe('u1').subscribe((n) => received.push(n.id));

    const first = await svc.create('u1', { category: 'billing', title: 'Paid', body: 'Done', dedupeKey: 'k1' });
    const second = await svc.create('u1', { category: 'billing', title: 'Paid', body: 'Done', dedupeKey: 'k1' });
    sub.unsubscribe();

    expect(first.id).toBe('n1');
    expect(second.id).toBe('n1');
    expect(received).toEqual(['n1']);
  });
});

describe('CreateNotificationDto', () => {
  it('accepts safe user-creatable categories and rejects privileged ones', () => {
    const ok = plainToInstance(CreateNotificationDto, { category: 'trade', title: 'Test', body: 'Body' });
    expect(validateSync(ok)).toHaveLength(0);

    const badCat = plainToInstance(CreateNotificationDto, { category: 'announcement', title: 'Fake', body: 'Body' });
    expect(validateSync(badCat).length).toBeGreaterThan(0);

    const badBilling = plainToInstance(CreateNotificationDto, { category: 'billing', title: 'Fake', body: 'Body' });
    expect(validateSync(badBilling).length).toBeGreaterThan(0);
  });
});
