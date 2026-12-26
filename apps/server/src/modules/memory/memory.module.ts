import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Account } from '../../entities/Account';
import { MemoryEntry } from '../../entities/MemoryEntry';
import { MemoryFolder } from '../../entities/MemoryFolder';
import { MemoryHostState } from '../../entities/MemoryHostState';
import { MemoryIssue } from '../../entities/MemoryIssue';
import { MemoryProposal } from '../../entities/MemoryProposal';
import { MemoryVersion } from '../../entities/MemoryVersion';
import { Project } from '../../entities/Project';
import { ProjectHostFolder } from '../../entities/ProjectHostFolder';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { CliMemoryModule } from '../cli-memory/cli-memory.module';
import { MemoryController } from './memory.controller';
import { MemorySyncService } from './memory-sync.service';
import { MemoryService } from './memory.service';

/**
 * AWB 메모리(docs/memory.md) — AWB 가 원본인 주제 메모리와 호스트 auto memory 로의 복사. 호스트의 파일을
 * 읽고 쓰는 것은 CLI Memory 모듈의 RPC(`inventory` · `batch`)를 그대로 쓴다. InstanceRegistryService 는
 * @Global 모듈이 제공한다.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([MemoryEntry, MemoryFolder, MemoryHostState, MemoryIssue, MemoryProposal, MemoryVersion, Project, ProjectHostFolder, RuntimeHost, Account]),
    CliMemoryModule,
  ],
  controllers: [MemoryController],
  providers: [MemoryService, MemorySyncService, AuthGuard, PermissionGuard],
  exports: [MemoryService, MemorySyncService],
})
export class MemoryModule {}
