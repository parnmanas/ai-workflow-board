import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AccountMcpServer } from '../../entities/AccountMcpServer';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AgentSessionsModule } from '../agent-sessions/agent-sessions.module';
import { SessionMcpController } from './session-mcp.controller';
import { SessionMcpService } from './session-mcp.service';

/** MCP servers the account adds to all its sessions and runs (docs/session-mcp-servers.md). */
@Module({
  imports: [TypeOrmModule.forFeature([AccountMcpServer, RuntimeHost]), AgentSessionsModule],
  controllers: [SessionMcpController],
  providers: [SessionMcpService, AuthGuard, PermissionGuard],
})
export class SessionMcpModule {}
