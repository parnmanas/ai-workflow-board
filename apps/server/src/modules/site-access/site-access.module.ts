import { Module } from '@nestjs/common';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { PersonalVaultAgentController } from './personal-vault-agent.controller';
import { PersonalVaultController } from './personal-vault.controller';
import { PersonalVaultService } from './personal-vault.service';

@Module({
  controllers: [PersonalVaultController, PersonalVaultAgentController],
  providers: [PersonalVaultService, AgentAuthGuard],
  exports: [PersonalVaultService],
})
export class SiteAccessModule {}
