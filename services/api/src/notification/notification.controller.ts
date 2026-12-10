import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { SECURITY } from '../swagger/swagger.setup';
import { NotificationService, NotificationCategoryType } from './notification.service';

type AuthedRequest = { user: { sub: string }; on: (event: string, cb: () => void) => void };
type RawResponse = {
  setHeader: (name: string, value: string) => void;
  flushHeaders?: () => void;
  write: (chunk: string) => void;
  end: () => void;
};

/**
 * Only non-privileged categories may be posted by the client itself;
 * `billing`, `announcement`, `sentinel`, and `broker` are server-authored.
 */
const USER_CREATABLE_CATEGORIES: readonly NotificationCategoryType[] = [
  'trade',
  'portfolio',
  'learning',
  'research',
];

export class CreateNotificationDto {
  @ApiProperty({ enum: USER_CREATABLE_CATEGORIES, description: 'Notification category.' })
  @IsIn(USER_CREATABLE_CATEGORIES)
  category!: NotificationCategoryType;

  @ApiProperty({ maxLength: 160 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @ApiProperty({ maxLength: 1000, description: 'Body text.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  body!: string;
}

@ApiTags('Notifications')
@ApiBearerAuth(SECURITY.bearer)
@UseGuards(AuthGuard)
@Controller('notifications')
export class NotificationController {
  constructor(private readonly notifications: NotificationService) {}

  /** The caller's notifications, newest first (clamped 1..100). */
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 50 })
  @Get()
  async list(@Req() req: AuthedRequest, @Query('limit') limit?: string) {
    const parsed = limit ? Number(limit) : 50;
    return this.notifications.list(req.user.sub, parsed);
  }

  /** Unread badge count for the caller. */
  @Get('unread-count')
  async unreadCount(@Req() req: AuthedRequest) {
    return { count: await this.notifications.unreadCount(req.user.sub) };
  }

  /**
   * Real-time Server-Sent Events stream for new notifications.
   * Authenticated with the standard Authorization Bearer header (consumed via
   * fetch ReadableStream in apps/web so no token ever travels in a URL).
   */
  @Get('stream')
  stream(@Req() req: AuthedRequest, @Res() res: RawResponse) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const sub = this.notifications.observe(req.user.sub).subscribe((item) => {
      res.write(`event: notification\ndata: ${JSON.stringify(item)}\n\n`);
    });
    const ping = setInterval(() => {
      res.write(': ping\n\n');
    }, 25_000);

    req.on('close', () => {
      clearInterval(ping);
      sub.unsubscribe();
      res.end();
    });
  }

  /** Raise a notification against the caller's own feed. */
  @Post()
  async create(@Req() req: AuthedRequest, @Body() dto: CreateNotificationDto) {
    return this.notifications.create(req.user.sub, dto);
  }

  /** Mark one notification read. Scoped to the caller — a foreign id is a no-op. */
  @Patch(':id/read')
  async markRead(@Req() req: AuthedRequest, @Param('id') id: string) {
    await this.notifications.markRead(req.user.sub, id);
    return { ok: true };
  }

  /** Mark every notification read. */
  @Patch('read-all')
  async markAllRead(@Req() req: AuthedRequest) {
    await this.notifications.markAllRead(req.user.sub);
    return { ok: true };
  }
}
