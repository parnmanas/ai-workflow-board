import { Module } from '@nestjs/common';
import { PersonalVaultController } from './personal-vault.controller';
import { PersonalVaultService } from './personal-vault.service';

@Module({
  controllers: [PersonalVaultController],
  providers: [PersonalVaultService],
  exports: [PersonalVaultService],
})
export class SiteAccessModule {}
