import { Module } from '@nestjs/common';
import { SiteAccessController, SiteTypingHostController } from './site-access.controller';
import { SiteAccessService } from './site-access.service';

import { PersonalVaultController } from './personal-vault.controller';
import { PersonalVaultService } from './personal-vault.service';

@Module({
  controllers: [SiteAccessController, SiteTypingHostController, PersonalVaultController],
  providers: [SiteAccessService, PersonalVaultService], exports: [PersonalVaultService],
})
export class SiteAccessModule {}
