import { Module } from '@nestjs/common';
import { SiteAccessController } from './site-access.controller';
import { SiteAccessService } from './site-access.service';

@Module({ controllers: [SiteAccessController], providers: [SiteAccessService] })
export class SiteAccessModule {}
