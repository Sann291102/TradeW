import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { NotificationService } from '../notification/notification.service';
import { SECURITY } from '../swagger/swagger.setup';
import { AdminAccessGuard } from './admin-access.guard';

class BroadcastAnnouncementDto {
  @ApiProperty({ maxLength: 160 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @ApiProperty({ maxLength: 2000 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  body!: string;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  sendEmail?: boolean;
}

@ApiTags('Admin')
@ApiBearerAuth(SECURITY.bearer)
@UseGuards(AdminAccessGuard)
@Controller('admin/notifications')
export class AdminNotificationsController {
  constructor(private readonly notifications: NotificationService) {}

  @Post('broadcast')
  broadcast(@Body() dto: BroadcastAnnouncementDto, @Req() req: { user?: { sub?: string } }) {
    return this.notifications.broadcastAnnouncement({
      title: dto.title,
      body: dto.body,
      sendEmail: Boolean(dto.sendEmail),
      actorId: req.user?.sub,
    });
  }

  @Post('cleanup')
  cleanup() {
    return this.notifications.cleanupOldRecords();
  }
}
