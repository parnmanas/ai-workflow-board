import { Module } from '@nestjs/common';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { AgentManagerModule } from '../agent-manager/agent-manager.module';
import { PersonalVaultAgentController } from './personal-vault-agent.controller';
import { PersonalVaultController } from './personal-vault.controller';
import { PersonalVaultService } from './personal-vault.service';

@Module({
  // AgentManagerCommandService: the owner's "open sign-in window" goes to the host's manager.
  imports: [AgentManagerModule],
  controllers: [PersonalVaultController, PersonalVaultAgentController],
  providers: [PersonalVaultService, AgentAuthGuard],
  exports: [PersonalVaultService],
})
export class SiteAccessModule {}
