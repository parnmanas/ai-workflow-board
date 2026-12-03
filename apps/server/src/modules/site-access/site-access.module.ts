import { Module } from '@nestjs/common';
import { SiteAccessController, SiteTypingHostController } from './site-access.controller';
import { SiteAccessService } from './site-access.service';

@Module({ controllers: [SiteAccessController, SiteTypingHostController], providers: [SiteAccessService] })
export class SiteAccessModule {}
